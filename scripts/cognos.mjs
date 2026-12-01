// Client for the public IBM Cognos 10 server behind the ministry's "Ejecución
// Presupuestaria" page (https://www.economicoproductivo.gob.ec/ejecucion-presupuestaria/).
// No login. A report runs asynchronously: the first request starts it and returns a
// conversation, we poll with ui.action=wait until it is done, then fetch the output
// from a one-time b_action=dc link. The server pins the conversation to a session,
// so cookies are kept across the three steps.

const GATEWAY = "https://bi.finanzas.gob.ec/ibmcognos/cgi-bin/cognos.cgi";
const FOLDER =
  "/content/folder[@name='Ejecución Presupuestaria SCD']/folder[@name='Reportes']" +
  "/folder[@name='Reportes']/folder[@name='Reporte Portal']";

export const REPORT_PAGE = "https://www.economicoproductivo.gob.ec/ejecucion-presupuestaria/";

function session() {
  const jar = new Map();
  return async function request(url, body) {
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      body,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
      signal: AbortSignal.timeout(120_000),
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  };
}

const viewerState = (html) => {
  const m = html.match(/initStandaloneViewerState\((\{.*?\})\);/s);
  return m ? JSON.parse(m[1]) : null;
};

const faultText = (html) =>
  (html.match(/\b(?:RSV|CV|DPR|QE|RQP)-[A-Z]*-?\d+[^<]{0,200}/) || [])[0];

// Runs report `name` with prompt values `params` ({ p_ejercicio: "2026", ... }).
// format "CSV" returns the decoded text; "HTML" returns the viewer page, which is
// how prompt options (e.g. the list of entities) are read.
export async function runReport(name, params, { format = "CSV", timeoutMs = 300_000 } = {}) {
  const request = session();
  const started = Date.now();
  const body = new URLSearchParams({
    b_action: "cognosViewer",
    "ui.action": "run",
    "ui.object": `${FOLDER}/report[@name='${name}']`,
    "run.outputFormat": format,
    "run.prompt": "false",
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [`p_${k}`, v])),
  });
  let html = await (await request(GATEWAY, body)).text();
  let state = viewerState(html);
  while (state && (state.status === "working" || state.status === "stillWorking")) {
    if (Date.now() - started > timeoutMs) throw new Error(`${name}: timed out`);
    await new Promise((r) => setTimeout(r, 2000));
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
      )
    ).text();
    state = viewerState(html);
  }
  const fault = faultText(html);
  if (fault) throw new Error(`${name}: ${fault.trim()}`);
  if (format !== "CSV") return html;
  const link = html.match(/var sURL = '([^']*b_action=dc[^']*)'/);
  if (!link) throw new Error(`${name}: no CSV output in the response`);
  const bytes = Buffer.from(await (await request(new URL(link[1], GATEWAY))).arrayBuffer());
  // Cognos CSV is UTF-16LE with a BOM, tab-separated, CR or CRLF line ends.
  return new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8")
    .decode(bytes)
    .replace(/^﻿/, "");
}

const ENTITIES = { quot: '"', lt: "<", gt: ">", amp: "&", nbsp: " " };
const decode = (s) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
    .replace(/&([a-z]+);/gi, (m, name) => {
      if (name in ENTITIES) return ENTITIES[name];
      // Accented letters: &aacute; &ntilde; ...
      const accent = { acute: "́", tilde: "̃", uml: "̈" };
      const k = Object.keys(accent).find((a) => name.endsWith(a) && name.length === a.length + 1);
      return k ? (name[0] + accent[k]).normalize("NFC") : m;
    });

// Options of the prompt list whose first entry is `label` (e.g. "Entidad Pública"),
// as [{ value, text }]. The label and separator entries have no value and are skipped.
export function promptOptions(html, label) {
  for (const select of html.matchAll(/<select[^>]*>(.*?)<\/select>/gs)) {
    const options = [...select[1].matchAll(/<option([^>]*)>([^<]*)/g)].map(([, attrs, text]) => ({
      value: decode(attrs.match(/value="([^"]*)"/)?.[1] ?? ""),
      text: decode(text).trim(),
    }));
    if (options[0]?.text === label) return options.filter((o) => o.value);
  }
  return [];
}
