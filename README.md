# n8n-nodes-margingate

**MarginGate Chat Model** for n8n: every model call in your workflow goes through
[MarginGate](https://margingate.dev), which checks your budgets *before* the call is sent.

Each workflow execution becomes one MarginGate **run**, so you also get:

- a **run budget**: the most one execution may spend on model calls;
- a **step limit**: the most model calls one execution may make;
- the **loop breaker**: an agent repeating the same tool call with the same result is stopped;
- cost per workflow on the MarginGate dashboard (Agents → All calls by agent).

You keep your own provider key and pay your provider directly. MarginGate never stores it.

## Install

Self-hosted n8n: Settings → Community Nodes → Install → `n8n-nodes-margingate`.

n8n Cloud installs only community nodes n8n has verified, and this one is not verified yet.
On n8n Cloud, use n8n's built-in OpenAI or Anthropic credential with MarginGate as the base URL
([guide](https://margingate.dev/guides/n8n)): key budgets apply, run budgets and the loop breaker do not.

## Use

1. Create a **MarginGate API** credential: your MarginGate key (`mg_live_…`, from
   app.margingate.dev → API keys) and your own OpenAI, Anthropic, Gemini, DeepSeek, xAI or Mistral key.
2. Add **MarginGate Chat Model** to an AI Agent or Basic LLM Chain and pick a model.
3. Optional: set **Run Budget (USD)** and **Max Model Calls per Run**. Leave them at 0 to use
   your key's defaults.

Calls refused by a limit fail the node with MarginGate's code (for example
`RUN_BUDGET_EXHAUSTED` or `RUN_LOOP_DETECTED`) and are not retried.

## MarginGate node: run status, budget checks, outcomes (0.2.0)

A second node, **MarginGate**, works on the run the Chat Model uses in the same execution:

- **Get Run Status** adds the run's status to each item (under `marginGate`): `state`
  (`open`, `stopped`, or `not_started` before the first model call), `stopped_reason`,
  `spent_usd` (settled, exact), `committed_usd` (spent plus calls in progress),
  `budget_usd`, `remaining_usd`, `calls`, `max_steps`, `calls_remaining`, `approvals`.
- **Check Budget** routes items to **Within limits** or **Limit reached**: reached when the run
  is stopped, has no calls left, has at most the margin you set of its run budget left, or has
  spent your own threshold. Use it in a loop to stop cleanly before MarginGate refuses a call: the
  calls check is exact; for money, set the margin to at least one call's worst case.
- **Record Outcome** records what the run achieved (`lead_qualified`, `ticket_resolved`, ...),
  optionally with its value, for cost per outcome on the dashboard.

The node only reads and records. It cannot raise a limit or reopen a stopped run: only the
key's owner can approve more, from the MarginGate dashboard or the alert's link. After an
approval, the same execution can retry: its calls go on in the same run.

The run is per execution: a sub-workflow (Execute Workflow node) is its own execution and
its own run.

When testing in the editor, use **Execute workflow**. **Execute step** on the MarginGate node
alone starts a new execution that reuses the earlier nodes' output without calling the model
again, so it reads a different run: Get Run Status shows `not_started` and Record Outcome
fails with `RUN_NOT_FOUND`.

## Templates

In `templates/` (import into n8n, then pick your MarginGate credential in each MarginGate node):

- **process-until-limit.json**: scores a list of leads one by one and stops at the run's limit,
  before any call is refused; records an outcome per lead.
- **approve-and-retry.json**: when MarginGate stops the run, waits for the owner's approval
  (10 minutes), then retries the step in the same run; otherwise ends on "Not approved".

Both are run end to end in a real n8n against MarginGate before each release.

## Models

OpenAI, Anthropic (Claude), Google (Gemini), DeepSeek, xAI (Grok) and Mistral models your key allows, with the
matching provider key in the credential (one credential per provider). OpenAI and xAI models use
the Responses API by default; change it under Options → API. Claude goes through MarginGate's
Chat Completions endpoint, which sends it to Anthropic's OpenAI-compatible API: leave Sampling
Temperature unset (current Claude models refuse most values), and Claude's thinking is not
returned. Gemini goes to Google's OpenAI-compatible API the same way; its thinking is billed as
output, and the node sends each tool call's thought signature back to Gemini, as Gemini 3 requires
for AI Agents with tools (node 0.2.5 and later).

## Changes in 0.2.5

- AI Agents with tools work on Gemini 3 (its thought signatures are sent back).
- **Agent Name** (Chat Model) is now under Options, and **External ID** (Record Outcome) under
  Additional Fields. Values saved with an earlier version still apply; one set in the new place wins.
- Icons for n8n's light and dark themes.

## Development

The nodes and the credential are TypeScript (`nodes/`, `credentials/`), compiled to `dist/`,
which is what n8n loads and what npm publishes.

```
npm ci
npm test        # builds dist/, then runs the unit tests
```

Releases are published from GitHub Actions with npm provenance (`.github/workflows/publish.yml`).
