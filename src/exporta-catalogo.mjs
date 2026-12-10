/** Baixa a lista de produtos e SKUs da VTEX numa planilha (CSV para o Excel).
 *
 *  Uma linha por SKU, com o produto ao lado. So leitura: nada aqui altera o
 *  catalogo.
 *
 *  O caminho na VTEX, para quem for mexer aqui depois:
 *
 *    todos os SKUs -> /catalog_system/pvt/sku/stockkeepingunitids?page=N   -> so os ids
 *    cada SKU      -> /catalog_system/pvt/sku/stockkeepingunitbyid/{id}    -> SKU + produto
 *
 *    data criacao  -> /catalog/pvt/stockkeepingunit/{id}                   -> CreationDate
 *
 *  A segunda chamada ja traz nome, referencia, marca, categoria e se o produto
 *  esta ativo, entao nao precisa de uma volta pelo produto. A terceira existe so
 *  pela data de criacao (ver linhaDe). Sao duas chamadas por SKU: ~20 mil
 *  SKUs levam uns 30 minutos com 6 em voo.
 *
 *  Preco e estoque NAO vem daqui -- sao outras APIs (pricing e logistics).
 */
import fs from "node:fs";
import { BASE, H, ACCOUNT, LOJA_URL, pastaDe } from "./lib/env.mjs";

/** Mesmo limite do apaga-imagens. Se aparecer 429 no fim, baixe -- nao suba. */
const AO_MESMO_TEMPO = 6;
const POR_PAGINA = 1000;
// Dominio publico da loja, para montar o link de cada produto (LOJA_URL no .env).
const LOJA = LOJA_URL || `https://${ACCOUNT}.vtexcommercestable.com.br`;

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/** Retry no 429, no 5xx e na conexao derrubada. 401/403 para tudo na hora. */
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
      throw new Error(`A chave do .env nao tem permissao de leitura no Catalogo (HTTP ${r.status}).`);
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

async function todosOsIdsDeSku() {
  const ids = [];
  for (let pagina = 1; ; pagina++) {
    const r = await vtex(`${BASE}/api/catalog_system/pvt/sku/stockkeepingunitids?page=${pagina}&pagesize=${POR_PAGINA}`);
    if (!r.ok) throw new Error(`Falhou ao listar SKUs, pagina ${pagina}: HTTP ${r.status}`);
    const lote = await r.json();
    ids.push(...lote);
    process.stdout.write(`\r  ${ids.length} SKUs encontrados...`);
    if (lote.length < POR_PAGINA) break;
  }
  process.stdout.write("\n");
  return ids;
}

const simNao = (v) => (v === true ? "sim" : v === false ? "nao" : "");

/** "Tamanho: P | Cor: Azul" -- e o que diferencia um SKU do outro no mesmo produto. */
const especificacoes = (lista) =>
  (lista || []).map((e) => `${e.FieldName}: ${(e.FieldValues || []).join(", ")}`).join(" | ");

/** A VTEX devolve as categorias como {id: nome}, da mais funda para a raiz. */
const categoria = (cats) => Object.values(cats || {})[0] ?? "";

const CABECALHO = [
  "ID SKU", "ID produto", "Referencia produto", "Referencia SKU", "EAN",
  "Nome do produto", "Nome do SKU", "Variacao", "Marca", "Categoria",
  "SKU ativo", "Produto ativo", "Produto visivel", "Qtd imagens",
  "Lancamento do produto", "Criacao do SKU",
  "Peso", "Altura", "Largura", "Comprimento", "Link", "Erro",
];

/** "2021-11-25T13:18:00" -> "25/11/2021", que o Excel brasileiro le como data. */
const data = (v) => (v ? v.slice(0, 10).split("-").reverse().join("/") : "");

/** A VTEX nao tem "data de cadastro" do produto. Vao as duas mais proximas, e
 *  nenhuma e confiavel sozinha nos itens antigos (conferido em 28/10/2026):
 *   - ReleaseDate e o campo "Data de lancamento", editavel -- ja apareceu
 *     produto com lancamento em 2023 e SKU criado em 2021;
 *   - CreationDate do SKU foi regravada no fim de 2021: o SKU 60, um dos
 *     primeiros da loja, diz 25/11/2021. Do meio de 2023 para ca as duas batem.
 *  CreationDate so existe no /catalog/pvt/stockkeepingunit, por isso a segunda
 *  chamada por SKU -- dobra o tempo da rodada. */
function linhaDe(id, s, criacao) {
  const d = s.Dimension || {};
  return [
    s.Id, s.ProductId, s.ProductRefId, s.AlternateIds?.RefId, s.AlternateIds?.Ean,
    s.ProductName, s.SkuName, especificacoes(s.SkuSpecifications), s.BrandName, categoria(s.ProductCategories),
    simNao(s.IsActive), simNao(s.IsProductActive), simNao(s.ProductIsVisible), (s.Images || []).length,
    data(s.ReleaseDate), data(criacao),
    d.weight, d.height, d.width, d.length,
    s.DetailUrl ? `${LOJA}${s.DetailUrl}` : "", "",
  ];
}

function gravaCsv(arquivo, linhas) {
  const limpa = (v) => String(v ?? "").replace(/;/g, ",").replace(/[\r\n]+/g, " ");
  const texto = "﻿" + [CABECALHO, ...linhas].map((l) => l.map(limpa).join(";")).join("\n");
  const destino = pastaDe("exporta-catalogo", arquivo);
  try {
    fs.writeFileSync(destino, texto, "utf8");
    return destino;
  } catch (e) {
    if (e.code !== "EBUSY" && e.code !== "EPERM") throw e;
    // Planilha anterior aberta no Excel: grava ao lado em vez de perder a rodada.
    const alt = pastaDe("exporta-catalogo", arquivo.replace(/\.csv$/, "-2.csv"));
    fs.writeFileSync(alt, texto, "utf8");
    return alt;
  }
}

console.log(`Catalogo da conta ${ACCOUNT}`);
const ids = await todosOsIdsDeSku();

let feitos = 0;
const linhas = await emLotes(ids, AO_MESMO_TEMPO, async (id) => {
  const r = await vtex(`${BASE}/api/catalog_system/pvt/sku/stockkeepingunitbyid/${id}`);
  if (++feitos % 50 === 0 || feitos === ids.length) process.stdout.write(`\r  ${feitos}/${ids.length} SKUs lidos...`);
  if (!r.ok) {
    const vazia = new Array(CABECALHO.length).fill("");
    vazia[0] = id;
    vazia[CABECALHO.length - 1] = `HTTP ${r.status}`;
    return vazia;
  }
  const rc = await vtex(`${BASE}/api/catalog/pvt/stockkeepingunit/${id}`);
  const criacao = rc.ok ? (await rc.json()).CreationDate : "";
  return linhaDe(id, await r.json(), criacao);
});
process.stdout.write("\n");

const hoje = new Date().toISOString().slice(0, 10);
const destino = gravaCsv(`catalogo-${hoje}.csv`, linhas);

const erros = linhas.filter((l) => l[CABECALHO.length - 1]).length;
const produtos = new Set(linhas.map((l) => l[1]).filter(Boolean)).size;
console.log(`\n${produtos} produtos, ${ids.length} SKUs${erros ? ` (${erros} com erro -- ver coluna Erro)` : ""}.`);
console.log(`Planilha: ${destino}`);
