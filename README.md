# vtex-catalogo-toolkit

Três ferramentas de catálogo para lojas **VTEX**, feitas para o dia a dia de
quem cuida de produto:

| Ferramenta | Comando | O que faz |
|---|---|---|
| **Exportar catálogo** | `npm run catalogo` | Baixa todos os produtos e SKUs para um CSV que abre no Excel. Só lê. |
| **Estoque de uma lista** | `npm run estoque -- entrada/lista.xlsx` | Recebe uma planilha de referências e devolve o estoque da VTEX de cada uma. Só lê. |
| **Apagar imagens em massa** | `npm run apagar-imagens` | Abre uma tela local para apagar as imagens de vários produtos de uma vez, com prévia, confirmação e backup. **Altera o catálogo.** |

Usam as APIs REST de catálogo e logística (`catalog_system`, `catalog`,
`logistics`). Foram usadas em produção numa loja VTEX legacy (CMS).

> **Não é um produto oficial da VTEX.** Use por sua conta e risco.

## Instalação

Precisa de **Node.js 18+**.

```bash
git clone https://github.com/nathvegi/vtex-catalogo-toolkit.git
cd vtex-catalogo-toolkit
npm install                 # instala só o exceljs (planilhas)
cp .env.example .env        # no Windows (cmd): copy .env.example .env
```

### Chave de API

No Admin da VTEX, crie um **perfil de acesso** com estas permissões e gere
uma **chave de aplicação** (*Account settings* > *Application keys*)
associada a ele:

| Recurso | Usado por | Acesso |
|---|---|---|
| Catálogo | as três ferramentas | leitura, e **escrita** só se for usar o apagar imagens |
| Logística: estoque | estoque de uma lista | leitura |

Preencha o `.env`:

```ini
VTEX_ACCOUNT=nomedasualoja          # o "nomedasualoja" de nomedasualoja.myvtex.com
VTEX_APP_KEY=vtexappkey-nomedasualoja-XXXXXX
VTEX_APP_TOKEN=...
LOJA_URL=https://www.sualoja.com.br # opcional: para o link de cada produto no CSV
```

Tudo que as ferramentas geram vai para `saida/<ferramenta>/`, que fica fora
do git.

---

## Exportar catálogo

```bash
npm run catalogo
```

Gera uma linha por SKU, com o produto ao lado: referência, EAN, variação,
marca, categoria, se está ativo e visível, data de criação e link. Sai em
`saida/exporta-catalogo/catalogo-AAAA-MM-DD.csv`, separado por `;` e já com a
codificação certa para o Excel.

Faz duas chamadas por SKU, com 6 ao mesmo tempo: cerca de 20 mil SKUs levam
uns 30 minutos. Os erros 429 (limite de requisições) e 5xx são repetidos
sozinhos.

Caminho na API, para quem for mexer:
1. `GET /api/catalog_system/pvt/sku/stockkeepingunitids?page=N&pagesize=1000`
   devolve todos os ids de SKU.
2. `GET /api/catalog_system/pvt/sku/stockkeepingunitbyid/{id}` devolve o SKU
   com os dados do produto.
3. `GET /api/catalog/pvt/stockkeepingunit/{id}` só para a data de criação.

Preço e estoque não vêm daqui; o estoque é a ferramenta abaixo.

## Estoque de uma lista de referências

```bash
npm run estoque -- entrada/lista.xlsx
```

A planilha precisa de uma coluna chamada **Referencia** (a referência do
*produto*) na primeira linha de qualquer aba. A saída é a mesma planilha com
duas colunas novas, "Estoque total VTEX" e "Obs. estoque", mais as abas:
- **Detalhe por SKU**, com o estoque de cada SKU;
- **Nao estao na VTEX**, com as referências que não foram encontradas;
- **Erro na consulta**, com o que falhou na API.

O resultado fica em `saida/estoque-de/`.

- O script descobre os SKUs de cada produto pelo **último catálogo
  exportado**. Rode `npm run catalogo` antes se ele estiver velho.
- **"Disponível" = total − reservado.** Reservado é pedido feito e ainda não
  faturado.
- Estoque "infinito" (1.000.000 ou `hasUnlimitedQuantity`) fica fora da soma e é
  indicado na observação.

## Apagar imagens em massa

```bash
npm run apagar-imagens
```

Sobe uma tela em `http://127.0.0.1:3010` (se a porta estiver ocupada, tenta
até a 3020) e abre o navegador. A tela só é acessível do seu computador, e a
chave da VTEX não sai do `.env`. Para encerrar, aperte `Ctrl+C` no terminal.

Fluxo:
1. Cole as referências de **produto**, uma por linha. Ou coloque um `.txt`
   ou `.csv` na pasta `entrada/` e escolha pela tela.
2. **Simular:** a tela mostra cada produto aberto em SKUs, com as miniaturas
   das imagens. Uma referência costuma virar vários SKUs (um por tamanho ou
   cor): 100 referências podem ser 700 SKUs.
3. Marque se quer **backup**: as imagens são baixadas para
   `saida/apaga-imagens/backup-<data>/` antes de apagar, junto de um
   `metadados.json`. Se o backup de um SKU falhar, aquele SKU **não** é
   apagado.
4. Digite `APAGAR` para confirmar. Só é possível apagar exatamente o que foi
   simulado por último.
5. Ao final, um relatório em `saida/apaga-imagens/relatorio-<data>.csv`.

Detalhes que valem saber:
- O `DELETE /api/catalog/pvt/stockkeepingunit/{sku}/file` sem o id do
  arquivo apaga **todas** as imagens do SKU numa chamada só. É o que torna a
  ferramenta rápida.
- **A URL que a VTEX devolve para cada imagem costuma estar morta.** Ela
  aponta para o servidor de origem do upload. A única cópia viva fica na CDN,
  em `https://<conta>.vtexassets.com/arquivos/ids/<ArchiveId>`, e é dela que
  o backup baixa os arquivos. Guardar só a URL não traria nada de volta.

## Licença

[MIT](LICENSE)
