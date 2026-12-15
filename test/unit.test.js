// Unit tests for the n8n package, without n8n: `npm test` (builds dist/, then tests it).
// n8n's own modules are stubbed; the e2e test (e2e/run.mjs) runs the nodes in a real n8n.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
// The real one, loaded before it is stubbed for the nodes: how n8n reads saved parameters.
const { NodeHelpers } = require("n8n-workflow");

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

// What n8n keeps of saved node parameters, and whether it then refuses to run the
// node: n8n's own code, with the values saved by 0.2.4 or earlier.
function savedIn024(NodeType, parameters) {
  const { description } = new NodeType();
  const node = { id: "1", name: "x", type: description.name, typeVersion: 1, position: [0, 0], parameters };
  const kept = NodeHelpers.getNodeParameters(description.properties, parameters, true, false, node, description);
  return { kept, issues: NodeHelpers.getNodeParametersIssues(description.properties, { ...node, parameters: kept }, description) };
}

test("workflows saved with 0.2.4: every value is kept and nothing becomes a missing required field", async () => {
  const chat = savedIn024(LmChatMarginGate, { model: "gpt-4.1-mini", agentName: "support", runBudgetUsd: 0.5, maxSteps: 8, options: {} });
  assert.equal(chat.issues, null);
  assert.deepEqual([chat.kept.agentName, chat.kept.runBudgetUsd, chat.kept.maxSteps], ["support", 0.5, 8]);
  assert.equal(savedIn024(LmChatMarginGate, { agentName: "", options: {} }).issues, null); // as in our templates
  for (const operation of ["status", "check", "outcome"]) {
    const r = savedIn024(MarginGate, { operation, ...(operation === "outcome" ? { outcome: "x", externalId: "CRM-1", success: false } : {}) });
    assert.equal(r.issues, null, operation);
    if (operation === "outcome") assert.deepEqual([r.kept.externalId, r.kept.success], ["CRM-1", false]);
  }

  // The old Agent Name still names the run; one set under Options wins.
  const runName = async (params) => {
    const c = ctx({
      getCredentials: async () => ({ marginGateKey: "mg_live_x", providerKey: "sk-x", url: "http://gw" }),
      getNodeParameter: (name, _i, fallback) => ({ model: "gpt-4.1-mini", options: {}, ...params }[name] ?? fallback),
    });
    return (await new LmChatMarginGate().supplyData.call(c, 0)).cfg.defaultHeaders["X-MarginGate-Run-Name"];
  };
  assert.equal(await runName({ agentName: "support" }), "support");
  assert.equal(await runName({ agentName: "support", options: { agentName: "sales" } }), "sales");

  const { c, calls } = fakeExec({ operation: "outcome", runSource: "custom", runId: "r", outcome: "x", success: true, externalId: "OLD", additionalFields: { externalId: "NEW" } },
    [{ statusCode: 201, body: {} }], [{ json: {} }]);
  await new MarginGate().execute.call(c);
  assert.equal(calls[0].body.external_id, "NEW");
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

// --- Gemini thought signatures (thoughtSignatures.ts) --------------------------------
const sig = require("../dist/nodes/LmChatMarginGate/thoughtSignatures.js");
const extra = { google: { thought_signature: "c2ln" } };
const toolCall = (more = {}) => ({ id: "function-call-1", type: "function", function: { name: "Calculator", arguments: "{}" }, ...more });
const nextRequest = (call) => JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "q" }, { role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: "function-call-1", content: "3" }] });

test("thought signatures: a JSON answer's extra_content goes back on the same tool call", async () => {
  const sent = [];
  const inner = async (_url, init) => {
    sent.push(init.body);
    return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", tool_calls: [toolCall({ extra_content: extra })] } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const f = sig.carryingFetch(inner);
  await f("u", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "q" }] }) });
  await f("u", { method: "POST", body: nextRequest(toolCall()) });
  assert.deepEqual(JSON.parse(sent[1]).messages[1].tool_calls[0].extra_content, extra);
});

test("thought signatures: read from a stream (id and extra_content in separate deltas) without changing it", async () => {
  const events = [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "function-call-1", type: "function", function: { name: "Calculator", arguments: "" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{}" }, extra_content: extra }] }, finish_reason: "tool_calls" }] },
  ];
  const raw = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  const sent = [];
  const f = sig.carryingFetch(async (_u, init) => { sent.push(init.body); return new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } }); });
  const res = await f("u", { body: "{}" });
  assert.equal(await res.text(), raw);
  await f("u", { body: nextRequest(toolCall()) });
  assert.deepEqual(JSON.parse(sent[1]).messages[1].tool_calls[0].extra_content, extra);
});

test("thought signatures: requests without remembered signatures are sent unchanged", async () => {
  const sent = [];
  const f = sig.carryingFetch(async (_u, init) => { sent.push(init.body); return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); });
  const body = nextRequest(toolCall());
  await f("u", { body });
  assert.equal(sent[0], body);
});

test("thought signatures: the Chat Model wraps the client of the model and its inner models", () => {
  const original = async () => new Response("{}");
  const configuration = { fetch: original };
  const model = { fields: { configuration }, clientConfig: { fetch: original }, completions: { clientConfig: { fetch: original } }, responses: { clientConfig: {} } };
  sig.carryThoughtSignatures(model, "run-1");
  for (const t of [model, model.completions, model.responses]) assert.equal(typeof t.clientConfig.fetch, "function");
  assert.notEqual(model.clientConfig.fetch, original);
  // withConfig (bindTools) builds a new ChatOpenAI from fields.configuration: that copy is wrapped too.
  assert.notEqual(configuration.fetch, original);
  const once = configuration.fetch;
  sig.carryThoughtSignatures({ clientConfig: configuration }, "run-1");
  assert.equal(configuration.fetch, once);
});

test("thought signatures: remembered per execution, across the new model n8n supplies for each agent step", async () => {
  const answer = () => new Response(JSON.stringify({ choices: [{ index: 0, message: { tool_calls: [toolCall({ extra_content: extra })] } }] }), { status: 200, headers: { "content-type": "application/json" } });
  const sent = [];
  const step = (scope) => { const m = { clientConfig: { fetch: async (_u, init) => { sent.push(init.body); return answer(); } } }; sig.carryThoughtSignatures(m, scope); return m.clientConfig.fetch; };
  await step("run-A")("u", { body: "{}" });
  await step("run-A")("u", { body: nextRequest(toolCall()) });
  await step("run-B")("u", { body: nextRequest(toolCall()) });
  assert.deepEqual(JSON.parse(sent[1]).messages[1].tool_calls[0].extra_content, extra);
  assert.equal(JSON.parse(sent[2]).messages[1].tool_calls[0].extra_content, undefined);
});

test("Auto API: Responses for OpenAI and xAI models, Chat Completions for Claude, Gemini and the rest", () => {
  const { _test: { usesResponsesApi } } = require("../dist/nodes/LmChatMarginGate/LmChatMarginGate.node.js");
  for (const m of ["gpt-4.1-mini", "o4-mini", "grok-4", "chatgpt-4o-latest"]) assert.equal(usesResponsesApi(m, "auto"), true, m);
  for (const m of ["claude-haiku-5-5", "gemini-3.8-flash", "deepseek-chat", "mistral-small-latest"]) assert.equal(usesResponsesApi(m, "auto"), false, m);
  assert.equal(usesResponsesApi("gemini-3.8-flash", "responses"), true);
});
