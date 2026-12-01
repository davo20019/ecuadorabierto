# Ecuador Abierto

Public data about Ecuador, organized in modules, with a Spanish-language website, JSON API, and one public read-only MCP server for agents.

**Ecuador Abierto keeps no data.** Every page, API call and MCP tool asks the official source at that moment. Answers are cached for up to 10 minutes so a burst of visits does not hit the source repeatedly; nothing older is kept. When a source is down, rate-limits, or cannot answer something (for example a yearly total that would need hundreds of requests), that data is simply not shown.

Modules:

- **Compras públicas** searches Ecuador's public procurement live in SERCOP's Open Contracting Data Standard (OCDS) API: by buyer, by what was bought, or by supplier, one year at a time, and shows each process with its awards and supplier RUCs linked to their SRI profile.
- **Presupuesto** shows execution of the Presupuesto General del Estado per central-government unit: initial, adjusted, accrued and paid, by spending group and month. It is read live, on each request, from the public report server behind the ministry's [Ejecución Presupuestaria](https://www.economicoproductivo.gob.ec/ejecucion-presupuestaria/) page (eSIGEF; Ministerio de Desarrollo Económico y Productivo), current to the last closed month. Nothing is stored; when that server is down, the module shows nothing.
- **SRI** looks up any taxpayer in the SRI's RUC registry (status, activity, regime, dates, legal representatives, every branch with its address, and the SRI's ghost-taxpayer flags). It calls the endpoints behind the SRI's public Consulta de RUC page live and returns what that page shows; they are not a published API and may change. The `/ruc/` page shows a profile in plain Spanish: a status verdict, SRI alerts, every tax term explained, the taxpayer's contracts with the State (live from SERCOP), branches by province and a WhatsApp share link.
- **Catálogo de datos** searches Ecuador's national open-data catalog (datosabiertos.gob.ec) live through its CKAN API.

Modules are added only where an upstream API exists to find or query the data. Elections (CNE), INEC census tables, National Assembly and Contraloría were evaluated and are not built: their sources have no API, sit behind bot protection, or publish no machine-readable files.

**[Live website](https://ecuadorabierto.com)** · **[MCP connection guide](https://ecuadorabierto.com/developers)**

## Modules

Each module uses the same layout, so adding one means adding a live client, a page, and a set of prefixed tools:

| Piece        | Path                     | Compras example                          |
| ------------ | ------------------------ | ---------------------------------------- |
| Website      | `public/<module>/`       | `/compras/`                              |
| Live client  | `src/live.ts`, `src/presupuesto.ts` | SERCOP, SRI, CKAN and Cognos calls |
| REST API     | `/api/<module>/…`        | `/api/compras/processes?buyer=cuenca`    |
| MCP tools    | `<module>_<tool>`        | `compras_search_processes`               |

## Features

- Search public contracts live by buyer, item or supplier, and open each process with its awards.
- Follow a supplier from a contract to its SRI profile and its other contracts with the State.
- See each ministry's budget, how much it has spent, and in what, straight from the ministry's report server.
- Look up any RUC or cédula on `/ruc/` and read the result in plain Spanish, with a shareable link.
- Search the national open-data catalog and reach the original files.
- Query everything through REST or 10 MCP tools.
- Deploy on Cloudflare Workers with Static Assets, without a database and without stored data.

## Run locally

Requires Node.js 22 or newer and npm. No Cloudflare account is needed for local development.

```bash
git clone https://github.com/davo20019/ecuadorabierto.git
cd ecuadorabierto
npm ci --legacy-peer-deps

npm run dev
```

Open the address printed by Wrangler (usually `http://localhost:8787`). If that port is occupied, use `npm run dev -- --port 8799`.

There is no data to generate: every module calls its source live.

`src/presupuesto.ts` is a client for the IBM Cognos server behind the ministry's [Ejecución Presupuestaria](https://www.economicoproductivo.gob.ec/ejecucion-presupuestaria/) page. No login; a report runs asynchronously (start, poll every 1.75 s with `ui.action=wait`, then fetch the output from a one-time `b_action=dc` link, with cookies kept across the steps). Everything comes from the "Consolidada por Grupo" report: run nationally as CSV for the totals by spending group and the cut-off (the last month whose accrued total moved, never the month in progress), run with `p_UDAF` as CSV for one unit, and run as HTML (for a nonexistent unit, so it renders fast) to read the "Entidad Pública" prompt, which lists every unit. Parsed answers are kept in the Cloudflare Cache API for 10 minutes; a cold request takes about 7–15 seconds and gives up after 25 seconds. The report has no committed amount, operating units, line items or budget types, and the unit list carries no amounts. Sector (central administration or higher education) is inferred from the unit's name.

## Validate

```bash
npm run typecheck
npx wrangler deploy --dry-run

# With the local server running:
npm run test:mcp -- http://localhost:8787
SKIP_LIVE=1 npm run test:mcp -- http://localhost:8787   # skip the upstream sources
```

The MCP integration test uses the official SDK client to verify initialization, tool discovery, invalid inputs, CORS, request-size limits and the website routes. With live checks on (the default) it also calls SERCOP, the SRI, the ministry's report server and datosabiertos.gob.ec, so it fails when one of them is down. Pass your server's URL if using another port or testing a deployment.

`worker-configuration.d.ts` is generated from Wrangler configuration and included for type checking. After changing bindings, run `npm run types`.

## Deploy your own instance

After running validation:

```bash
npx wrangler login
npm run deploy
```

Wrangler publishes to `https://ecuador-gasto.<your-subdomain>.workers.dev` and to the custom domain in `wrangler.jsonc` (`ecuadorabierto.com`). The Worker keeps the name `ecuador-gasto` so its original workers.dev URL keeps working for existing MCP clients. For a fork, remove the `routes` entry or set your own domain, and replace the endpoint URLs in `public/developers.html` and `public/llms.txt`.

### Domain setup

The custom-domain route requires the `ecuadorabierto.com` zone to be active in the same Cloudflare account; Wrangler creates the DNS record and certificate on deploy. `www.ecuadorabierto.com` and `ecuadorabierto.org` (apex and `www`) are not served by the Worker: give each a proxied placeholder DNS record (`A 192.0.2.1`) and a Redirect Rule that sends `301` to `https://ecuadorabierto.com` with the original path and query.

Authentication is handled by Wrangler outside the repository. Do not commit credentials, `.env` files, or `.dev.vars` files.

## Remote MCP

Endpoint: **`https://ecuadorabierto.com/mcp`** (the original `https://ecuador-gasto.davo20019.workers.dev/mcp` still works)

Transport: **Streamable HTTP**. Public access, read-only, no token required. Add the URL as a remote MCP server in a compatible client. Configuration formats vary by client; see the [connection guide](https://ecuadorabierto.com/developers).

| Tool                       | Purpose                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------- |
| `compras_search_processes` | Live: search SERCOP processes by `year`, `query`, `buyer`, `supplier`; 10 per `page`  |
| `compras_get_process`      | Live: one process by `ocid` (tender, awards, contracts, supplier RUCs)               |
| `presupuesto_get_dataset_info` | Live: year, cut-off month, national totals, year-to-date curve, source             |
| `presupuesto_search_entities`  | Live: budget units (UDAF) by `query` and `sector`, code and name only; `limit`, `offset` |
| `presupuesto_get_entity`   | Live: one unit by `code`: totals, spending groups, monthly curve                      |
| `presupuesto_list_groups`  | Live: national totals by spending group                                               |
| `sri_get_taxpayer`         | Live: any taxpayer by 13-digit `ruc`: status, representatives, branches, SRI flags   |
| `datos_search_datasets`    | Live: search datosabiertos.gob.ec by `query` and `publisher`; `limit`, `offset`       |
| `datos_get_dataset`        | Live: one catalog entry by `id` with license and download links                       |
| `datos_list_publishers`    | Live: publishing institutions and their dataset counts                                |

Resource: `ecuador-abierto://presupuesto/dataset/info`. All tools are live and annotated `openWorldHint: true`; they call upstream with a timeout and one retry on 429/503. Answers sit in the Cloudflare Cache API for up to 10 minutes and nothing older is kept, so when a source rate-limits or is down the tool returns an error naming the source. SERCOP allows 60 requests per window per IP and Worker requests share Cloudflare egress IPs, so the short cache reduces but cannot remove rate limiting. The cache is per data center and inactive on workers.dev. Every tool result includes provenance and interpretation caveats. The server uses the official MCP TypeScript SDK with stateless JSON responses. POST handles protocol requests, OPTIONS supports browser clients, and GET returns 405 because there is no server-initiated SSE stream. Request bodies are limited to 64 KiB.

Example question: “Find this year's contracts of Cuenca's municipality in SERCOP and check each supplier in the SRI.”

## JSON API

- `GET /api/compras/processes?q=hospital&buyer=…&supplier=…&year=2026&page=1` (live)
- `GET /api/compras/processes/:ocid` (live)
- `GET /api/presupuesto/meta` (live)
- `GET /api/presupuesto/entities?q=salud&sector=…&limit=20&offset=0` (live; code, name and sector)
- `GET /api/presupuesto/entities/:code` (live)
- `GET /api/presupuesto/groups` (live)
- `GET /api/sri/taxpayers/:ruc` (live)
- `GET /api/datos/datasets?q=impuestos&publisher=…&limit=20&offset=0` (live)
- `GET /api/datos/datasets/:id` (live)
- `GET /api/datos/publishers` (live)

## Project layout

- `public/index.html` — Ecuador Abierto home page listing the modules
- `public/compras/` — live contract search and process pages
- `public/presupuesto/` — budget execution explorer
- `public/ruc/` — RUC lookup with SRI profile and contracts with the State
- `public/datos/` — live open-data catalog search
- `public/` — shared styles, developer guide, and agent discovery notes
- `src/index.ts` — Worker routing and REST API
- `src/mcp.ts` — MCP tools, resources, and transport
- `src/live.ts` — SERCOP OCDS, SRI RUC lookup and datosabiertos.gob.ec CKAN API clients
- `src/presupuesto.ts` — live client for the ministry's public Cognos budget report server
- `scripts/test-mcp.mjs` — MCP integration checks
- `scripts/brand/` — Open Graph card source and `render.sh`, which regenerates the favicon PNG/ICO files and `public/og*.png` (needs Chrome and ImageMagick)
- `wrangler.jsonc` — Worker and static-asset configuration

## Data and interpretation limits

- This is an independent prototype, not an official government service.
- Ecuador Abierto keeps no data. Everything shown was fetched from the source within the last 10 minutes; when a source is down, nothing is shown.
- Compras amounts are process and award values from SERCOP, not actual payments or total government budgets. SERCOP's search returns 10 processes per page for one year, so yearly totals are shown only when they fit in a few pages (for example a supplier with few contracts).
- Live process records include each supplier's RUC; the SRI profile behind it is public information.
- SRI lookups return what the SRI's public page shows for any RUC, including natural persons (whose RUC is their cédula plus `001`) and legal representatives' names and cédulas. That is personal data under Ecuador's Ley Orgánica de Protección de Datos Personales; reuse it for a legitimate purpose and do not build profiles of individuals. The ghost-taxpayer and nonexistent-transactions flags are the SRI's own designations. The lookup is not a published API, has no stated reuse license, and may stop working without notice.
- Presupuesto covers the Presupuesto General del Estado only. Municipalities, prefectures, parishes, IESS and public companies have their own budgets and are not included, so presupuesto and compras cover different sets of entities. Figures are cumulative year to date; `devengado` (accrued) is the execution measure. Some budget units are accounting units such as debt service or transfers. Figures are eSIGEF as it is at the time of the request (cached up to 10 minutes), so a past month can differ slightly from what was published at the time.
- Live results reflect each source at the time of the request (cached up to 10 minutes). Catalog descriptions are written by each publisher, and each dataset has its own license.

## License and attribution

Project code and original documentation are licensed under the [MIT License](LICENSE).

SERCOP source data is separately attributed under [CC BY 3.0 Ecuador](https://creativecommons.org/licenses/by/3.0/ec/), Budget data is read live from the ministry's public report server, which publishes it as public information with no stated license; every presupuesto answer names the source. The MIT license does not relicense source data or third-party dependencies. Preserve SERCOP attribution and the data license when reusing derived datasets.

SRI data comes from its public [Consulta de RUC](https://srienlinea.sri.gob.ec/sri-en-linea/SriRucWeb/ConsultaRuc/Consultas/consultaRuc) and has no published license.

Source: [SERCOP — Contrataciones Abiertas Ecuador](https://datosabiertos.compraspublicas.gob.ec/PLATAFORMA/datos-abiertos).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and data-handling expectations.
