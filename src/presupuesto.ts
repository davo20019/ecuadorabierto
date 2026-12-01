// Live client for the presupuesto module: execution of the Presupuesto General del
// Estado (PGE), read on each request from the public IBM Cognos 10 report server behind
// the ministry's "Ejecución Presupuestaria" page
// (https://www.economicoproductivo.gob.ec/ejecucion-presupuestaria/). No login.
//
// A report runs asynchronously: the first request starts it and returns a
// conversation, we poll with ui.action=wait until it is done, then fetch the output
// from a one-time b_action=dc link. The server pins the conversation to a session, so
// cookies are kept across the steps.
//
// One report, "Ejecución - Consolidada por Grupo", answers everything:
// - run nationally as CSV: totals by spending group for every month of the year;
// - run per UDAF (p_UDAF) as CSV: the same for one budget unit;
// - run as HTML: the viewer page, whose "Entidad Pública" prompt lists every UDAF.
//
// Nothing is stored: parsed answers sit in the edge cache for 10 minutes at most.
// When the server fails, the call fails as UpstreamError.

import { UpstreamError } from "./live";

const GATEWAY = "https://bi.finanzas.gob.ec/ibmcognos/cgi-bin/cognos.cgi";
const FOLDER =
  "/content/folder[@name='Ejecución Presupuestaria SCD']/folder[@name='Reportes']" +
  "/folder[@name='Reportes']/folder[@name='Reporte Portal']";
const REPORT = "Ejecución - Consolidada por Grupo_P";
const FRESH = 600;
// Workers cap subrequests per request: poll sparingly and give up early.
const POLL_MS = 1750;
const TIMEOUT_MS = 25_000;

const DOWN =
  "El servidor de ejecución presupuestaria del Ministerio (bi.finanzas.gob.ec) no responde ahora. Intenta de nuevo en unos minutos.";

export const PRESUPUESTO_SOURCE = {
  source:
    "Ministerio de Desarrollo Económico y Productivo, Ejecución Presupuestaria (eSIGEF)",
  sourceUrl: "https://www.economicoproductivo.gob.ec/ejecucion-presupuestaria/",
  report: REPORT,
  license: null,
  licenseUrl: null,
};

// ---------- Cognos client ----------

function session() {
  const jar = new Map<string, string>();
  return async (url: string, body?: URLSearchParams, signal?: AbortSignal) => {
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      body,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
      signal,
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
    }
    if (!res.ok) throw new UpstreamError(DOWN, 502);
    return res;
  };
}

type ViewerState = {
  status: string;
  conversation: string;
  tracking: string;
  parameters: string;
  action_state: string;
};
const viewerState = (html: string): ViewerState | null => {
  const m = html.match(/initStandaloneViewerState\((\{.*?\})\);/s);
  try {
    return m ? JSON.parse(m[1]) : null;
  } catch {
    return null;
  }
};

const fault = (html: string) =>
  /\b(?:RSV|CV|DPR|QE|RQP)-[A-Z]*-?\d+/.test(html);

// Cognos CSV is UTF-16LE with a BOM, tab-separated, CR or CRLF line ends.
function decodeCsv(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) {
    const u16 = new Uint16Array(buf, 2, (b.length - 2) >> 1);
    let s = "";
    for (let i = 0; i < u16.length; i += 8192)
      s += String.fromCharCode(...u16.subarray(i, i + 8192));
    return s;
  }
  return new TextDecoder().decode(b).replace(/^﻿/, "");
}

// Runs the report with prompt values `params` (parameter names as the report defines
// them, e.g. { p_ejercicio: "2026" }). CSV returns the decoded text; HTML returns the
// viewer page, which is how prompt options (the list of entities) are read.
async function runReport(
  params: Record<string, string>,
  format: "CSV" | "HTML",
): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const request = session();
  const started = Date.now();
  try {
    let html = await (
      await request(
        GATEWAY,
        new URLSearchParams({
          b_action: "cognosViewer",
          "ui.action": "run",
          "ui.object": `${FOLDER}/report[@name='${REPORT}']`,
          "run.outputFormat": format,
          "run.prompt": "false",
          ...Object.fromEntries(
            Object.entries(params).map(([k, v]) => [`p_${k}`, v]),
          ),
        }),
        ctrl.signal,
      )
    ).text();
    let state = viewerState(html);
    while (state && /^(working|stillWorking)$/.test(state.status)) {
      if (Date.now() - started + POLL_MS > TIMEOUT_MS)
        throw new UpstreamError(DOWN, 504);
      await new Promise((r) => setTimeout(r, POLL_MS));
      html = await (
        await request(
          GATEWAY,
          new URLSearchParams({
            b_action: "cognosViewer",
            "ui.action": "wait",
            "ui.primaryAction": "run",
            "cv.id": "_NS_",
            "ui.conversation": state.conversation,
            m_tracking: state.tracking,
            executionParameters: state.parameters,
            "cv.actionState": state.action_state,
          }),
          ctrl.signal,
        )
      ).text();
      state = viewerState(html);
    }
    if (fault(html))
      throw new UpstreamError(
        "El servidor de ejecución presupuestaria del Ministerio devolvió un error al generar el reporte. Intenta de nuevo en unos minutos.",
      );
    if (format === "HTML") return html;
    const link = html.match(/var sURL = '([^']*b_action=dc[^']*)'/);
    if (!link)
      throw new UpstreamError(
        "El servidor de ejecución presupuestaria del Ministerio devolvió una respuesta inesperada.",
      );
    const res = await request(
      new URL(link[1], GATEWAY).href,
      undefined,
      ctrl.signal,
    );
    return decodeCsv(await res.arrayBuffer());
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError(DOWN, 504);
  } finally {
    clearTimeout(timer);
  }
}

const NAMED: Record<string, string> = {
  quot: '"',
  lt: "<",
  gt: ">",
  amp: "&",
  nbsp: " ",
  apos: "'",
};
const ACCENTS: Record<string, string> = {
  acute: "́",
  grave: "̀",
  tilde: "̃",
  uml: "̈",
  circ: "̂",
};
const decodeHtml = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&([a-z]+);/gi, (m, name: string) => {
      if (name in NAMED) return NAMED[name];
      // Accented letters: &aacute; &ntilde; ...
      const k = Object.keys(ACCENTS).find(
        (a) => name.endsWith(a) && name.length === a.length + 1,
      );
      return k ? (name[0] + ACCENTS[k]).normalize("NFC") : m;
    });

// Options of the prompt list whose first entry is `label` (e.g. "Entidad Pública").
// The label and separator entries have no value and are skipped.
function promptOptions(html: string, label: string) {
  for (const select of html.matchAll(/<select[^>]*>(.*?)<\/select>/gs)) {
    const options = [
      ...select[1].matchAll(/<option([^>]*)>([^<]*)/g),
    ].map(([, attrs, text]) => ({
      value: decodeHtml(attrs.match(/value="([^"]*)"/)?.[1] ?? ""),
      text: decodeHtml(text).trim(),
    }));
    if (options[0]?.text === label) return options.filter((o) => o.value);
  }
  return [];
}

// ---------- edge cache ----------

// Parsed answers in the edge cache for FRESH seconds, keyed by a synthetic URL.
// Concurrent requests in one isolate share a run (the page asks for meta and groups
// at once, and both come from the national report).
const pending = new Map<string, Promise<unknown>>();

async function cached<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T & { fetchedAt: string }> {
  const cache = caches.default;
  const req = new Request(
    `https://ecuadorabierto.com/__presupuesto/${encodeURIComponent(key)}`,
  );
  const hit = await cache.match(req).catch(() => undefined);
  const at = hit?.headers.get("x-fetched-at");
  if (hit && at && (Date.now() - Date.parse(at)) / 1000 < FRESH)
    return { ...((await hit.json()) as T), fetchedAt: at };
  let p = pending.get(key) as Promise<T & { fetchedAt: string }> | undefined;
  if (!p) {
    p = (async () => {
      const body = await fn();
      const fetchedAt = new Date().toISOString();
      await cache
        .put(
          req,
          new Response(JSON.stringify(body), {
            headers: {
              "content-type": "application/json",
              "cache-control": `public, max-age=${FRESH}`,
              "x-fetched-at": fetchedAt,
            },
          }),
        )
        .catch(() => {});
      return { ...body, fetchedAt };
    })().finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}

// ---------- parsing ----------

const MONTHS = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];

type MonthRow = { codificado: number; devengado: number; pagado: number };
type GroupRow = { inicial: number; months: MonthRow[] };
type Parsed = {
  groups: ({ code: string; name: string } & GroupRow)[];
  total: GroupRow | null;
};

const unexpected = () =>
  new UpstreamError(
    "El servidor de ejecución presupuestaria del Ministerio devolvió datos con un formato inesperado.",
  );

// "Grupo  Inicial  Codificado Enero  Devengado Enero  Percibido Enero ... Diciembre",
// one row per spending group plus "Total". Every month is cumulative year to date;
// months after the last one with data repeat it. A unit with nothing in the year
// comes back as a blank file.
function parseGroups(text: string): Parsed {
  if (!text.trim()) return { groups: [], total: null };
  const lines = text
    .split(/\r\n?|\n/)
    .filter((l) => l.trim())
    .map((l) => l.split("\t").map((c) => c.trim()));
  const header = lines[0] ?? [];
  const at = (k: string) => header.indexOf(k);
  const cols = MONTHS.map((m) => ({
    codificado: at(`Codificado ${m}`),
    devengado: at(`Devengado ${m}`),
    pagado: at(`Percibido ${m}`),
  }));
  if (
    header[0] !== "Grupo" ||
    at("Inicial") < 0 ||
    cols.some((c) => Object.values(c).includes(-1))
  )
    throw unexpected();
  const num = (s: string | undefined) => {
    const n = Number(s);
    if (s === undefined || s === "" || !Number.isFinite(n)) throw unexpected();
    return n;
  };
  const out: Parsed = { groups: [], total: null };
  for (const r of lines.slice(1)) {
    const row: GroupRow = {
      inicial: num(r[at("Inicial")]),
      months: cols.map((c) => ({
        codificado: num(r[c.codificado]),
        devengado: num(r[c.devengado]),
        pagado: num(r[c.pagado]),
      })),
    };
    if (r[0] === "Total") out.total = row;
    else {
      const m = r[0].match(/^(\d{2})\d{4} - (.+)$/);
      if (!m) throw unexpected();
      out.groups.push({ code: m[1], name: m[2], ...row });
    }
  }
  if (out.groups.length && !out.total) throw unexpected();
  return out;
}

const round = (x: number) => Math.round(x * 100) / 100;
const rate = (t: { codificado: number; devengado: number }) =>
  t.codificado > 0 ? round(t.devengado / t.codificado) : null;

const atMonth = (row: GroupRow, month: number) => {
  const m = row.months[month - 1];
  const t = {
    inicial: round(row.inicial),
    codificado: round(m.codificado),
    devengado: round(m.devengado),
    pagado: round(m.pagado),
  };
  return { ...t, execution: rate(t) };
};

const curve = (row: GroupRow, upTo: number) =>
  row.months.slice(0, upTo).map((m, i) => ({
    month: i + 1,
    codificado: round(m.codificado),
    devengado: round(m.devengado),
    pagado: round(m.pagado),
  }));

const byGroup = (p: Parsed, month: number) =>
  p.groups
    .map((g) => ({ code: g.code, name: g.name, ...atMonth(g, month) }))
    .sort((a, b) => b.codificado - a.codificado);

// Calendar year and month in Ecuador now.
function today() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Guayaquil",
    year: "numeric",
    month: "numeric",
  }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get("year"), month: get("month") };
}

// The PGE's two "ámbitos". Cognos does not name them, so they are told apart by name.
const SECTOR_ADMIN = "ADMINISTRACION DEL ESTADO";
const SECTOR_HIGHER_ED = "ENTIDADES DE EDUCACION SUPERIOR";
const sectorOf = (name: string) =>
  /^(UNIVERSIDAD|ESCUELA (SUPERIOR )?POLITECNICA|INSTITUTO DE ALTOS ESTUDIOS NACIONALES|INSTITUTO SUPERIOR TECNOLOGICO DE ARTES)\b/.test(
    name,
  )
    ? SECTOR_HIGHER_ED
    : SECTOR_ADMIN;
export const SECTORS = [SECTOR_ADMIN, SECTOR_HIGHER_ED];

// ---------- reports ----------

const params = (year: number, extra: Record<string, string> = {}) => ({
  p_ejercicio: String(year),
  p_tipo: "G",
  p_mes: "12",
  ...extra,
});

// National report for `year` and its cut-off: the last month whose accrued total
// moved, never the month in progress.
async function national(year: number) {
  return cached(`national/${year}`, async () => {
    const p = parseGroups(await runReport(params(year), "CSV"));
    let month = 0;
    if (p.total) {
      const dev = p.total.months.map((m) => m.devengado);
      for (let m = 1; m <= 12; m++)
        if (dev[m - 1] !== (dev[m - 2] ?? 0)) month = m;
    }
    const now = today();
    if (year === now.year) month = Math.min(month, now.month - 1);
    if (year > now.year) month = 0;
    return { year, month, parsed: p };
  });
}

// The latest year with a closed month: this year, or last year in January.
async function current() {
  const now = today();
  const n = await national(now.year);
  return n.month ? n : national(now.year - 1);
}

// Totals, the year-to-date curve and the cut-off.
export async function getBudgetMeta() {
  const n = await current();
  if (!n.parsed.total) throw unexpected();
  return {
    year: n.year,
    month: n.month,
    months: Array.from({ length: n.month }, (_, i) => i + 1),
    ...atMonth(n.parsed.total, n.month),
    national: curve(n.parsed.total, n.month),
    ...PRESUPUESTO_SOURCE,
    fetchedAt: n.fetchedAt,
  };
}

// National totals by spending group at the cut-off.
export async function getBudgetGroups() {
  const n = await current();
  return {
    year: n.year,
    month: n.month,
    groups: byGroup(n.parsed, n.month),
    fetchedAt: n.fetchedAt,
  };
}

// Every UDAF the report offers for `year`, from its "Entidad Pública" prompt.
async function entityList(year: number) {
  return cached(`entities/${year}`, async () => {
    // UDAF 0 does not exist: the report body is empty and renders fast, while the
    // prompt still lists every unit (it cascades on the year and type only).
    const html = await runReport(params(year, { p_UDAF: "0" }), "HTML");
    const entities = promptOptions(html, "Entidad Pública")
      .filter((o) => /^\d{1,6}$/.test(o.value))
      .map((o) => {
        const name = o.text.replace(/^\d+\s*-\s*/, "");
        return { code: o.value, name, sector: sectorOf(name) };
      });
    if (!entities.length) throw unexpected();
    return { entities };
  });
}

const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

// Search UDAFs by name (accent-insensitive, every word must match) and sector.
// Totals are not part of the list: they come from one report per unit.
export async function searchBudgetEntities(p: {
  query?: string;
  sector?: string;
  limit: number;
  offset?: number;
}) {
  // Runs the national report (for the year) and the list in parallel.
  const year = today().year;
  const [n0, list0] = await Promise.all([national(year), entityList(year)]);
  const n = n0.month ? n0 : await national(year - 1);
  const list = n.year === year ? list0 : await entityList(n.year);
  const terms = fold(p.query ?? "")
    .split(/\s+/)
    .filter(Boolean);
  const rows = list.entities
    .filter(
      (e) =>
        (!p.sector || fold(e.sector) === fold(p.sector)) &&
        terms.every((t) => fold(e.name).includes(t)),
    )
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
  const offset = p.offset ?? 0;
  return {
    year: n.year,
    total: rows.length,
    offset,
    limit: p.limit,
    nextOffset: offset + p.limit < rows.length ? offset + p.limit : null,
    results: rows.slice(offset, offset + p.limit),
    fetchedAt: list.fetchedAt,
  };
}

// One UDAF at the cut-off: totals, spending by group and the year-to-date curve.
const udaf = (year: number, code: string) =>
  cached(`udaf/${year}/${code}`, async () => ({
    parsed: parseGroups(await runReport(params(year, { p_UDAF: code }), "CSV")),
  }));

export async function getBudgetEntity(code: string) {
  // The three reports run in parallel; a second round only in January.
  const year = today().year;
  const first = await Promise.all([
    national(year),
    entityList(year),
    udaf(year, code),
  ]);
  const n = first[0].month ? first[0] : await national(year - 1);
  const [list, unit] =
    n.year === year
      ? [first[1], first[2]]
      : await Promise.all([entityList(n.year), udaf(n.year, code)]);
  const e = list.entities.find((x) => x.code === code);
  if (!e) throw new UpstreamError("Not found", 404);
  const total = unit.parsed.total;
  return {
    code: e.code,
    name: e.name,
    sector: e.sector,
    year: n.year,
    month: n.month,
    ...(total
      ? atMonth(total, n.month)
      : { inicial: 0, codificado: 0, devengado: 0, pagado: 0, execution: null }),
    byGroup: byGroup(unit.parsed, n.month),
    monthly: total ? curve(total, n.month) : [],
    fetchedAt: unit.fetchedAt,
  };
}
