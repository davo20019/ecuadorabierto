// Builds the presupuesto module: execution of the Presupuesto General del Estado (PGE)
// per UDAF (financial administration unit), cumulative for the year to a cut-off month.
//
//   node scripts/build-presupuesto.mjs                    # latest closed month
//   node scripts/build-presupuesto.mjs --year 2025        # latest month for 2025
//   node scripts/build-presupuesto.mjs --year 2025 --month 3
//   node scripts/build-presupuesto.mjs --source cognos    # or ckan: force one source
//
// Two sources, both fed by the ministry's eSIGEF system:
//
// - ckan: the monthly "Ejecución de Gasto del PGE" files on datosabiertos.gob.ec, found
//   through the portal's CKAN API. Full detail (units, items, budget types, committed),
//   but the ministry stopped uploading them after May 2025.
// - cognos: the public report server behind the ministry's Ejecución Presupuestaria
//   page (see cognos.mjs), current to the last closed month. One report per UDAF gives
//   totals by spending group for every month; it has no units, items or committed.
//
// By default the cut-off is the latest month Cognos has data for, never the month in
// progress. The ckan files are used when they cover that year and month, else Cognos.
//
// Output (public/data/presupuesto/):
//   meta.json      cut-off, totals, source, license
//   entities.json  one row per UDAF
//   groups.json    national totals by spending group (grupo de gasto)
//   e/<code>.json  detail per UDAF: groups, monthly curve, and with ckan also budget
//                  types, units and items
//
// The build fails, and leaves the previous snapshot in place, if a source cannot be
// reached or returns data that does not add up.

import { mkdir, writeFile, readFile, rm, stat, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { runReport, promptOptions, REPORT_PAGE } from "./cognos.mjs";

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
);
const CACHE = path.join(ROOT, ".cache", "presupuesto");
const OUT = path.join(ROOT, "public", "data", "presupuesto");
const CKAN = "https://www.datosabiertos.gob.ec/api/3/action";
const PREFIX = "mef-ejecucion-de-gasto-del-presupuesto-general-del-estado-pge-";
const MONTHS = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];
const COLUMNS = [
  "EJERCICIO",
  "MES",
  "SECTOR",
  "NOMBRE_SECTOR",
  "CODIGO_UDAF",
  "NOMBRE_UDAF",
  "CODIGO_EOD",
  "NOMBRE_EOD",
  "GRUPO_GASTO",
  "NOMBRE_GRUPO",
  "TIPO_PRESUPUESTO",
  "ITEM",
  "NOMBRE_ITEM",
  "INICIAL",
  "CODIFICADO",
  "COMPROMETIDO",
  "DEVENGADO",
  "PAGADO",
];
const AMOUNTS = ["inicial", "codificado", "comprometido", "devengado", "pagado"];

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]]);
    return acc;
  }, []),
);

async function retry(label, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      console.warn(`  ${label} attempt ${attempt} failed: ${e.message}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 10_000));
    }
  }
  throw lastErr;
}

async function ckan(action, params) {
  const url = `${CKAN}/${action}?${new URLSearchParams(params)}`;
  return retry(action, async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    if (!d.success) throw new Error(d.error?.message || "CKAN error");
    return d.result;
  });
}

// Every published monthly spending file, as { year, month, pkg }.
async function catalog() {
  const found = [];
  for (let start = 0; ; start += 100) {
    const r = await ckan("package_search", {
      q: `name:${PREFIX}*`,
      rows: "100",
      start: String(start),
    });
    for (const pkg of r.results) {
      const m = pkg.name.match(new RegExp(`^${PREFIX}(\\d{4})-([a-z]+)$`));
      const month = m ? MONTHS.indexOf(m[2]) + 1 : 0;
      if (month) found.push({ year: Number(m[1]), month, pkg });
    }
    if (start + 100 >= r.count) break;
  }
  return found;
}

async function download(entry) {
  const { year, month, pkg } = entry;
  const res = pkg.resources.find(
    (r) => /csv/i.test(r.format || "") && /conjunto/i.test(r.name || ""),
  );
  if (!res) throw new Error(`${pkg.name}: no data CSV in the dataset`);
  const file = path.join(CACHE, `${year}-${String(month).padStart(2, "0")}.csv`);
  const fresh =
    existsSync(file) && Date.now() - (await stat(file)).mtimeMs < 12 * 3600e3;
  if (!fresh)
    await retry(`${year}-${month}`, async () => {
      const r = await fetch(res.url, { signal: AbortSignal.timeout(180_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await writeFile(file, Buffer.from(await r.arrayBuffer()));
    });
  const bytes = await readFile(file);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("latin1").decode(bytes);
  }
  return parse(text, `${year}-${month}`);
}

// Semicolon-separated, optional double quotes.
function splitLine(line) {
  if (!line.includes('"')) return line.split(";");
  const out = [];
  let f = "",
    q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') (f += '"'), i++;
      else if (c === '"') q = false;
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ";") out.push(f), (f = "");
    else f += c;
  }
  out.push(f);
  return out;
}

function parse(text, label) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const header = splitLine(lines[0]).map((h) => h.trim().toUpperCase());
  const missing = COLUMNS.filter((c) => !header.includes(c));
  if (missing.length)
    throw new Error(`${label}: missing columns ${missing.join(", ")}`);
  const at = Object.fromEntries(COLUMNS.map((c) => [c, header.indexOf(c)]));
  const rows = [];
  let bad = 0;
  for (const line of lines.slice(1)) {
    const f = splitLine(line);
    if (f.length !== header.length) {
      bad++;
      continue;
    }
    const row = Object.fromEntries(
      COLUMNS.map((c) => [c, (f[at[c]] ?? "").trim()]),
    );
    for (const c of ["INICIAL", "CODIFICADO", "COMPROMETIDO", "DEVENGADO", "PAGADO"])
      row[c] = Number(row[c].replace(",", ".")) || 0;
    rows.push(row);
  }
  if (bad > rows.length * 0.01)
    throw new Error(`${label}: ${bad} malformed rows out of ${lines.length - 1}`);
  if (!rows.length) throw new Error(`${label}: no rows`);
  return rows;
}

const round = (x) => Math.round(x * 100) / 100;
const zero = () => Object.fromEntries(AMOUNTS.map((k) => [k, 0]));
const add = (acc, r) => {
  for (const k of AMOUNTS) acc[k] += r[k.toUpperCase()];
  return acc;
};
const fin = (acc) => Object.fromEntries(AMOUNTS.map((k) => [k, round(acc[k])]));
const rate = (t) => (t.codificado > 0 ? round(t.devengado / t.codificado) : null);

function groupBy(rows, key, name) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key];
    const g = m.get(k) || { code: k, name: r[name], ...zero() };
    add(g, r);
    m.set(k, g);
  }
  return [...m.values()]
    .map((g) => ({ code: g.code, name: g.name, ...fin(g) }))
    .sort((a, b) => b.codificado - a.codificado);
}

// ---------- ckan: monthly files on datosabiertos.gob.ec ----------

async function fromCkan(ofYear, year) {
  const latest = ofYear.at(-1);
  console.log(
    `ckan: PGE spending ${year}, months ${ofYear.map((e) => e.month).join(", ")} (cut-off ${latest.month})`,
  );

  // Year-to-date curve: one total per UDAF per published month.
  const curve = new Map(); // code -> [{ month, codificado, devengado, pagado }]
  const national = [];
  let rows;
  for (const e of ofYear) {
    process.stdout.write(`  ${year}-${String(e.month).padStart(2, "0")} ... `);
    const r = await download(e);
    const wrongPeriod = r.filter(
      (x) => Number(x.EJERCICIO) !== year || Number(x.MES) !== e.month,
    ).length;
    if (wrongPeriod)
      throw new Error(`${year}-${e.month}: ${wrongPeriod} rows from another period`);
    const byUdaf = new Map();
    const tot = zero();
    for (const x of r) {
      const t = byUdaf.get(x.CODIGO_UDAF) || zero();
      add(t, x);
      add(tot, x);
      byUdaf.set(x.CODIGO_UDAF, t);
    }
    for (const [code, t] of byUdaf) {
      if (!curve.has(code)) curve.set(code, []);
      const f = fin(t);
      curve.get(code).push({
        month: e.month,
        codificado: f.codificado,
        devengado: f.devengado,
        pagado: f.pagado,
      });
    }
    const f = fin(tot);
    national.push({
      month: e.month,
      codificado: f.codificado,
      devengado: f.devengado,
      pagado: f.pagado,
    });
    console.log(`${r.length} rows`);
    if (e === latest) rows = r;
  }

  const byUdaf = new Map();
  for (const r of rows) {
    if (!byUdaf.has(r.CODIGO_UDAF)) byUdaf.set(r.CODIGO_UDAF, []);
    byUdaf.get(r.CODIGO_UDAF).push(r);
  }
  const details = [];
  for (const [code, list] of byUdaf) {
    const totals = fin(list.reduce(add, zero()));
    details.push({
      code,
      name: list[0].NOMBRE_UDAF,
      sector: list[0].NOMBRE_SECTOR,
      ...totals,
      execution: rate(totals),
      byGroup: groupBy(list, "GRUPO_GASTO", "NOMBRE_GRUPO"),
      byType: groupBy(list, "TIPO_PRESUPUESTO", "TIPO_PRESUPUESTO").map(
        ({ code, ...g }) => g,
      ),
      units: groupBy(list, "CODIGO_EOD", "NOMBRE_EOD").slice(0, 40),
      unitCount: new Set(list.map((r) => r.CODIGO_EOD)).size,
      topItems: groupBy(list, "ITEM", "NOMBRE_ITEM").slice(0, 20),
      monthly: curve.get(code) ?? [],
    });
  }

  const totals = fin(rows.reduce(add, zero()));
  return {
    details,
    groups: groupBy(rows, "GRUPO_GASTO", "NOMBRE_GRUPO"),
    meta: {
      year,
      month: latest.month,
      months: ofYear.map((e) => e.month),
      ...totals,
      execution: rate(totals),
      national,
      detail: "full",
      source: "Ministerio de Economía y Finanzas, Ejecución de Gasto del PGE (eSIGEF)",
      sourceUrl: `https://www.datosabiertos.gob.ec/dataset/${latest.pkg.name}`,
      dataset: latest.pkg.name,
      datasetModified: latest.pkg.metadata_modified,
      license: latest.pkg.license_title || "Creative Commons Attribution",
      licenseUrl:
        latest.pkg.license_url || "http://www.opendefinition.org/licenses/cc-by",
    },
  };
}

// ---------- cognos: the ministry's report server ----------

const REPORT = "Ejecución - Consolidada por Grupo_P";
const MONTH_LABELS = MONTHS.map((m) => m[0].toUpperCase() + m.slice(1));
const CONCURRENCY = 3;

// The sector filter on the site is the PGE's two "ámbitos". The ckan files name them;
// Cognos does not, so they are told apart by name (checked against the 2025 files).
const SECTOR_ADMIN = "ADMINISTRACION DEL ESTADO";
const SECTOR_HIGHER_ED = "ENTIDADES DE EDUCACION SUPERIOR";
const higherEd = (name) =>
  /^(UNIVERSIDAD|ESCUELA (SUPERIOR )?POLITECNICA|INSTITUTO DE ALTOS ESTUDIOS NACIONALES|INSTITUTO SUPERIOR TECNOLOGICO DE ARTES)\b/.test(
    name,
  );

// "Grupo  Inicial  Codificado Enero  Devengado Enero  Percibido Enero ... Diciembre",
// one row per spending group plus "Total". Every month is cumulative year to date;
// months after the last one with data repeat it.
function parseGroups(text, label) {
  // An entity with nothing in the period comes back as a blank file. Anything it
  // hides is caught when the entities are checked against the national report.
  if (!text.trim()) return { groups: [], total: null };
  const lines = text
    .split(/\r\n?|\n/)
    .filter((l) => l.trim())
    .map((l) => l.split("\t").map((c) => c.trim()));
  const header = lines[0] ?? [];
  const at = (k) => header.indexOf(k);
  const cols = MONTH_LABELS.map((m) => ({
    codificado: at(`Codificado ${m}`),
    devengado: at(`Devengado ${m}`),
    pagado: at(`Percibido ${m}`),
  }));
  if (header[0] !== "Grupo" || at("Inicial") < 0 || cols.some((c) => Object.values(c).includes(-1)))
    throw new Error(`${label}: unexpected columns ${header.slice(0, 5).join(", ")}...`);
  const num = (s) => {
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`${label}: bad amount "${s}"`);
    return n;
  };
  const groups = [];
  let total = null;
  for (const r of lines.slice(1)) {
    const months = cols.map((c) => ({
      codificado: num(r[c.codificado]),
      devengado: num(r[c.devengado]),
      pagado: num(r[c.pagado]),
    }));
    const row = { inicial: num(r[at("Inicial")]), months };
    if (r[0] === "Total") total = row;
    else {
      const m = r[0].match(/^(\d{2})\d{4} - (.+)$/);
      if (!m) throw new Error(`${label}: unexpected group "${r[0]}"`);
      groups.push({ code: m[1], name: m[2], ...row });
    }
  }
  if (groups.length && !total) throw new Error(`${label}: no Total row`);
  return { groups, total };
}

// Totals at `month` (1-12), in the snapshot's shape. Cognos has no committed amount.
const atMonth = (row, month) => ({
  inicial: round(row.inicial),
  codificado: round(row.months[month - 1].codificado),
  comprometido: null,
  devengado: round(row.months[month - 1].devengado),
  pagado: round(row.months[month - 1].pagado),
});

const curveOf = (row, upTo) =>
  row.months.slice(0, upTo).map((m, i) => ({
    month: i + 1,
    codificado: round(m.codificado),
    devengado: round(m.devengado),
    pagado: round(m.pagado),
  }));

// Calendar year and month in Ecuador now.
function today() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Guayaquil",
    year: "numeric",
    month: "numeric",
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { year: get("year"), month: get("month") };
}

// National report for `year`, and the cut-off: the last month whose accrued total
// moved, capped at the last closed month for the current year and at --month.
async function cognosNational(year) {
  const csv = await retry(`cognos national ${year}`, () =>
    runReport(REPORT, { p_ejercicio: String(year), p_tipo: "G", p_mes: "12" }),
  );
  const national = parseGroups(csv, `national ${year}`);
  if (!national.total) return { national, cutoff: 0 };
  const dev = national.total.months.map((m) => m.devengado);
  let cutoff = 0;
  for (let m = 1; m <= 12; m++) if (dev[m - 1] !== (dev[m - 2] ?? 0)) cutoff = m;
  const now = today();
  if (year === now.year) cutoff = Math.min(cutoff, now.month - 1);
  if (year > now.year) cutoff = 0;
  if (args.month) cutoff = Math.min(cutoff, Number(args.month));
  return { national, cutoff };
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

async function fromCognos(year, { national, cutoff }) {
  const mes = String(cutoff).padStart(2, "0");
  const prompt = await retry("cognos entity list", () =>
    runReport(REPORT, { p_ejercicio: String(year), p_tipo: "G", p_mes: mes }, { format: "HTML" }),
  );
  const entities = promptOptions(prompt, "Entidad Pública").map((o) => ({
    code: o.value,
    name: o.text.replace(/^\d+\s*-\s*/, ""),
  }));
  if (entities.length < 50)
    throw new Error(`cognos: only ${entities.length} entities listed for ${year}`);
  console.log(
    `cognos: PGE spending ${year}, cut-off ${MONTH_LABELS[cutoff - 1]}, ${entities.length} entities`,
  );

  let done = 0;
  const parsed = await pool(entities, CONCURRENCY, async (e) => {
    const csv = await retry(`${e.code} ${e.name}`, () =>
      runReport(REPORT, { p_ejercicio: String(year), p_tipo: "G", p_mes: mes, p_UDAF: e.code }),
    );
    const r = parseGroups(csv, `${e.code} ${e.name}`);
    if (++done % 25 === 0 || done === entities.length)
      console.log(`  ${done}/${entities.length}`);
    return r;
  });

  const details = [];
  entities.forEach((e, i) => {
    const { groups, total } = parsed[i];
    if (!total) return; // no budget this year
    const totals = atMonth(total, cutoff);
    if (!totals.inicial && !totals.codificado && !totals.devengado) return;
    details.push({
      code: e.code,
      name: e.name,
      sector: higherEd(e.name) ? SECTOR_HIGHER_ED : SECTOR_ADMIN,
      ...totals,
      execution: rate(totals),
      byGroup: groups
        .map((g) => ({ code: g.code, name: g.name, ...atMonth(g, cutoff) }))
        .sort((a, b) => b.codificado - a.codificado),
      byType: [],
      units: [],
      unitCount: 0,
      topItems: [],
      monthly: curveOf(total, cutoff),
    });
  });

  // The entities must add up to the national report, or something was missed.
  const nat = atMonth(national.total, cutoff);
  for (const k of ["codificado", "devengado"]) {
    const sum = details.reduce((s, d) => s + d[k], 0);
    if (Math.abs(sum - nat[k]) > Math.max(1, nat[k] * 0.001))
      throw new Error(
        `cognos: entities add up to ${Math.round(sum)} ${k}, national report says ${Math.round(nat[k])}`,
      );
  }

  return {
    details,
    groups: national.groups
      .map((g) => ({ code: g.code, name: g.name, ...atMonth(g, cutoff) }))
      .sort((a, b) => b.codificado - a.codificado),
    meta: {
      year,
      month: cutoff,
      months: Array.from({ length: cutoff }, (_, i) => i + 1),
      ...nat,
      execution: rate(nat),
      national: curveOf(national.total, cutoff),
      detail: "groups",
      source:
        "Ministerio de Desarrollo Económico y Productivo, Ejecución Presupuestaria (eSIGEF)",
      sourceUrl: REPORT_PAGE,
      dataset: REPORT,
      datasetModified: null,
      license: null,
      licenseUrl: null,
    },
  };
}

// ---------- output ----------

// Write to a temp dir, then swap, so a failure never leaves a half-written snapshot.
async function write({ details, groups, meta }) {
  const TMP = OUT + ".tmp";
  await rm(TMP, { recursive: true, force: true });
  await mkdir(path.join(TMP, "e"), { recursive: true });

  const index = [];
  for (const d of details) {
    await writeFile(path.join(TMP, "e", `${d.code}.json`), JSON.stringify(d));
    index.push({
      code: d.code,
      name: d.name,
      sector: d.sector,
      codificado: d.codificado,
      devengado: d.devengado,
      pagado: d.pagado,
      execution: d.execution,
    });
  }
  index.sort((a, b) => b.codificado - a.codificado);

  const { year, month, months, ...rest } = meta;
  const full = {
    year,
    month,
    months,
    generated: new Date().toISOString(),
    entities: index.length,
    ...rest,
  };
  await writeFile(path.join(TMP, "entities.json"), JSON.stringify(index));
  await writeFile(path.join(TMP, "groups.json"), JSON.stringify(groups));
  await writeFile(path.join(TMP, "meta.json"), JSON.stringify(full, null, 2));
  await rm(OUT, { recursive: true, force: true });
  await rename(TMP, OUT);

  console.log(
    `Done: ${index.length} entities, ${year}-${String(month).padStart(2, "0")}, adjusted USD ${Math.round(full.codificado).toLocaleString("en-US")}, accrued ${Math.round((full.execution ?? 0) * 100)}%`,
  );
}

async function main() {
  await mkdir(CACHE, { recursive: true });
  const source = args.source;
  if (source && !["ckan", "cognos"].includes(source))
    throw new Error(`--source must be ckan or cognos`);

  // Target year and cut-off from Cognos, unless forced to ckan.
  let year = args.year ? Number(args.year) : today().year;
  let cognos = null;
  if (source !== "ckan") {
    try {
      cognos = await cognosNational(year);
      if (!cognos.cutoff && !args.year) {
        // Nothing closed yet this year (January): use last year.
        year -= 1;
        cognos = await cognosNational(year);
      }
      if (!cognos.cutoff) throw new Error(`no closed month with data for ${year}`);
    } catch (e) {
      if (source === "cognos") throw e;
      console.warn(`cognos unavailable (${e.message}); trying ckan`);
      cognos = null;
    }
  }

  // ckan when it covers the target (richer detail), or when Cognos is unavailable.
  let all = [];
  if (source !== "cognos") {
    try {
      all = await catalog();
    } catch (e) {
      if (!cognos) throw e;
      console.warn(`ckan unavailable (${e.message}); using cognos`);
    }
  }
  if (!cognos) {
    if (!all.length) throw new Error("No MEF spending datasets found on the portal");
    year = Number(args.year ?? Math.max(...all.map((e) => e.year)));
  }
  const limit = cognos ? cognos.cutoff : Number(args.month ?? 12);
  const ofYear = all
    .filter((e) => e.year === year && e.month <= limit)
    .sort((a, b) => a.month - b.month);
  const ckanCovers = ofYear.length && (!cognos || ofYear.at(-1).month === cognos.cutoff);

  if (ckanCovers) await write(await fromCkan(ofYear, year));
  else if (cognos) await write(await fromCognos(year, cognos));
  else throw new Error(`No MEF spending datasets for ${year}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
