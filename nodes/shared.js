"use strict";
// Shared by the MarginGate nodes: the run id of an n8n execution (the Chat
// Model sends it with every call; the MarginGate node reads that run's status
// and records its outcomes), the gateway URL and the package version.
Object.defineProperty(exports, "__esModule", { value: true });

const { createHash } = require("node:crypto");

const VERSION = "0.2.2";
const RUN_ID_RE = /[^A-Za-z0-9._:-]/g;

/** A MarginGate agent name: printable ASCII, 1–128 characters. */
function agentName(raw) {
  const s = String(raw ?? "").replace(/[^ -~]/g, "-").trim().slice(0, 128).trim();
  return s.length ? s : "n8n-workflow";
}

/**
 * A MarginGate run id: [A-Za-z0-9._:-], 1–128 characters, the same for every
 * call of one execution. Execution ids restart at 1 on a fresh n8n, and an
 * imported workflow keeps its id, so the id also carries a short tag of the
 * n8n instance (a hash: the instance id itself never leaves n8n). Without it,
 * a new install would continue an old run, possibly one already stopped.
 */
function runId(workflowId, executionId, instanceId) {
  const clean = (v) => String(v).replace(RUN_ID_RE, "-");
  const tag = instanceId ? `-${createHash("sha256").update(String(instanceId)).digest("hex").slice(0, 8)}` : "";
  const tail = `-${clean(executionId ?? Date.now())}${tag}`.slice(-80);
  return `n8n-${clean(workflowId ?? "wf")}`.slice(0, 128 - tail.length) + tail;
}

function instanceIdOf(ctx) {
  try {
    return typeof ctx.getInstanceId === "function" ? ctx.getInstanceId() : null;
  } catch {
    return null;
  }
}

/** The run id of the execution this node runs in. */
function executionRunId(ctx) {
  return runId(ctx.getWorkflow()?.id, ctx.getExecutionId(), instanceIdOf(ctx));
}

function gatewayUrl(credentials) {
  return String(credentials.url || "https://api.margingate.dev").replace(/\/+$/, "");
}

module.exports = { VERSION, agentName, runId, instanceIdOf, executionRunId, gatewayUrl };
