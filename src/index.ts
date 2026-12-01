import { handleMcp } from "./mcp";
import {
  UpstreamError,
  getDataset,
  getProcess,
  getTaxpayer,
  listPublishers,
  searchDatasets,
  searchProcesses,
} from "./live";
import {
  getBudgetEntity,
  getBudgetGroups,
  getBudgetMeta,
  searchBudgetEntities,
} from "./presupuesto";
// Worker for Ecuador Abierto. Each data module lives under /<module>/ for the
// website and /api/<module>/ for REST. Ecuador Abierto keeps no data: every
// endpoint calls the official source live (src/live.ts for SERCOP, SRI and CKAN,
// src/presupuesto.ts for the finance ministry's report server).

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "cache-control": "public, max-age=3600",
};

const json = (data: unknown, status = 200, maxAge = 3600) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, "cache-control": `public, max-age=${maxAge}` },
  });

// Live endpoints: shorter browser cache, and upstream failures keep their status.
async function live(fn: () => Promise<unknown>): Promise<Response> {
  try {
    return json(await fn(), 200, 600);
  } catch (e) {
    if (e instanceof UpstreamError)
      return json({ error: e.message }, e.status, 0);
    throw e;
  }
}

const int = (v: string | null, def: number, min: number, max: number) => {
  const n = Number(v ?? def);
  return Number.isInteger(n) ? Math.min(Math.max(n, min), max) : def;
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const q = url.searchParams;
    const p = url.pathname;

    if (p === "/mcp" || p === "/mcp/") return handleMcp(req);

    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);

    // ---------- compras (live, SERCOP OCDS API) ----------

    // GET /api/compras/processes?q=hospital&buyer=…&supplier=…&year=2026&page=1
    if (p === "/api/compras/processes") {
      const thisYear = new Date().getUTCFullYear();
      return live(() =>
        searchProcesses({
          year: int(q.get("year"), thisYear, 2015, thisYear),
          query: q.get("q")?.slice(0, 200) || undefined,
          buyer: q.get("buyer")?.slice(0, 200) || undefined,
          supplier: q.get("supplier")?.slice(0, 200) || undefined,
          page: int(q.get("page"), 1, 1, 10000),
        }),
      );
    }

    // GET /api/compras/processes/:ocid
    const po = p.match(/^\/api\/compras\/processes\/(ocds-[\w.-]{1,120})$/);
    if (po) return live(() => getProcess(po[1]));

    // ---------- presupuesto (live, ministry's Cognos report server) ----------

    // GET /api/presupuesto/meta
    if (p === "/api/presupuesto/meta") return live(getBudgetMeta);

    // GET /api/presupuesto/entities?q=salud&sector=…&limit=20&offset=0
    if (p === "/api/presupuesto/entities")
      return live(() =>
        searchBudgetEntities({
          query: q.get("q")?.slice(0, 200) ?? "",
          sector: q.get("sector")?.slice(0, 100) || undefined,
          limit: int(q.get("limit"), 20, 1, 200),
          offset: int(q.get("offset"), 0, 0, 10000),
        }),
      );

    // GET /api/presupuesto/entities/:code
    const pe = p.match(/^\/api\/presupuesto\/entities\/(\d{1,6})$/);
    if (pe) return live(() => getBudgetEntity(pe[1]));

    // GET /api/presupuesto/groups
    if (p === "/api/presupuesto/groups") return live(getBudgetGroups);

    // ---------- sri (live, SRI public RUC lookup) ----------

    // GET /api/sri/taxpayers/:ruc   (companies and public entities only)
    const st = p.match(/^\/api\/sri\/taxpayers\/(\d{13})$/);
    if (st) return live(() => getTaxpayer(st[1]));

    // ---------- datos (live, datosabiertos.gob.ec CKAN API) ----------

    // GET /api/datos/datasets?q=presupuesto&publisher=…&limit=20&offset=0
    if (p === "/api/datos/datasets")
      return live(() =>
        searchDatasets({
          query: q.get("q")?.slice(0, 200) ?? "",
          publisher: q.get("publisher")?.slice(0, 100) || undefined,
          limit: int(q.get("limit"), 20, 1, 100),
          offset: int(q.get("offset"), 0, 0, 10000),
        }),
      );

    // GET /api/datos/datasets/:id
    const dd = p.match(/^\/api\/datos\/datasets\/([\w-]{1,200})$/);
    if (dd) return live(() => getDataset(dd[1]));

    // GET /api/datos/publishers
    if (p === "/api/datos/publishers") return live(listPublishers);

    if (p.startsWith("/api/")) return json({ error: "not found" }, 404);
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
