import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const base = process.argv[2] || "http://localhost:8787";
const client = new Client({
  name: "ecuador-abierto-integration-test",
  version: "1.0.0",
});
await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", base)));
try {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 10);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  assert.ok(
    tools.every((t) => /^(compras|presupuesto|datos|sri)_/.test(t.name)),
  );
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, JSON.stringify(r));
    return r.structuredContent;
  };
  // Every tool is live. SKIP_LIVE=1 skips all upstream calls; SKIP_SERCOP=1 skips only
  // SERCOP, which is often down or rate-limited.
  if (!process.env.SKIP_LIVE) {
    const budget = await call("presupuesto_get_dataset_info");
    assert.ok(budget.data.month >= 1 && budget.data.codificado > 0);
    assert.ok(budget.caveats.includes("devengado"));
    const units = await call("presupuesto_search_entities", { query: "salud" });
    assert.ok(units.data.results.length);
    const unit = await call("presupuesto_get_entity", {
      code: units.data.results[0].code,
    });
    assert.equal(unit.data.entity.name, units.data.results[0].name);
    assert.ok(unit.data.entity.byGroup.length && unit.data.entity.monthly.length);
    const groups = await call("presupuesto_list_groups");
    assert.ok(groups.data.groups.length);
    assert.equal(
      (
        await client.callTool({
          name: "presupuesto_get_entity",
          arguments: { code: "999999" },
        })
      ).isError,
      true,
    );
    const resource = await client.readResource({
      uri: "ecuador-abierto://presupuesto/dataset/info",
    });
    assert.ok(JSON.parse(resource.contents[0].text).caveats);
    if (!process.env.SKIP_SERCOP) {
      const procs = await call("compras_search_processes", { buyer: "cuenca" });
      assert.ok(procs.data.total > 0 && procs.data.results[0].ocid);
      assert.equal(procs.metadata.live, true);
      const proc = await call("compras_get_process", {
        ocid: procs.data.results[0].ocid,
      });
      assert.equal(proc.data.ocid, procs.data.results[0].ocid);
    }
    const sets = await call("datos_search_datasets", { query: "presupuesto" });
    assert.ok(sets.data.results.length);
    const set = await call("datos_get_dataset", {
      id: sets.data.results[0].id,
    });
    assert.ok(Array.isArray(set.data.files));
    // An unknown RUC is an error, not an empty record.
    assert.equal(
      (
        await client.callTool({
          name: "sri_get_taxpayer",
          arguments: { ruc: "1700000000001" },
        })
      ).isError,
      true,
    );
    const company = await call("sri_get_taxpayer", { ruc: "1790016919001" });
    assert.ok(company.data.name && company.data.status);
    assert.ok(Array.isArray(company.data.legalRepresentatives));
    assert.equal(company.data.branches.list.length, company.data.branches.total);
    const pubs = await call("datos_list_publishers");
    assert.ok(pubs.data.length > 1);
    for (const path of [
      "/api/presupuesto/meta",
      "/api/presupuesto/entities?q=salud",
      "/api/presupuesto/groups",
      "/api/sri/taxpayers/1790016919001",
    ])
      assert.equal((await fetch(base + path)).status, 200, path);
  }
  // Invalid input is rejected before any upstream call.
  for (const [name, args] of [
    ["compras_get_process", { ocid: "invalid" }],
    ["sri_get_taxpayer", { ruc: "123" }],
    ["compras_search_processes", { page: 0 }],
  ])
    assert.equal((await client.callTool({ name, arguments: args })).isError, true, name);
  const unknown = await client.callTool({
    name: "unknown_tool",
    arguments: {},
  });
  assert.equal(unknown.isError, true);
  const preflight = await fetch(base + "/mcp", { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.equal((await fetch(base + "/mcp")).status, 405);
  const malformed = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  const oversized = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: " ".repeat(65537),
  });
  assert.equal(oversized.status, 413);
  for (const path of [
    "/",
    "/compras/",
    "/presupuesto/",
    "/ruc/",
    "/datos/",
    "/styles.css",
    "/developers",
    "/llms.txt",
  ])
    assert.equal((await fetch(base + path)).status, 200, path);
  console.log(
    "PASS: MCP initialization, 10 tools, live presupuesto, SERCOP, SRI and CKAN tools (unless SKIP_LIVE / SKIP_SERCOP), presupuesto resource, invalid input, unknown tool, CORS, malformed and oversized requests, and website routes.",

  );
} finally {
  await client.close();
}
