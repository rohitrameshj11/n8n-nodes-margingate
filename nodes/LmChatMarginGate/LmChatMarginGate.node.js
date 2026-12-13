"use strict";
// MarginGate Chat Model for n8n: an OpenAI-compatible chat model that sends
// every call through MarginGate with a run id taken from the n8n execution,
// so run budgets, step limits and the loop breaker apply to each workflow run.
Object.defineProperty(exports, "__esModule", { value: true });
exports.LmChatMarginGate = void 0;

const { supplyModel } = require("@n8n/ai-node-sdk");
const { NodeConnectionTypes } = require("n8n-workflow");
const { VERSION, agentName, executionRunId, gatewayUrl, runId } = require("../shared.js");

const DEFAULT_MAX_TOKENS = 4096;

/** The Responses API serves OpenAI and xAI models; everything else uses Chat Completions. */
function usesResponsesApi(model, choice) {
  if (choice === "responses") return true;
  if (choice === "chat") return false;
  return /^(gpt-|o\d|grok-|chatgpt-)/.test(model);
}

class LmChatMarginGate {
  constructor() {
    this.description = {
      displayName: "MarginGate Chat Model",
      name: "lmChatMarginGate",
      icon: "file:margingate.svg",
      group: ["transform"],
      version: [1],
      description: "Chat model with hard spend limits: every call goes through MarginGate, and each workflow run gets its own budget and loop breaker",
      defaults: { name: "MarginGate Chat Model" },
      codex: {
        categories: ["AI"],
        subcategories: { AI: ["Language Models", "Root Nodes"], "Language Models": ["Chat Models (Recommended)"] },
        resources: { primaryDocumentation: [{ url: "https://margingate.dev/guides/n8n" }] },
      },
      inputs: [],
      outputs: [NodeConnectionTypes.AiLanguageModel],
      outputNames: ["Model"],
      credentials: [{ name: "marginGateApi", required: true }],
      properties: [
        {
          displayName: "Model",
          name: "model",
          type: "options",
          typeOptions: { loadOptionsMethod: "getModels" },
          default: "gpt-4.1-mini",
          description: "Models your MarginGate key may use (OpenAI, DeepSeek, xAI, Mistral). Choose from the list, or specify an ID using an expression.",
        },
        {
          displayName: "Agent Name",
          name: "agentName",
          type: "string",
          default: "",
          placeholder: "Defaults to the workflow name",
          description: "Name this agent's calls are grouped under in the MarginGate dashboard. If it matches an agent profile, the profile's limits apply.",
        },
        {
          displayName: "Run Budget (USD)",
          name: "runBudgetUsd",
          type: "number",
          typeOptions: { minValue: 0, numberPrecision: 4 },
          default: 0,
          description: "Most this workflow run may spend on model calls. 0 = the key's default run budget.",
        },
        {
          displayName: "Max Model Calls per Run",
          name: "maxSteps",
          type: "number",
          typeOptions: { minValue: 0 },
          default: 0,
          description: "Stop the run after this many model calls. 0 = the key's default.",
        },
        {
          displayName: "Options",
          name: "options",
          type: "collection",
          placeholder: "Add Option",
          default: {},
          options: [
            {
              displayName: "API",
              name: "api",
              type: "options",
              default: "auto",
              options: [
                { name: "Auto (Responses API for OpenAI and xAI)", value: "auto" },
                { name: "Responses API", value: "responses" },
                { name: "Chat Completions", value: "chat" },
              ],
            },
            { displayName: "Maximum Number of Tokens", name: "maxTokens", type: "number", typeOptions: { minValue: 1 }, default: 4096, description: "Most output tokens per call. MarginGate reserves the worst case of each call against your budgets, so a modest limit keeps small run budgets usable." },
            { displayName: "Sampling Temperature", name: "temperature", type: "number", typeOptions: { minValue: 0, maxValue: 2, numberPrecision: 1 }, default: 0.7 },
            { displayName: "Timeout (ms)", name: "timeout", type: "number", default: 120000 },
          ],
        },
      ],
    };
    this.methods = {
      loadOptions: {
        async getModels() {
          const credentials = await this.getCredentials("marginGateApi");
          // MarginGate's model list also needs the provider key (it checks one is present).
          const res = await this.helpers.httpRequestWithAuthentication.call(this, "marginGateApi", {
            method: "GET",
            url: `${gatewayUrl(credentials)}/v1/models`,
            headers: { Authorization: `Bearer ${credentials.providerKey}` },
            json: true,
          });
          return (res?.data ?? []).map((m) => ({ name: m.id, value: m.id })).sort((a, b) => a.name.localeCompare(b.name));
        },
      },
    };
  }

  async supplyData(itemIndex) {
    const credentials = await this.getCredentials("marginGateApi");
    const model = this.getNodeParameter("model", itemIndex);
    const options = this.getNodeParameter("options", itemIndex, {});
    const workflow = this.getWorkflow();
    const name = agentName(this.getNodeParameter("agentName", itemIndex, "") || workflow?.name);
    const budget = Number(this.getNodeParameter("runBudgetUsd", itemIndex, 0));
    const steps = Number(this.getNodeParameter("maxSteps", itemIndex, 0));

    const headers = {
      "X-MarginGate-Key": credentials.marginGateKey,
      "X-MarginGate-Run-Id": executionRunId(this),
      "X-MarginGate-Run-Name": name,
      "User-Agent": `n8n-nodes-margingate/${VERSION}`,
    };
    if (budget > 0) headers["X-MarginGate-Run-Budget-Usd"] = String(budget);
    if (steps > 0) headers["X-MarginGate-Run-Max-Steps"] = String(Math.floor(steps));

    return supplyModel(this, {
      type: "openai",
      baseUrl: `${gatewayUrl(credentials)}/v1`,
      apiKey: credentials.providerKey,
      model,
      defaultHeaders: headers,
      useResponsesApi: usesResponsesApi(model, options.api ?? "auto"),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      // Without a limit, each call reserves the model's full output maximum
      // (e.g. 32k tokens), which a small run budget refuses outright.
      maxTokens: options.maxTokens > 0 ? options.maxTokens : DEFAULT_MAX_TOKENS,
      timeout: options.timeout ?? 120000,
      maxRetries: 0, // a refused call (budget, loop) must not be retried
    });
  }
}
exports.LmChatMarginGate = LmChatMarginGate;
exports._test = { agentName, runId, usesResponsesApi };
