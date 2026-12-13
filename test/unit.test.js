// Unit tests for the n8n package, without n8n: `npm test` (builds dist/, then tests it).
// n8n's own modules are stubbed; the e2e test (e2e/run.mjs) runs the nodes in a real n8n.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const stubs = {
  "n8n-workflow": { NodeConnectionTypes: { Main: "main", AiLanguageModel: "ai_languageModel" }, NodeOperationError: class extends Error { constructor(_node, error) { super(typeof error === "string" ? error : error.message); } } },
  "@n8n/ai-node-sdk": { supplyModel: (_ctx, cfg) => ({ cfg }) },
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return Object.hasOwn(stubs, request) ? request : resolve.call(this, request, ...rest);
};
for (const [name, exports] of Object.entries(stubs)) require.cache[name] = { id: name, filename: name, loaded: true, exports };

const shared = require("../dist/nodes/shared.js");
const { LmChatMarginGate } = require("../dist/nodes/LmChatMarginGate/LmChatMarginGate.node.js");
const { MarginGate, _test: { limitReasons, notStarted } } = require("../dist/nodes/MarginGate/MarginGate.node.js");
const pkg = require("../package.json");

const ctx = (over = {}) => ({
  getWorkflow: () => ({ id: "wfA1", name: "Lead scorer" }),
  getExecutionId: () => "77",
  getInstanceId: () => "instance-123",
  ...over,
});

test("run ids: valid, stable per execution, different per execution and per n8n instance", () => {
  const a = shared.executionRunId(ctx());
  assert.match(a, /^[A-Za-z0-9._:-]{1,128}$/);
  assert.equal(a, shared.executionRunId(ctx()));
  assert.notEqual(a, shared.executionRunId(ctx({ getExecutionId: () => "78" })));
  assert.notEqual(a, shared.executionRunId(ctx({ getInstanceId: () => "other" })));
  assert.ok(!a.includes("instance-123"), "the instance id itself never leaves n8n");
  const long = shared.runId("w".repeat(300), "9".repeat(300), "i");
  assert.ok(long.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(long));
  assert.match(shared.runId("a b/c", "1", null), /^n8n-a-b-c-1$/);
});

test("the Chat Model sends the same run id the MarginGate node reads", async () => {
  const c = ctx({
    getCredentials: async () => ({ marginGateKey: "mg_live_x", providerKey: "sk-x", url: "https://api.margingate.dev/" }),
    getNodeParameter: (name, _i, fallback) => ({ model: "gpt-4.1-mini", options: {}, agentName: "", runBudgetUsd: 0.25, maxSteps: 8 }[name] ?? fallback),
  });
  const { cfg } = await new LmChatMarginGate().supplyData.call(c, 0);
  assert.equal(cfg.defaultHeaders["X-MarginGate-Run-Id"], shared.executionRunId(c));
  assert.equal(cfg.defaultHeaders["X-MarginGate-Run-Name"], "Lead scorer");
  assert.equal(cfg.defaultHeaders["X-MarginGate-Run-Budget-Usd"], "0.25");
  assert.equal(cfg.defaultHeaders["X-MarginGate-Run-Max-Steps"], "8");
  assert.equal(cfg.defaultHeaders["User-Agent"], `n8n-nodes-margingate/${pkg.version}`);
  assert.equal(cfg.baseUrl, "https://api.margingate.dev/v1");
  assert.equal(cfg.maxRetries, 0);
});

test("package version and User-Agent version agree; both nodes are registered", () => {
  assert.equal(shared.VERSION, pkg.version);
  assert.deepEqual(pkg.n8n.nodes, ["dist/nodes/LmChatMarginGate/LmChatMarginGate.node.js", "dist/nodes/MarginGate/MarginGate.node.js"]);
});

const run = (o) => ({ ...notStarted("r"), found: true, state: "open", ...o });

test("check budget: within limits unless stopped, a limit is used up, or the node's own threshold is reached", () => {
  assert.deepEqual(limitReasons(notStarted("r"), {}), []);
  assert.deepEqual(limitReasons(run({ budget_usd: 1, remaining_usd: 0.4, committed_usd: 0.6 }), {}), []);
  assert.equal(limitReasons(run({ state: "stopped", stopped_reason: "RUN_LOOP_DETECTED" }), {}).length, 1);
  assert.equal(limitReasons(run({ budget_usd: 1, remaining_usd: 0 }), {}).length, 1);
  assert.equal(limitReasons(run({ budget_usd: 1, remaining_usd: 0.05 }), { minRemainingUsd: 0.1 }).length, 1);
  assert.equal(limitReasons(run({ max_steps: 5, calls_remaining: 1 }), { minCallsRemaining: 1 }).length, 1);
  assert.deepEqual(limitReasons(run({ max_steps: 5, calls_remaining: 2 }), { minCallsRemaining: 1 }), []);
  // No run budget: remaining is null and never counts as "nothing left".
  assert.deepEqual(limitReasons(run({ budget_usd: null, remaining_usd: null, committed_usd: 3 }), {}), []);
  assert.equal(limitReasons(run({ committed_usd: 3 }), { maxSpendUsd: 2.5 }).length, 1);
  assert.deepEqual(limitReasons(run({ committed_usd: 3 }), { maxSpendUsd: 0 }), []);
});

function fakeExec(params, responses, items = [{ json: { lead: "a" } }, { json: { lead: "b" } }]) {
  const calls = [];
  const c = ctx({
    getInputData: () => items,
    getCredentials: async () => ({ marginGateKey: "mg_live_x", providerKey: "sk-x", url: "http://gw" }),
    getNodeParameter: (name, _i, fallback) => (Object.hasOwn(params, name) ? params[name] : fallback),
    getNode: () => ({ name: "MarginGate" }),
    continueOnFail: () => false,
    helpers: { httpRequestWithAuthentication: async (credential, req) => { calls.push({ credential, ...req }); return responses.shift(); } },
  });
  return { c, calls };
}

test("Get Run Status: one read per execution, adds the status to each item, keeps the item's data", async () => {
  const { c, calls } = fakeExec({ operation: "status", runSource: "execution" },
    [{ statusCode: 200, body: { run_id: "x", state: "open", spent_usd: 0.01, committed_usd: 0.01, remaining_usd: null, calls_remaining: null } }]);
  const [out] = await new MarginGate().execute.call(c);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, `http://gw/v1/runs/${encodeURIComponent(shared.executionRunId(c))}`);
  // The credential attaches the MarginGate key; the provider key is never sent here.
  assert.equal(calls[0].credential, "marginGateApi");
  assert.equal(calls[0].headers["X-MarginGate-Key"], undefined);
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.equal(out.length, 2);
  assert.equal(out[1].json.lead, "b");
  assert.equal(out[1].json.marginGate.found, true);
});

test("Get Run Status before any model call: not_started, nothing spent", async () => {
  const { c } = fakeExec({ operation: "status", runSource: "execution" }, [{ statusCode: 404, body: { error: { code: "RUN_NOT_FOUND" } } }]);
  const [out] = await new MarginGate().execute.call(c);
  assert.deepEqual(
    { found: out[0].json.marginGate.found, state: out[0].json.marginGate.state, spent: out[0].json.marginGate.spent_usd },
    { found: false, state: "not_started", spent: 0 });
});

test("Check Budget routes to two outputs; errors are not hidden", async () => {
  const stopped = { statusCode: 200, body: { run_id: "x", state: "stopped", stopped_reason: "RUN_STEP_LIMIT_EXCEEDED", committed_usd: 0, remaining_usd: null, calls_remaining: 0 } };
  let { c } = fakeExec({ operation: "check", runSource: "execution" }, [stopped]);
  let [within, reached] = await new MarginGate().execute.call(c);
  assert.equal(within.length, 0);
  assert.equal(reached.length, 2);
  assert.equal(reached[0].json.marginGate.limit_reached, true);

  ({ c } = fakeExec({ operation: "check", runSource: "execution" }, [{ statusCode: 503, body: { error: { code: "RUN_STATUS_UNAVAILABLE" } } }]));
  await assert.rejects(new MarginGate().execute.call(c), /503 RUN_STATUS_UNAVAILABLE/);
});

test("Record Outcome posts once per item and validates the outcome name", async () => {
  const { c, calls } = fakeExec({ operation: "outcome", runSource: "custom", runId: "my-run", outcome: "Lead_Qualified", success: true, valueUsd: 40, externalId: "CRM-1" },
    [{ statusCode: 201, body: { recorded: true } }], [{ json: {} }]);
  const [out] = await new MarginGate().execute.call(c);
  assert.equal(calls[0].url, "http://gw/v1/runs/my-run/outcome");
  assert.equal(calls[0].credential, "marginGateApi");
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.deepEqual(calls[0].body, { outcome: "lead_qualified", success: true, value_usd: 40, external_id: "CRM-1" });
  assert.equal(out[0].json.marginGateOutcome.recorded, true);

  const bad = fakeExec({ operation: "outcome", runSource: "custom", runId: "my-run", outcome: "has space" }, [], [{ json: {} }]);
  await assert.rejects(new MarginGate().execute.call(bad.c), /Invalid outcome/);
  const badRun = fakeExec({ operation: "outcome", runSource: "custom", runId: "bad id!", outcome: "x" }, [], [{ json: {} }]);
  await assert.rejects(new MarginGate().execute.call(badRun.c), /Invalid run id/);
});

test("credential: n8n attaches the MarginGate key (not the provider key); the model list adds the provider key", async () => {
  const { MarginGateApi } = require("../dist/credentials/MarginGateApi.credentials.js");
  const cred = new MarginGateApi();
  assert.deepEqual(cred.authenticate, { type: "generic", properties: { headers: { "X-MarginGate-Key": "={{ $credentials.marginGateKey }}" } } });
  const calls = [];
  const c = ctx({
    getCredentials: async () => ({ marginGateKey: "mg_live_x", providerKey: "sk-x", url: "http://gw" }),
    helpers: { httpRequestWithAuthentication: async (credential, req) => { calls.push({ credential, ...req }); return { data: [{ id: "b" }, { id: "a" }] }; } },
  });
  const models = await new LmChatMarginGate().methods.loadOptions.getModels.call(c);
  assert.deepEqual(models.map((m) => m.value), ["a", "b"]);
  assert.equal(calls[0].credential, "marginGateApi");
  assert.equal(calls[0].headers.Authorization, "Bearer sk-x");
  assert.equal(calls[0].headers["X-MarginGate-Key"], undefined);
});

test("package: n8n paths point at dist/ and have a TypeScript source in the repo, AI SDK version declared", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  assert.equal(pkg.n8n.aiNodeSdkVersion, 1);
  for (const f of [...pkg.n8n.nodes, ...pkg.n8n.credentials]) {
    assert.match(f, /^dist\//);
    const built = path.join(__dirname, "..", f);
    assert.ok(fs.existsSync(built), `${f} missing: run npm run build`);
    // n8n's Creator Portal looks for each file's TypeScript source in the repo
    // (dist/credentials/X.credentials.js -> credentials/X.credentials.ts).
    const source = path.join(__dirname, "..", f.replace(/^dist\//, "").replace(/\.js$/, ".ts"));
    assert.ok(fs.existsSync(source), `${f}: no TypeScript source at ${path.relative(path.join(__dirname, ".."), source)}`);
  }
});

test("both nodes are listed in n8n's Add node search (an AI-category node needs the Root Nodes subcategory)", () => {
  // n8n's node panel drops nodes whose codex has the "AI" category unless
  // subcategories.AI includes "Root Nodes" (0.2.2 and 0.2.3 hid the MarginGate node).
  for (const Node of [LmChatMarginGate, MarginGate]) {
    const { codex, displayName } = new Node().description;
    if (codex.categories.includes("AI")) assert.ok(codex.subcategories.AI.includes("Root Nodes"), `${displayName} would be hidden from search`);
  }
});
