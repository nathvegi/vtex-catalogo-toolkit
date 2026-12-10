/** Apaga em massa as imagens dos produtos, a partir das referencias.
 *
 *  Sobe uma tela no SEU computador (localhost) e abre o navegador. Nada disso
 *  fica exposto na internet: a credencial continua no .env desta pasta.
 *
 *  O caminho na VTEX, para quem for mexer aqui depois:
 *
 *    referencia -> /catalog_system/pvt/products/productgetbyrefid/{ref}   -> produto
 *    produto    -> /catalog_system/pvt/sku/stockkeepingunitByProductId/{id} -> SKUs
 *    SKU        -> /catalog/pvt/stockkeepingunit/{sku}/file               -> imagens
 *    apagar     -> DELETE no mesmo endereco, SEM o id do arquivo no fim
 *
 *  Essa ultima linha e a que importa para a velocidade: o DELETE sem o
 *  SkuFileId derruba TODAS as imagens do SKU numa chamada so. Uma rodada de 100
 *  referencias sao ~700 chamadas em vez de ~2100.
 *
 *  ATENCAO -- duas coisas descobertas testando numa loja real, e que valem
 *  mais que qualquer comentario educado:
 *
 *  1) O campo "Url" que a VTEX devolve para cada imagem aponta para o servidor
 *     de origem (www.sualoja.com.br/uploadimagens/...) e ESTA MORTO -- da 404.
 *     A unica copia viva esta na CDN da loja, pelo ArchiveId. Por isso o
 *     backup baixa os bytes de verdade e nao se contenta em anotar a URL: a URL
 *     anotada nao traria nada de volta.
 *
 *  2) Uma referencia de PRODUTO vira varios SKUs (aquela virou 7, um por
 *     tamanho). Quem digita 100 referencias esta pedindo para apagar imagem de
 *     ~700 SKUs. E por isso que a tela mostra o produto aberto em SKUs antes de
 *     deixar apagar, em vez de so contar referencias.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BASE, H, ACCOUNT, SAIDA, ROOT, pastaDe } from "./lib/env.mjs";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const ENTRADA = path.join(ROOT, "entrada");

/** Quantas chamadas a VTEX ao mesmo tempo. Seis passa longe do teto do catalogo
 *  e ainda assim faz as ~700 leituras de uma rodada em pouco mais de um minuto.
 *  Se comecar a aparecer 429 no relatorio, baixe -- nao suba. */
const AO_MESMO_TEMPO = 6;

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/** Erro de permissao da chave. Tem classe propria porque ele NAO e mais um erro
 *  entre outros: ele para a rodada inteira. Ver o comentario em apagar(). */
class SemPermissao extends Error {}

/** Chamada a VTEX com nova tentativa no 429 (excesso) e no 5xx (VTEX fora do
 *  ar por um instante). O 403 nunca e retentado: insistir numa porta trancada
 *  so gasta tempo. */
async function vtex(url, opcoes = {}, tentativas = 4) {
  for (let i = 0; ; i++) {
    let r;
    try {
      r = await fetch(url, { ...opcoes, headers: { ...H, ...(opcoes.headers || {}) } });
    } catch (e) {
      if (i >= tentativas) throw e;
      await espera(700 * 2 ** i);
      continue;
    }
    if (r.status === 403 || r.status === 401) {
      throw new SemPermissao(
        `A chave do .env nao tem permissao para isto (HTTP ${r.status}).\n` +
        `Ela le o catalogo, mas escrever e outra funcao no Gerenciamento de\n` +
        `Licencas da VTEX. Peca a funcao de escrita no Catalogo para a App Key.`
      );
    }
    if (r.status === 429 || r.status >= 500) {
      if (i >= tentativas) return r;
      await espera(700 * 2 ** i);
      continue;
    }
    return r;
  }
}

/** Roda fn sobre os itens com no maximo `limite` em voo. Devolve na ordem de
 *  entrada, porque o relatorio tem que sair na ordem que voce digitou. */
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

const miniatura = (archiveId) => `https://${ACCOUNT}.vtexassets.com/arquivos/ids/${archiveId}-160-160`;
const original = (archiveId) => `https://${ACCOUNT}.vtexassets.com/arquivos/ids/${archiveId}`;

/** Olha uma referencia e devolve o produto com seus SKUs e imagens. So leitura:
 *  nada aqui e capaz de apagar coisa alguma. */
async function olhaReferencia(ref) {
  const rp = await vtex(`${BASE}/api/catalog_system/pvt/products/productgetbyrefid/${encodeURIComponent(ref)}`);
  if (rp.status === 404) return { ref, estado: "nao-encontrada", motivo: "Nenhum produto com essa referencia" };
  if (!rp.ok) return { ref, estado: "erro", motivo: `HTTP ${rp.status} ao buscar o produto` };

  const produto = await rp.json();
  const rs = await vtex(`${BASE}/api/catalog_system/pvt/sku/stockkeepingunitByProductId/${produto.Id}`);
  if (!rs.ok) return { ref, estado: "erro", motivo: `HTTP ${rs.status} ao listar os SKUs` };

  const brutos = await rs.json();
  if (!Array.isArray(brutos) || !brutos.length) {
    return { ref, estado: "sem-sku", produtoId: produto.Id, produto: produto.Name, motivo: "Produto sem SKU" };
  }

  const skus = await emLotes(brutos, AO_MESMO_TEMPO, async (s) => {
    const ra = await vtex(`${BASE}/api/catalog/pvt/stockkeepingunit/${s.Id}/file`);
    const base = { id: s.Id, nome: s.NameComplete || s.Name, refId: s.RefId || s.AlternateIds?.RefId || "" };
    if (!ra.ok) return { ...base, erro: `HTTP ${ra.status} ao listar as imagens`, imagens: [] };
    const arquivos = await ra.json();
    return {
      ...base,
      imagens: (Array.isArray(arquivos) ? arquivos : []).map((a) => ({
        skuFileId: a.Id,
        archiveId: a.ArchiveId,
        nome: a.Name || "",
        rotulo: a.Label || "",
        principal: !!a.IsMain,
        miniatura: miniatura(a.ArchiveId),
        bruto: a,
      })),
    };
  });

  return { ref, estado: "ok", produtoId: produto.Id, produto: produto.Name, skus };
}

/** A ultima simulacao, guardada na memoria do servidor.
 *
 *  A tela nao manda "apague o SKU 19983": ela manda "apague os SKUs que voce ja
 *  tinha me mostrado, destes aqui". Sem isso, qualquer coisa que falasse com
 *  localhost poderia mandar apagar SKU que voce nunca viu na tela. */
let ultima = null;

const carimbo = () =>
  new Date().toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-");

function gravaCsv(arquivo, cabecalho, linhas) {
  const limpa = (v) => String(v ?? "").replace(/;/g, ",").replace(/[\r\n]+/g, " ");
  const texto = "﻿" + [cabecalho, ...linhas].map((l) => l.map(limpa).join(";")).join("\n");
  const destino = pastaDe("apaga-imagens", arquivo);
  try {
    fs.writeFileSync(destino, texto, "utf8");
    return destino;
  } catch (e) {
    if (e.code !== "EBUSY" && e.code !== "EPERM") throw e;
    const alt = pastaDe("apaga-imagens", arquivo.replace(/\.csv$/, `-2.csv`));
    fs.writeFileSync(alt, texto, "utf8");
    return alt;
  }
}

/** Baixa os bytes de uma imagem da CDN. Nao usa o header da VTEX de proposito:
 *  a CDN e publica e mandar a App Key para ela seria vazar credencial a toa. */
async function baixa(archiveId, destino, tentativas = 3) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(original(archiveId));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      fs.writeFileSync(destino, Buffer.from(await r.arrayBuffer()));
      return;
    } catch (e) {
      if (i >= tentativas) throw e;
      await espera(500 * 2 ** i);
    }
  }
}

const seguro = (s) => String(s).replace(/[^\w.-]+/g, "_").slice(0, 60);

/** Apaga, em fluxo: cada SKU vira uma linha no relatorio assim que resolve.
 *  `conta` e chamada a cada evento para a tela ir andando. */
async function apagar({ skusPedidos, comBackup }, conta) {
  const marca = carimbo();
  const alvos = [];
  for (const p of ultima.produtos) {
    if (p.estado !== "ok") continue;
    for (const s of p.skus) {
      if (skusPedidos.has(s.id) && s.imagens.length) alvos.push({ produto: p, sku: s });
    }
  }

  let pastaBackup = null;
  if (comBackup) {
    pastaBackup = pastaDe("apaga-imagens", `backup-${marca}`);
    fs.mkdirSync(pastaBackup, { recursive: true });
    fs.writeFileSync(
      path.join(pastaBackup, "metadados.json"),
      JSON.stringify(
        alvos.map(({ produto, sku }) => ({
          referencia: produto.ref,
          produtoId: produto.produtoId,
          produto: produto.produto,
          skuId: sku.id,
          sku: sku.nome,
          imagens: sku.imagens.map((i) => i.bruto),
        })),
        null,
        2
      ),
      "utf8"
    );
    conta({ tipo: "aviso", texto: `Backup em ${pastaBackup}` });
  }

  const linhas = [];
  let parou = null;

  for (const { produto, sku } of alvos) {
    if (parou) break;

    // Backup primeiro, apagar depois. Nunca o contrario: depois de apagar, a
    // associacao com o ArchiveId sumiu e pode nao haver de onde baixar.
    if (pastaBackup) {
      const dir = path.join(pastaBackup, seguro(produto.ref), String(sku.id));
      fs.mkdirSync(dir, { recursive: true });
      let falhou = 0;
      for (const [n, img] of sku.imagens.entries()) {
        const nome = `${String(n + 1).padStart(2, "0")}_${seguro(img.nome || img.archiveId)}.jpg`;
        try {
          await baixa(img.archiveId, path.join(dir, nome));
        } catch {
          falhou++;
        }
      }
      if (falhou) {
        // Backup furado e motivo para NAO apagar este SKU. Vale mais deixar a
        // imagem no ar e voce resolver na mao do que apagar sem copia.
        linhas.push([produto.ref, produto.produto, sku.id, sku.nome, sku.imagens.length, "PULADO",
          `${falhou} imagem(ns) nao baixaram no backup -- nada foi apagado deste SKU`]);
        conta({ tipo: "sku", skuId: sku.id, ok: false, texto: `${produto.ref} / ${sku.nome}: backup falhou, pulei` });
        continue;
      }
    }

    try {
      const r = await vtex(`${BASE}/api/catalog/pvt/stockkeepingunit/${sku.id}/file`, { method: "DELETE" });
      const ok = r.ok || r.status === 204;
      linhas.push([produto.ref, produto.produto, sku.id, sku.nome, sku.imagens.length,
        ok ? "APAGADO" : "ERRO", ok ? "" : `HTTP ${r.status}`]);
      conta({ tipo: "sku", skuId: sku.id, ok, texto: `${produto.ref} / ${sku.nome}: ${ok ? "apagado" : `HTTP ${r.status}`}` });
    } catch (e) {
      if (e instanceof SemPermissao) {
        // Para tudo. Se a chave nao pode escrever, os outros 699 SKUs vao dar o
        // mesmo 403 -- insistir so enche o relatorio de ruido.
        parou = e.message;
        linhas.push([produto.ref, produto.produto, sku.id, sku.nome, sku.imagens.length, "PARADO", "sem permissao"]);
        break;
      }
      linhas.push([produto.ref, produto.produto, sku.id, sku.nome, sku.imagens.length, "ERRO", String(e.message || e)]);
      conta({ tipo: "sku", skuId: sku.id, ok: false, texto: `${produto.ref} / ${sku.nome}: ${e.message || e}` });
    }
  }

  // Quem nao foi pedido tambem entra no relatorio, senao daqui a um mes nao ha
  // como saber se a referencia foi poupada ou esquecida.
  for (const p of ultima.produtos) {
    if (p.estado === "ok") {
      for (const s of p.skus) {
        if (!skusPedidos.has(s.id)) {
          linhas.push([p.ref, p.produto, s.id, s.nome, s.imagens.length, "NAO PEDIDO", "desmarcado na tela"]);
        } else if (!s.imagens.length) {
          linhas.push([p.ref, p.produto, s.id, s.nome, 0, "SEM IMAGEM", "o SKU ja estava sem foto"]);
        }
      }
    } else {
      linhas.push([p.ref, p.produto || "", "", "", "", p.estado.toUpperCase(), p.motivo || ""]);
    }
  }

  const arquivo = gravaCsv(`relatorio-${marca}.csv`,
    ["referencia", "produto", "sku_id", "sku", "imagens", "resultado", "detalhe"], linhas);

  return {
    relatorio: arquivo,
    backup: pastaBackup,
    apagados: linhas.filter((l) => l[5] === "APAGADO").length,
    imagens: linhas.filter((l) => l[5] === "APAGADO").reduce((a, l) => a + Number(l[4] || 0), 0),
    erros: linhas.filter((l) => l[5] === "ERRO" || l[5] === "PULADO").length,
    parou,
  };
}

// ---------------------------------------------------------------- servidor

function corpo(req) {
  return new Promise((ok, falha) => {
    const p = [];
    req.on("data", (c) => p.push(c));
    req.on("end", () => {
      try { ok(JSON.parse(Buffer.concat(p).toString("utf8") || "{}")); } catch (e) { falha(e); }
    });
    req.on("error", falha);
  });
}

/** NDJSON: uma linha JSON por evento. A tela le conforme chega, em vez de
 *  esperar um minuto olhando para o nada. */
function fluxo(res) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache" });
  return (obj) => res.write(JSON.stringify(obj) + "\n");
}

const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(AQUI, "apaga-imagens.html")));
    }

    if (req.method === "GET" && url.pathname === "/api/entrada") {
      let arquivos = [];
      if (fs.existsSync(ENTRADA)) {
        arquivos = fs.readdirSync(ENTRADA).filter((f) => /\.(txt|csv)$/i.test(f));
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ arquivos, conta: ACCOUNT }));
    }

    if (req.method === "GET" && url.pathname === "/api/entrada/ler") {
      const nome = path.basename(url.searchParams.get("arquivo") || "");
      const alvo = path.join(ENTRADA, nome);
      if (!nome || !fs.existsSync(alvo)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ erro: "arquivo nao encontrado" }));
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(fs.readFileSync(alvo, "utf8"));
    }

    if (req.method === "POST" && url.pathname === "/api/simular") {
      const { refs } = await corpo(req);
      const lista = [...new Set((refs || []).map((r) => String(r).trim()).filter(Boolean))];
      const conta = fluxo(res);
      conta({ tipo: "inicio", total: lista.length });

      let feitas = 0;
      const produtos = await emLotes(lista, 3, async (ref) => {
        let p;
        try {
          p = await olhaReferencia(ref);
        } catch (e) {
          p = { ref, estado: "erro", motivo: e instanceof SemPermissao ? "sem permissao de leitura" : String(e.message || e) };
        }
        conta({ tipo: "andou", feitas: ++feitas, total: lista.length, ref });
        return p;
      });

      ultima = { id: carimbo(), produtos };
      // As imagens vao para a tela sem o objeto bruto da VTEX -- ele so serve
      // para o metadados.json do backup e nao tem por que trafegar 2000 vezes.
      conta({
        tipo: "fim",
        simulacao: ultima.id,
        produtos: produtos.map((p) => ({
          ...p,
          skus: p.skus?.map((s) => ({ ...s, imagens: s.imagens.map(({ bruto, ...i }) => i) })),
        })),
      });
      return res.end();
    }

    if (req.method === "POST" && url.pathname === "/api/apagar") {
      const { simulacao, skus, backup } = await corpo(req);
      if (!ultima || simulacao !== ultima.id) {
        res.writeHead(409, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ erro: "A simulacao mudou. Rode a simulacao de novo antes de apagar." }));
      }
      const conta = fluxo(res);
      const pedidos = new Set((skus || []).map(Number));
      conta({ tipo: "inicio", total: pedidos.size });
      try {
        const resumo = await apagar({ skusPedidos: pedidos, comBackup: !!backup }, conta);
        conta({ tipo: "fim", ...resumo });
      } catch (e) {
        conta({ tipo: "fim", erroGeral: e instanceof SemPermissao ? e.message : String(e.message || e) });
      }
      // Simulacao gasta: obriga a olhar de novo antes de uma segunda rodada.
      ultima = null;
      return res.end();
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("nao encontrado");
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ erro: String(e.message || e) }));
  }
});

function sobe(porta) {
  servidor.once("error", (e) => {
    // Porta ocupada por outra coisa sua: tenta a seguinte em vez de morrer com
    // um EADDRINUSE que nao diz nada a quem so rodou npm run apagar-imagens.
    if (e.code === "EADDRINUSE" && porta < 3020) return sobe(porta + 1);
    throw e;
  });
  servidor.listen(porta, "127.0.0.1", () => {
    const endereco = `http://localhost:${porta}`;
    console.log("");
    console.log("  APAGAR IMAGENS DE PRODUTOS -- loja " + ACCOUNT);
    console.log("  " + "=".repeat(52));
    console.log(`  Tela aberta em ${endereco}`);
    console.log(`  Resultados em ${path.join(SAIDA, "apaga-imagens")}`);
    console.log("");
    console.log("  Isto roda SO no seu computador. Ninguem de fora alcanca.");
    console.log("  Aperte Ctrl+C (ou feche esta janela) quando terminar.");
    console.log("");
    // Abre o navegador padrao no Windows, macOS ou Linux.
    const abrir = process.platform === "win32" ? `start "" "${endereco}"`
      : process.platform === "darwin" ? `open "${endereco}"` : `xdg-open "${endereco}"`;
    exec(abrir, () => {});
  });
}

sobe(3010);
