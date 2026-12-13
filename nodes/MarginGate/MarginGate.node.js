"use strict";
// MarginGate node for n8n: read where this execution's run stands (spent,
// left of its budget and steps, stopped or open), branch on it, and record
// what the run achieved. Works with the MarginGate Chat Model, which sends
// every model call of the execution under the same run id.
//
// It reads; it never raises a limit. Only the owner can approve more for a
// stopped run (MarginGate dashboard or alert link). The node's key cannot.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MarginGate = void 0;

const { NodeConnectionTypes, NodeOperationError } = require("n8n-workflow");
const { VERSION, executionRunId, gatewayUrl } = require("../shared.js");

const RUN_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const OUTCOME_RE = /^[a-z0-9_.-]{1,64}$/;

/** Status of a run no call has used yet: nothing spent, nothing stopped. */
function notStarted(runId) {
  return {
    run_id: runId, found: false, state: "not_started", stopped_reason: null,
    spent_usd: 0, committed_usd: 0, budget_usd: null, remaining_usd: null,
    calls: 0, pending_calls: 0, max_steps: null, calls_remaining: null, approvals: 0,
  };
}

/**
 * Whether a run has reached the node's thresholds; returns the reasons (empty
 * = within limits). A run with no budget or step limit is only checked
 * against what the node sets.
 */
function limitReasons(s, { minRemainingUsd = 0, minCallsRemaining = 0, maxSpendUsd = 0 }) {
  const reasons = [];
  if (s.state === "stopped") reasons.push(`stopped: ${s.stopped_reason}`);
  if (s.remaining_usd !== null && s.remaining_usd !== undefined && s.remaining_usd <= minRemainingUsd) {
    reasons.push(`run budget: $${s.remaining_usd} left`);
  }
  if (s.calls_remaining !== null && s.calls_remaining !== undefined && s.calls_remaining <= minCallsRemaining) {
    reasons.push(`step limit: ${s.calls_remaining} calls left`);
  }
  if (maxSpendUsd > 0 && s.committed_usd >= maxSpendUsd) reasons.push(`spend: $${s.committed_usd} of $${maxSpendUsd}`);
  return reasons;
}

function errorCode(body) {
  return body?.error?.code ?? (typeof body?.error === "string" ? body.error : null);
}

class MarginGate {
  constructor() {
    this.description = {
      displayName: "MarginGate",
      name: "marginGate",
      icon: "file:margingate.svg",
      group: ["transform"],
      version: [1],
      subtitle: '={{ { status: "Get run status", check: "Check budget", outcome: "Record outcome" }[$parameter["operation"]] }}',
      description: "Read what this workflow run has spent and has left, branch before it spends more, and record what it achieved",
      defaults: { name: "MarginGate" },
      codex: {
        categories: ["AI", "Development"],
        subcategories: { AI: ["Miscellaneous"] },
        resources: { primaryDocumentation: [{ url: "https://margingate.dev/guides/n8n" }] },
      },
      inputs: [NodeConnectionTypes.Main],
      outputs: `={{ $parameter["operation"] === "check" ? [{ type: "${NodeConnectionTypes.Main}", displayName: "Within limits" }, { type: "${NodeConnectionTypes.Main}", displayName: "Limit reached" }] : ["${NodeConnectionTypes.Main}"] }}`,
      credentials: [{ name: "marginGateApi", required: true }],
      properties: [
        {
          displayName: "Operation",
          name: "operation",
          type: "options",
          noDataExpression: true,
          default: "status",
          options: [
            { name: "Get Run Status", value: "status", action: "Get run status", description: "Spent, budget and steps left, stopped or open" },
            { name: "Check Budget", value: "check", action: "Check budget", description: "Route items to 'Within limits' or 'Limit reached'" },
            { name: "Record Outcome", value: "outcome", action: "Record outcome", description: "What this run achieved, for cost per outcome" },
          ],
        },
        {
          displayName: "Run",
          name: "runSource",
          type: "options",
          default: "execution",
          options: [
            { name: "This Execution", value: "execution", description: "The run the MarginGate Chat Model uses in this execution" },
            { name: "Run ID", value: "custom", description: "Any run id your key made calls under" },
          ],
        },
        {
          displayName: "Run ID",
          name: "runId",
          type: "string",
          default: "",
          required: true,
          displayOptions: { show: { runSource: ["custom"] } },
          description: "The X-MarginGate-Run-Id the calls used: letters, digits, . _ : - (up to 128)",
        },
        {
          displayName: "Put Result in Field",
          name: "field",
          type: "string",
          default: "marginGate",
          displayOptions: { show: { operation: ["status", "check"] } },
          description: "The run's status is added to each item under this field; the item's own data is kept",
        },
        {
          displayName: "Limit Reached When Budget Left Is at Most (USD)",
          name: "minRemainingUsd",
          type: "number",
          typeOptions: { minValue: 0, numberPrecision: 4 },
          default: 0,
          displayOptions: { show: { operation: ["check"] } },
          description: "Only for runs with a run budget. 0 = only when nothing is left. MarginGate refuses a call whose worst-case cost is more than what is left, so a small margin routes items before that happens.",
        },
        {
          displayName: "Limit Reached When Calls Left Are at Most",
          name: "minCallsRemaining",
          type: "number",
          typeOptions: { minValue: 0 },
          default: 0,
          displayOptions: { show: { operation: ["check"] } },
          description: "Only for runs with a step limit. 0 = only when no call is left.",
        },
        {
          displayName: "Limit Reached When Run Has Spent (USD)",
          name: "maxSpendUsd",
          type: "number",
          typeOptions: { minValue: 0, numberPrecision: 4 },
          default: 0,
          displayOptions: { show: { operation: ["check"] } },
          description: "Your own threshold, also for runs without a run budget: spent plus calls in progress. 0 = off. This routes items; it does not stop calls (set a Run Budget on the Chat Model for that).",
        },
        {
          displayName: "Outcome",
          name: "outcome",
          type: "string",
          default: "",
          required: true,
          placeholder: "lead_qualified",
          displayOptions: { show: { operation: ["outcome"] } },
          description: "Lowercase letters, digits, _ . - (up to 64)",
        },
        {
          displayName: "Success",
          name: "success",
          type: "boolean",
          default: true,
          displayOptions: { show: { operation: ["outcome"] } },
        },
        {
          displayName: "Value (USD)",
          name: "valueUsd",
          type: "number",
          typeOptions: { minValue: 0, numberPrecision: 2 },
          default: 0,
          displayOptions: { show: { operation: ["outcome"] } },
          description: "What the outcome was worth. 0 = not reported.",
        },
        {
          displayName: "External ID",
          name: "externalId",
          type: "string",
          default: "",
          displayOptions: { show: { operation: ["outcome"] } },
          description: "e.g. a ticket or order number: the same outcome is recorded once per run and external id",
        },
      ],
    };
  }

  async execute() {
    const items = this.getInputData();
    const operation = this.getNodeParameter("operation", 0);
    const credentials = await this.getCredentials("marginGateApi");
    const base = gatewayUrl(credentials);
    // The credential attaches the MarginGate key; the provider key is not sent.
    const headers = { "User-Agent": `n8n-nodes-margingate/${VERSION}` };

    const runIdFor = (i) => {
      if (this.getNodeParameter("runSource", i) === "execution") return executionRunId(this);
      const id = String(this.getNodeParameter("runId", i) ?? "").trim();
      if (!RUN_KEY_RE.test(id)) throw new NodeOperationError(this.getNode(), `Invalid run id "${id}"`, { itemIndex: i });
      return id;
    };

    const request = async (method, path, body) => {
      const res = await this.helpers.httpRequestWithAuthentication.call(this, "marginGateApi", {
        method, url: `${base}${path}`, headers, body, json: true, returnFullResponse: true, ignoreHttpStatusErrors: true, timeout: 15000,
      });
      return { status: res.statusCode, body: res.body };
    };

    // One read per run id per node run: every item of the execution shares it.
    const statuses = new Map();
    const statusOf = async (runId, i) => {
      if (!statuses.has(runId)) {
        const { status, body } = await request("GET", `/v1/runs/${encodeURIComponent(runId)}`);
        if (status === 404 && errorCode(body) === "RUN_NOT_FOUND") statuses.set(runId, notStarted(runId));
        else if (status === 200) statuses.set(runId, { ...body, found: true });
        else throw new NodeOperationError(this.getNode(), `${status} ${errorCode(body) ?? "MARGINGATE_ERROR"}`, { itemIndex: i });
      }
      return statuses.get(runId);
    };

    const within = [];
    const reached = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const runId = runIdFor(i);
        if (operation === "outcome") {
          const outcome = String(this.getNodeParameter("outcome", i) ?? "").trim().toLowerCase();
          if (!OUTCOME_RE.test(outcome)) throw new NodeOperationError(this.getNode(), `Invalid outcome "${outcome}": lowercase letters, digits, _ . - (up to 64)`, { itemIndex: i });
          const value = Number(this.getNodeParameter("valueUsd", i, 0));
          const externalId = String(this.getNodeParameter("externalId", i, "") ?? "").trim();
          const { status, body } = await request("POST", `/v1/runs/${encodeURIComponent(runId)}/outcome`, {
            outcome, success: this.getNodeParameter("success", i, true), ...(value > 0 ? { value_usd: value } : {}), ...(externalId ? { external_id: externalId } : {}),
          });
          if (status !== 200 && status !== 201) {
            const code = errorCode(body) ?? "MARGINGATE_ERROR";
            const hint = code === "RUN_NOT_FOUND" ? ": no model call has used this run yet (record outcomes after the MarginGate Chat Model ran)" : "";
            throw new NodeOperationError(this.getNode(), `${status} ${code}${hint}`, { itemIndex: i });
          }
          within.push({ json: { ...items[i].json, marginGateOutcome: body }, pairedItem: { item: i } });
          continue;
        }

        const s = await statusOf(runId, i);
        const field = String(this.getNodeParameter("field", i, "marginGate") || "marginGate");
        if (operation === "status") {
          within.push({ json: { ...items[i].json, [field]: s }, pairedItem: { item: i } });
        } else {
          const reasons = limitReasons(s, {
            minRemainingUsd: Number(this.getNodeParameter("minRemainingUsd", i, 0)),
            minCallsRemaining: Number(this.getNodeParameter("minCallsRemaining", i, 0)),
            maxSpendUsd: Number(this.getNodeParameter("maxSpendUsd", i, 0)),
          });
          const out = { json: { ...items[i].json, [field]: { ...s, limit_reached: reasons.length > 0, reasons } }, pairedItem: { item: i } };
          (reasons.length ? reached : within).push(out);
        }
      } catch (error) {
        if (this.continueOnFail()) {
          within.push({ json: { ...items[i].json, error: error.message }, pairedItem: { item: i } });
          continue;
        }
        throw error;
      }
    }
    return operation === "check" ? [within, reached] : [within];
  }
}
exports.MarginGate = MarginGate;
exports._test = { limitReasons, notStarted };
