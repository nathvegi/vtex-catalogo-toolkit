/** Estoque na VTEX de uma lista de produtos.
 *
 *  Uso:  npm run estoque -- "entrada/lista.xlsx"
 *
 *  A planilha precisa de uma coluna "Referencia" (referencia do PRODUTO, como
 *  REF-0001) em alguma aba. Os SKUs de cada produto saem do catalogo
 *  baixado por `npm run catalogo` -- rode ele antes se o catalogo estiver velho.
 *
 *    SKU -> /logistics/pvt/inventory/skus/{id} -> saldo por estoque
 *
 *  "Disponivel" = total - reservado, que e o que o site consegue vender.
 *  Reservado e pedido feito e ainda nao faturado.
 */
import ExcelJS from "exceljs";
import fs from "node:fs";
import path from "node:path";
import { BASE, H, SAIDA, pastaDe } from "./lib/env.mjs";

const AO_MESMO_TEMPO = 6;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function vtex(url, tentativas = 4) {
  for (let i = 0; ; i++) {
    let r;
    try {
      r = await fetch(url, { headers: H });
    } catch (e) {
      if (i >= tentativas) throw e;
      await espera(700 * 2 ** i);
      continue;
    }
    if (r.status === 401 || r.status === 403) {
      throw new Error(`A chave do .env nao tem permissao de leitura na Logistica (HTTP ${r.status}).`);
    }
    if (r.status === 429 || r.status >= 500) {
      if (i >= tentativas) return r;
      await espera(700 * 2 ** i);
      continue;
    }
    return r;
  }
}

async function emLotes(itens, limite, fn) {
  const saida = new Array(itens.length);
  let proximo = 0;
  const trabalhador = async () => {
    while (proximo < itens.length) {
      const i = proximo++;
      saida[i] = await fn(itens[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, trabalhador));
  return saida;
}

function ultimoCatalogo() {
  const dir = path.join(SAIDA, "exporta-catalogo");
  const arqs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((a) => /^catalogo-.*\.csv$/.test(a)) : [];
  if (!arqs.length) throw new Error("Nenhum catalogo baixado. Rode antes: npm run catalogo");
  return arqs.map((a) => path.join(dir, a)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function leCatalogo(arquivo) {
  const [cab, ...linhas] = fs.readFileSync(arquivo, "utf8").replace(/^﻿/, "").split(/\r?\n/).filter(Boolean);
  const cols = cab.split(";");
  return linhas.map((l) => Object.fromEntries(l.split(";").map((v, i) => [cols[i], v])));
}

async function referenciasDa(planilha) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(planilha);
  // A primeira aba que tiver a coluna, e nao a primeira aba: muita planilha
  // abre com um "Resumo" antes da lista.
  let ws, col = 0;
  for (const aba of wb.worksheets) {
    aba.getRow(1).eachCell((c, n) => { if (!col && /^refer[eê]ncia$/i.test(String(c.value).trim())) { col = n; ws = aba; } });
    if (col) break;
  }
  if (!col) throw new Error(`Nao achei a coluna "Referencia" na primeira linha de nenhuma aba de ${planilha}`);
  const refs = [];
  ws.getColumn(col).eachCell((c, i) => {
    if (i === 1 || c.value == null) return;
    const v = String(typeof c.value === "object" ? c.value.text ?? c.value.result ?? "" : c.value).trim();
    if (v && !refs.includes(v)) refs.push(v);
  });
  return { wb, ws, col, refs };
}

const refDa = (c) => (c.value == null ? "" : String(typeof c.value === "object" ? c.value.text ?? c.value.result ?? "" : c.value).trim());

// ---------------------------------------------------------------- roda

const planilha = process.argv[2];
if (!planilha) throw new Error('Uso: npm run estoque -- "entrada/arquivo.xlsx"');

const { wb, ws: abaLista, col: colRef, refs } = await referenciasDa(planilha);
const catalogo = leCatalogo(ultimoCatalogo());
const skusDa = new Map();
for (const s of catalogo) {
  if (!skusDa.has(s["Referencia produto"])) skusDa.set(s["Referencia produto"], []);
  skusDa.get(s["Referencia produto"]).push(s);
}
const naoAchadas = refs.filter((r) => !skusDa.has(r));
const skus = refs.flatMap((r) => skusDa.get(r) || []);
console.log(`${refs.length} referencias, ${skus.length} SKUs para consultar${naoAchadas.length ? `, ${naoAchadas.length} nao estao no catalogo` : ""}.`);

let feitos = 0;
const saldos = await emLotes(skus, AO_MESMO_TEMPO, async (s) => {
  const r = await vtex(`${BASE}/api/logistics/pvt/inventory/skus/${s["ID SKU"]}`);
  if (++feitos % 100 === 0 || feitos === skus.length) process.stdout.write(`\r  ${feitos}/${skus.length} SKUs...`);
  if (!r.ok) return { erro: `HTTP ${r.status}` };
  const b = (await r.json()).balance || [];
  const total = b.reduce((t, x) => t + (x.totalQuantity || 0), 0);
  const reservado = b.reduce((t, x) => t + (x.reservedQuantity || 0), 0);
  return {
    total, reservado, disponivel: total - reservado,
    infinito: b.some((x) => x.hasUnlimitedQuantity),
    porEstoque: b.filter((x) => x.totalQuantity).map((x) => `${x.warehouseName}: ${x.totalQuantity}`).join(" | "),
  };
});
process.stdout.write("\n");

const linhasSku = skus.map((s, i) => ({
  ref: s["Referencia produto"], nome: s["Nome do produto"], skuId: +s["ID SKU"], skuRef: s["Referencia SKU"],
  variacao: s["Nome do SKU"], skuAtivo: s["SKU ativo"], prodAtivo: s["Produto ativo"], ...saldos[i],
}));
const comEstoque = linhasSku.filter((l) => l.total > 0 || l.infinito);
const erros = linhasSku.filter((l) => l.erro);

/** Para quem tem estoque, o status vem AO VIVO da VTEX, e nao do catalogo
 *  baixado: e a pergunta que se faz em cima desta aba ("isso esta a venda?"),
 *  e o catalogo pode ter horas. Sao poucos SKUs, sai barato. */
await emLotes(comEstoque, AO_MESMO_TEMPO, async (l) => {
  const r = await vtex(`${BASE}/api/catalog_system/pvt/sku/stockkeepingunitbyid/${l.skuId}`);
  if (!r.ok) { l.situacao = `? (HTTP ${r.status})`; return; }
  const s = await r.json();
  l.skuAtivo = s.IsActive ? "sim" : "nao";
  l.prodAtivo = s.IsProductActive ? "sim" : "nao";
  l.visivel = s.ProductIsVisible ? "sim" : "nao";
  l.situacao = !s.IsProductActive ? "Produto inativo"
    : !s.IsActive ? "SKU inativo"
    : !s.ProductIsVisible ? "Ativo, mas escondido"
    : "Ativo e visivel";
});

/** SKU com 1.000.000 nao e estoque, e alguem que ligou "nunca acabar" na mao
 *  (achados numa loja real: brindes e alguns produtos inativos). Somar isso
 *  faria um produto inativo aparecer com 7 milhoes de pecas. Fica fora do
 *  total e vai para a observacao. */
const FALSO = 1_000_000;

const porProduto = new Map(refs.filter((r) => skusDa.has(r)).map((ref) => {
  const ls = linhasSku.filter((l) => l.ref === ref);
  const falsos = ls.filter((l) => l.total >= FALSO || l.infinito);
  const reais = ls.filter((l) => !falsos.includes(l));
  const obs = [];
  if (falsos.length) obs.push(`${falsos.length} SKU(s) com 1.000.000 ou infinito, fora do total`);
  if (ls.some((l) => l.erro)) obs.push("erro ao consultar algum SKU -- total incompleto");
  return [ref, { total: reais.reduce((t, l) => t + (l.total || 0), 0), obs: obs.join("; ") }];
}));

// ---------------------------------------------------------------- planilha

/** A saida e a PROPRIA planilha de entrada, com o estoque somado por produto em
 *  duas colunas no fim da aba da lista: quem pergunta quer a lista dela, com o
 *  que editou, e nao uma planilha nova para cruzar de volta. */
const cabRef = abaLista.getRow(1).getCell(colRef);
const colTotal = abaLista.getRow(1).cellCount + 1;
abaLista.getColumn(colTotal).width = 12;
abaLista.getColumn(colTotal + 1).width = 40;
for (const [n, titulo] of [[colTotal, "Estoque total VTEX"], [colTotal + 1, "Obs. estoque"]]) {
  const c = abaLista.getRow(1).getCell(n);
  c.value = titulo;
  c.style = { ...cabRef.style };
}
abaLista.eachRow((r, i) => {
  if (i === 1) return;
  const p = porProduto.get(refDa(r.getCell(colRef)));
  r.getCell(colTotal).value = p ? p.total : null;
  r.getCell(colTotal + 1).value = p ? p.obs || null : refDa(r.getCell(colRef)) ? "nao esta no catalogo da VTEX" : null;
});
if (abaLista.autoFilter) {
  abaLista.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: colTotal + 1 } };
}

function aba(wb, nome, colunas, linhas) {
  nome = wb.getWorksheet(nome) ? `${nome} (estoque)` : nome;
  const ws = wb.addWorksheet(nome, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = colunas;
  if (!linhas.length) { ws.addRow({ [colunas[0].key]: "Nenhum" }); return ws; }
  linhas.forEach((l) => ws.addRow(l));
  const cab = ws.getRow(1);
  cab.font = { bold: true, color: { argb: "FFFFFFFF" } };
  cab.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
  cab.alignment = { vertical: "middle", wrapText: true };
  cab.height = 30;
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: colunas.length } };
  return ws;
}

aba(wb, "Detalhe por SKU", [
  { header: "Situacao na VTEX (agora)", key: "situacao", width: 22 },
  { header: "Referencia", key: "ref", width: 13 },
  { header: "Nome do produto", key: "nome", width: 38 },
  { header: "ID SKU", key: "skuId", width: 9 },
  { header: "Referencia SKU", key: "skuRef", width: 20 },
  { header: "SKU", key: "variacao", width: 14 },
  { header: "Produto ativo", key: "prodAtivo", width: 10 },
  { header: "SKU ativo", key: "skuAtivo", width: 10 },
  { header: "Produto visivel", key: "visivel", width: 10 },
  { header: "Total", key: "total", width: 8 },
  { header: "Reservado", key: "reservado", width: 10 },
  { header: "Disponivel", key: "disponivel", width: 10 },
  { header: "Por estoque", key: "porEstoque", width: 22 },
], comEstoque.map((l) => ({ ...l, infinito: undefined })));
if (naoAchadas.length) {
  aba(wb, "Nao estao na VTEX", [{ header: "Referencia", key: "ref", width: 14 }], naoAchadas.map((ref) => ({ ref })));
}
if (erros.length) {
  aba(wb, "Erro na consulta", [
    { header: "ID SKU", key: "skuId", width: 9 }, { header: "Referencia", key: "ref", width: 13 }, { header: "Erro", key: "erro", width: 12 },
  ], erros);
}

const base = path.basename(planilha).replace(/\.xlsx$/i, "");
let destino = pastaDe("estoque-de", `estoque-${base}-${new Date().toISOString().slice(0, 10)}.xlsx`);
try {
  await wb.xlsx.writeFile(destino);
} catch (e) {
  if (e.code !== "EBUSY" && e.code !== "EPERM") throw e;
  destino = destino.replace(/\.xlsx$/, "-2.xlsx");
  await wb.xlsx.writeFile(destino);
}

const prods = [...porProduto.values()];
const comTotal = prods.filter((p) => p.total > 0);
console.log(`\n${comTotal.length} de ${prods.length} produtos tem estoque, ${comTotal.reduce((t, p) => t + p.total, 0)} pecas` +
  ` (sem contar os SKUs de 1.000.000 de ${prods.filter((p) => p.obs.includes("1.000.000")).length} produtos).`);
console.log(`Coluna "Estoque total VTEX" na aba "${abaLista.name}".`);
if (erros.length) console.log(`ATENCAO: ${erros.length} SKUs deram erro na consulta -- ver aba "Erro na consulta".`);
console.log(`Planilha: ${destino}`);
