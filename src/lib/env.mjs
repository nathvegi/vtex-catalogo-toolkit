// Configuração compartilhada pelos scripts.
//
// Lê o .env da RAIZ do projeto, sem dependência externa. Variáveis já
// definidas no ambiente têm prioridade sobre o .env.
//
// Exige VTEX_ACCOUNT, VTEX_APP_KEY e VTEX_APP_TOKEN. Crie a chave em:
// Admin VTEX > Configurações da conta > Chaves de aplicação.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Raiz do projeto (a pasta que contém package.json). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function leEnv() {
  const env = {};
  const arq = path.join(ROOT, ".env");
  if (fs.existsSync(arq)) {
    for (const linha of fs.readFileSync(arq, "utf8").split(/\r?\n/)) {
      const m = linha.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
      if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  for (const [k, v] of Object.entries(process.env)) if (v) env[k] = v;
  return env;
}

const ENV = leEnv();

function exige(chave) {
  if (!ENV[chave]) {
    console.error(`\n[config] ${chave} não está definido no .env (${path.join(ROOT, ".env")}).` +
      `\n         Crie uma chave de aplicação no Admin VTEX e veja o .env.example.\n`);
    process.exit(1);
  }
  return ENV[chave];
}

export const ACCOUNT = exige("VTEX_ACCOUNT");

/** API "commercestable": catálogo, logística. */
export const BASE = `https://${ACCOUNT}.vtexcommercestable.com.br`;

/** Headers de autenticação para as chamadas privadas (pvt). */
export const H = {
  "X-VTEX-API-AppKey": exige("VTEX_APP_KEY"),
  "X-VTEX-API-AppToken": exige("VTEX_APP_TOKEN"),
  Accept: "application/json",
};

/** Domínio público da loja, para montar o link de cada produto (opcional). */
export const LOJA_URL = (ENV.LOJA_URL || "").replace(/\/+$/, "");

/** Onde tudo que os scripts geram vai parar. Fica fora do git. */
export const SAIDA = path.join(ROOT, "saida");

/** Caminho de um arquivo gerado, dentro de saida/<script>/. */
export function pastaDe(script, nome) {
  const dir = path.join(SAIDA, script);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, nome);
}
