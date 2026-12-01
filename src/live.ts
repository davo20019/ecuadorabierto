// Live clients for upstream APIs, shared by REST (src/index.ts) and MCP (src/mcp.ts).
//
// - SERCOP OCDS API: search procurement processes and read one record by ocid.
// - datosabiertos.gob.ec CKAN API: search and describe Ecuador's open-data catalog.
// - SRI RUC lookup: the endpoints behind SRI's public "Consulta de RUC" page. They are
//   not a published API and may change without notice; only companies and public
//   entities are looked up, and legal representatives are never returned.
//
// Upstream servers are slow, return 503s, and SERCOP allows 60 requests per window per
// IP (shared with every other Worker on the same Cloudflare egress IP). So every call
// has a timeout, answers are kept in the edge cache, and when the source refuses or is
// down a previously seen answer is served marked stale. Only a request never seen
// before fails, as UpstreamError with a message naming the source.

const SERCOP = "https://datosabiertos.compraspublicas.gob.ec/PLATAFORMA/api";
const CKAN = "https://www.datosabiertos.gob.ec/api/3/action";
const SRI =
  "https://srienlinea.sri.gob.ec/sri-catastro-sujeto-servicio-internet/rest";

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

// How long a cached answer counts as fresh, in seconds. Copies are kept for a week
// so they can stand in when the source is unavailable.
const FRESH = {
  search: 3600,
  record: 6 * 3600,
  catalog: 6 * 3600,
  taxpayer: 24 * 3600,
};
const KEEP = 7 * 24 * 3600;

// Freshness of a live answer, included in API and MCP results.
export type Retrieved = { fetchedAt: string; stale: boolean };

async function upstream(url: string, source: string): Promise<unknown> {
  const get = () =>
    fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
  let res: Response;
  try {
    res = await get();
    // SERCOP rate-limits shared Cloudflare egress IPs now and then: retry once.
    if (res.status === 429 || res.status === 503) {
      const wait = Math.min(Number(res.headers.get("retry-after")) || 1, 3);
      await new Promise((r) => setTimeout(r, wait * 1000));
      res = await get();
    }
  } catch {
    throw new UpstreamError(`${source} did not respond. Try again later.`, 504);
  }
  if (res.status === 404) throw new UpstreamError("Not found", 404);
  if (!res.ok)
    throw new UpstreamError(
      `${source} returned HTTP ${res.status}. Try again later.`,
    );
  try {
    return await res.json();
  } catch {
    throw new UpstreamError(`${source} returned an unexpected response.`);
  }
}

async function getJson(
  url: string,
  source: string,
  fresh: number,
): Promise<{ body: unknown } & Retrieved> {
  // Cache API is per data center and a no-op on workers.dev; it is best effort.
  const cache = caches.default;
  const key = new Request(
    `https://ecuadorabierto.com/__upstream/${encodeURIComponent(url)}`,
  );
  const hit = await cache.match(key).catch(() => undefined);
  const cachedAt = hit?.headers.get("x-fetched-at");
  const age = cachedAt ? (Date.now() - Date.parse(cachedAt)) / 1000 : Infinity;
  if (hit && age < fresh)
    return { body: await hit.json(), fetchedAt: cachedAt!, stale: false };
  try {
    const body = await upstream(url, source);
    const fetchedAt = new Date().toISOString();
    await cache
      .put(
        key,
        new Response(JSON.stringify(body), {
          headers: {
            "content-type": "application/json",
            "cache-control": `public, max-age=${KEEP}`,
            "x-fetched-at": fetchedAt,
          },
        }),
      )
      .catch(() => {});
    return { body, fetchedAt, stale: false };
  } catch (e) {
    // Rate limited or down: an older answer beats an error. A 404 is an answer.
    if (hit && cachedAt && !(e instanceof UpstreamError && e.status === 404))
      return { body: await hit.json(), fetchedAt: cachedAt, stale: true };
    throw e;
  }
}

const num = (v: unknown) => {
  const n = Number(v);
  return v === null || v === undefined || v === "" || !Number.isFinite(n)
    ? null
    : n;
};

// ---------- SERCOP ----------

export const SERCOP_SOURCE = {
  source: "SERCOP, Contrataciones Abiertas Ecuador (OCDS API)",
  sourceUrl: "https://datosabiertos.compraspublicas.gob.ec/PLATAFORMA",
  license: "CC BY 3.0 EC",
  licenseUrl: "https://creativecommons.org/licenses/by/3.0/ec/",
};

export const processUrl = (ocid: string) =>
  `https://datosabiertos.compraspublicas.gob.ec/PLATAFORMA/ocds/${encodeURIComponent(ocid)}`;

type SearchRow = {
  ocid: string;
  year: number;
  month: number;
  method: string | null;
  internal_type: string | null;
  locality: string | null;
  region: string | null;
  buyer: string | null;
  amount: string | null;
  budget: string | null;
  date: string | null;
  title: string | null;
  description: string | null;
};

export async function searchProcesses(p: {
  year: number;
  query?: string;
  buyer?: string;
  supplier?: string;
  page: number;
}) {
  const qs = new URLSearchParams({ year: String(p.year), page: String(p.page) });
  if (p.query) qs.set("search", p.query);
  if (p.buyer) qs.set("buyer", p.buyer);
  if (p.supplier) qs.set("supplier", p.supplier);
  const got = await getJson(`${SERCOP}/search_ocds?${qs}`, "SERCOP", FRESH.search);
  const d = got.body as {
    total: number;
    page: number;
    pages: number;
    data: SearchRow[];
  };
  if (!Array.isArray(d?.data))
    throw new UpstreamError("SERCOP returned an unexpected response.");
  return {
    total: d.total,
    page: d.page,
    pages: d.pages,
    nextPage: d.page < d.pages ? d.page + 1 : null,
    results: d.data.map((r) => ({
      ocid: r.ocid,
      title: r.title,
      description: r.description,
      buyer: r.buyer,
      type: r.internal_type,
      method: r.method,
      locality: r.locality,
      province: r.region,
      amount: num(r.amount),
      budget: num(r.budget),
      date: r.date,
      url: processUrl(r.ocid),
    })),
    fetchedAt: got.fetchedAt,
    stale: got.stale,
  };
}

type Party = { id?: string; name?: string };

// RUC third digit: 9 = company (sociedad), 6 = public entity, 0-5 = natural person,
// whose RUC is their cédula plus 001. Only the first two are ever published.
export const isOrgRuc = (ruc: string | null | undefined): ruc is string =>
  !!ruc && /^\d{2}[69]\d{10}$/.test(ruc);
type Release = {
  ocid: string;
  date?: string;
  tag?: string[];
  buyer?: { id?: string; name?: string };
  tender?: {
    title?: string;
    description?: string;
    status?: string;
    procurementMethod?: string;
    procurementMethodDetails?: string;
    value?: { amount?: number; currency?: string };
    tenderPeriod?: { startDate?: string; endDate?: string };
  };
  awards?: {
    date?: string;
    status?: string;
    description?: string;
    value?: { amount?: number; currency?: string };
    suppliers?: Party[];
    items?: { description?: string; quantity?: number }[];
  }[];
  contracts?: {
    dateSigned?: string;
    status?: string;
    value?: { amount?: number; currency?: string };
  }[];
};

// A compiled OCDS record, reduced to what a reader needs. Supplier and party
// identifiers are dropped: a natural person's RUC contains their cédula.
export async function getProcess(ocid: string) {
  const got = await getJson(
    `${SERCOP}/record?ocid=${encodeURIComponent(ocid)}`,
    "SERCOP",
    FRESH.record,
  );
  const d = got.body as { releases?: Release[] };
  const r = d?.releases?.at(-1);
  if (!r) throw new UpstreamError("Not found", 404);
  const buyerRuc = (r.buyer?.id?.match(/(\d{13})/) || [])[1] ?? null;
  return {
    ocid: r.ocid,
    date: r.date ?? null,
    stages: r.tag ?? [],
    buyer: {
      name: r.buyer?.name ?? null,
      // Buyer RUCs are public entities, not people; they link to compras_get_entity.
      ruc: buyerRuc,
    },
    tender: r.tender
      ? {
          title: r.tender.title ?? null,
          description: r.tender.description ?? null,
          status: r.tender.status ?? null,
          method: r.tender.procurementMethod ?? null,
          type: r.tender.procurementMethodDetails ?? null,
          amount: num(r.tender.value?.amount),
          period: r.tender.tenderPeriod ?? null,
        }
      : null,
    awards: (r.awards ?? []).map((a) => ({
      date: a.date ?? null,
      status: a.status ?? null,
      amount: num(a.value?.amount),
      // Company RUCs let agents chain into sri_get_taxpayer; people's are dropped.
      suppliers: (a.suppliers ?? [])
        .filter((s) => s.name)
        .map((s) => {
          const ruc = (s.id?.match(/(\d{13})/) || [])[1];
          return { name: s.name!, ruc: isOrgRuc(ruc) ? ruc : null };
        }),
      description: a.description ?? null,
      items: (a.items ?? []).slice(0, 25).map((i) => ({
        description: i.description ?? null,
        quantity: i.quantity ?? null,
      })),
    })),
    contracts: (r.contracts ?? []).map((c) => ({
      dateSigned: c.dateSigned ?? null,
      status: c.status ?? null,
      amount: num(c.value?.amount),
    })),
    url: processUrl(r.ocid),
    fetchedAt: got.fetchedAt,
    stale: got.stale,
  };
}

// ---------- CKAN (datosabiertos.gob.ec) ----------

export const CKAN_SOURCE = {
  source: "Portal de Datos Abiertos del Ecuador (CKAN API)",
  sourceUrl: "https://www.datosabiertos.gob.ec",
  license: "Varies by dataset; see each dataset's license field",
};

type CkanResource = {
  id: string;
  name?: string;
  format?: string;
  url?: string;
  last_modified?: string | null;
  created?: string;
};
type CkanPackage = {
  id: string;
  name: string;
  title: string;
  notes?: string;
  metadata_modified: string;
  metadata_created: string;
  license_title?: string;
  license_url?: string;
  organization?: { name: string; title: string } | null;
  tags?: { name: string }[];
  resources?: CkanResource[];
};

async function ckan<T>(
  action: string,
  qs: URLSearchParams,
): Promise<{ result: T } & Retrieved> {
  const got = await getJson(
    `${CKAN}/${action}?${qs}`,
    "datosabiertos.gob.ec",
    FRESH.catalog,
  );
  const d = got.body as { success?: boolean; result?: T };
  if (!d?.success || d.result === undefined)
    throw new UpstreamError("Not found", 404);
  return { result: d.result, fetchedAt: got.fetchedAt, stale: got.stale };
}

const datasetUrl = (name: string) =>
  `https://www.datosabiertos.gob.ec/dataset/${encodeURIComponent(name)}`;

const summary = (p: CkanPackage) => ({
  id: p.name,
  title: p.title?.trim(),
  publisher: p.organization?.title?.trim() ?? null,
  publisherId: p.organization?.name ?? null,
  modified: p.metadata_modified?.slice(0, 10) ?? null,
  formats: [
    ...new Set(
      (p.resources ?? [])
        .map((r) => (r.format ?? "").toLowerCase().replace(/^\./, ""))
        .filter(Boolean),
    ),
  ],
  url: datasetUrl(p.name),
});

export async function searchDatasets(p: {
  query: string;
  publisher?: string;
  limit: number;
  offset: number;
}) {
  const qs = new URLSearchParams({
    q: p.query || "*:*",
    rows: String(p.limit),
    start: String(p.offset),
    // Relevance first when searching; newest first when browsing.
    sort: p.query ? "score desc, metadata_modified desc" : "metadata_modified desc",
  });
  // Solr filter values are quoted, so a publisher id cannot inject query syntax.
  if (p.publisher)
    qs.set("fq", `organization:"${p.publisher.replace(/["\\]/g, "")}"`);
  const { result: r, fetchedAt, stale } = await ckan<{
    count: number;
    results: CkanPackage[];
  }>("package_search", qs);
  return {
    total: r.count,
    offset: p.offset,
    limit: p.limit,
    nextOffset: p.offset + p.limit < r.count ? p.offset + p.limit : null,
    results: r.results.map(summary),
    fetchedAt,
    stale,
  };
}

export async function getDataset(id: string) {
  const {
    result: p,
    fetchedAt,
    stale,
  } = await ckan<CkanPackage>("package_show", new URLSearchParams({ id }));
  return {
    ...summary(p),
    description: p.notes?.slice(0, 4000) ?? null,
    created: p.metadata_created?.slice(0, 10) ?? null,
    license: p.license_title ?? null,
    licenseUrl: p.license_url ?? null,
    tags: (p.tags ?? []).map((t) => t.name),
    files: (p.resources ?? []).map((r) => ({
      name: r.name ?? null,
      format: (r.format ?? "").replace(/^\./, "") || null,
      url: r.url ?? null,
      modified: (r.last_modified ?? r.created ?? "").slice(0, 10) || null,
    })),
    fetchedAt,
    stale,
  };
}

export async function listPublishers() {
  const { result: r } = await ckan<
    { name: string; title: string; package_count: number }[]
  >(
    "organization_list",
    new URLSearchParams({ all_fields: "true", limit: "1000" }),
  );
  return r
    .map((o) => ({ id: o.name, name: o.title.trim(), datasets: o.package_count }))
    .sort((a, b) => b.datasets - a.datasets);
}

// ---------- SRI (RUC registry) ----------

export const SRI_SOURCE = {
  source: "SRI, Consulta de RUC (public lookup, not a published API)",
  sourceUrl:
    "https://srienlinea.sri.gob.ec/sri-en-linea/SriRucWeb/ConsultaRuc/Consultas/consultaRuc",
  license: "Public registry information; no reuse license published",
};

type SriTaxpayer = {
  numeroRuc: string;
  razonSocial: string;
  estadoContribuyenteRuc: string | null;
  actividadEconomicaPrincipal: string | null;
  tipoContribuyente: string | null;
  regimen: string | null;
  categoria: string | null;
  obligadoLlevarContabilidad: string | null;
  agenteRetencion: string | null;
  contribuyenteEspecial: string | null;
  informacionFechasContribuyente?: {
    fechaInicioActividades?: string;
    fechaCese?: string;
    fechaReinicioActividades?: string;
    fechaActualizacion?: string;
  };
  motivoCancelacionSuspension: string | null;
  contribuyenteFantasma: string | null;
  transaccionesInexistente: string | null;
  // representantesLegales is deliberately never read.
};
type SriBranch = {
  nombreFantasiaComercial: string | null;
  direccionCompleta: string | null;
  estado: string | null;
  matriz: string | null;
};

const yes = (v: string | null | undefined) =>
  v === "SI" ? true : v === "NO" ? false : null;
// "1957-11-30 00:00:00.0" -> "1957-11-30"; "" -> null
const day = (v: string | null | undefined) => v?.slice(0, 10) || null;
// "PICHINCHA / QUITO / IÑAQUITO / street" -> "PICHINCHA / QUITO / IÑAQUITO"
const place = (v: string | null | undefined) =>
  v?.split(" / ").slice(0, 3).join(" / ").trim() || null;

export async function getTaxpayer(ruc: string) {
  if (!isOrgRuc(ruc))
    throw new UpstreamError(
      "Only company (third digit 9) and public-entity (third digit 6) RUCs can be looked up. Natural persons are excluded.",
      400,
    );
  const got = await getJson(
    `${SRI}/ConsultaRuc/obtenerPorNumerosRuc?&ruc=${ruc}`,
    "SRI",
    FRESH.taxpayer,
  );
  const t = (got.body as { contribuyentes?: SriTaxpayer[] })
    ?.contribuyentes?.[0];
  if (!t) throw new UpstreamError("Not found", 404);
  // Branches are context, not essential: a failure there does not fail the lookup.
  let branches: SriBranch[] | null = null;
  try {
    const b = await getJson(
      `${SRI}/Establecimiento/consultarPorNumeroRuc?numeroRuc=${ruc}`,
      "SRI",
      FRESH.taxpayer,
    );
    if (Array.isArray(b.body)) branches = b.body as SriBranch[];
  } catch {}
  const dates = t.informacionFechasContribuyente ?? {};
  const head = branches?.find((b) => b.matriz === "SI");
  const byProvince: Record<string, number> = {};
  for (const b of branches ?? [])
    if (b.estado === "ABIERTO") {
      const p = b.direccionCompleta?.split(" / ")[0]?.trim() || "?";
      byProvince[p] = (byProvince[p] ?? 0) + 1;
    }
  return {
    ruc: t.numeroRuc,
    name: t.razonSocial,
    status: t.estadoContribuyenteRuc,
    statusReason: t.motivoCancelacionSuspension,
    type: t.tipoContribuyente,
    regime: t.regimen,
    category: t.categoria,
    activity: t.actividadEconomicaPrincipal,
    keepsAccounts: yes(t.obligadoLlevarContabilidad),
    withholdingAgent: yes(t.agenteRetencion),
    specialTaxpayer: yes(t.contribuyenteEspecial),
    // SRI's own designations; a "SI" is SRI's finding, not ours.
    ghostTaxpayer: yes(t.contribuyenteFantasma),
    nonexistentTransactions: yes(t.transaccionesInexistente),
    dates: {
      started: day(dates.fechaInicioActividades),
      ceased: day(dates.fechaCese),
      restarted: day(dates.fechaReinicioActividades),
      updated: day(dates.fechaActualizacion),
    },
    branches: branches && {
      total: branches.length,
      open: branches.filter((b) => b.estado === "ABIERTO").length,
      headOffice: head
        ? { name: head.nombreFantasiaComercial, location: place(head.direccionCompleta) }
        : null,
      openByProvince: byProvince,
    },
    url: SRI_SOURCE.sourceUrl,
    fetchedAt: got.fetchedAt,
    stale: got.stale,
  };
}
