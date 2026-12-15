// MarginGate node for n8n: read where this execution's run stands (spent,
// left of its budget and steps, stopped or open), branch on it, and record
// what the run achieved. Works with the MarginGate Chat Model, which sends
// every model call of the execution under the same run id.
//
// It reads; it never raises a limit. Only the owner can approve more for a
// stopped run (MarginGate dashboard or alert link). The node's key cannot.
import {
	NodeConnectionTypes,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type IHttpRequestMethods,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

import { VERSION, executionRunId, gatewayUrl } from '../shared';

const RUN_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const OUTCOME_RE = /^[a-z0-9_.-]{1,64}$/;

export interface RunStatus extends IDataObject {
	run_id: string;
	found: boolean;
	state: string;
	stopped_reason: string | null;
	spent_usd: number;
	committed_usd: number;
	budget_usd: number | null;
	remaining_usd: number | null;
	calls: number;
	pending_calls: number;
	max_steps: number | null;
	calls_remaining: number | null;
	approvals: number;
}

interface Thresholds {
	minRemainingUsd?: number;
	minCallsRemaining?: number;
	maxSpendUsd?: number;
}

/** Status of a run no call has used yet: nothing spent, nothing stopped. */
export function notStarted(runId: string): RunStatus {
	return {
		run_id: runId,
		found: false,
		state: 'not_started',
		stopped_reason: null,
		spent_usd: 0,
		committed_usd: 0,
		budget_usd: null,
		remaining_usd: null,
		calls: 0,
		pending_calls: 0,
		max_steps: null,
		calls_remaining: null,
		approvals: 0,
	};
}

/**
 * Whether a run has reached the node's thresholds; returns the reasons (empty
 * = within limits). A run with no budget or step limit is only checked
 * against what the node sets.
 */
export function limitReasons(
	s: RunStatus,
	{ minRemainingUsd = 0, minCallsRemaining = 0, maxSpendUsd = 0 }: Thresholds,
): string[] {
	const reasons: string[] = [];
	if (s.state === 'stopped') reasons.push(`stopped: ${s.stopped_reason}`);
	if (s.remaining_usd !== null && s.remaining_usd !== undefined && s.remaining_usd <= minRemainingUsd) {
		reasons.push(`run budget: $${s.remaining_usd} left`);
	}
	if (
		s.calls_remaining !== null &&
		s.calls_remaining !== undefined &&
		s.calls_remaining <= minCallsRemaining
	) {
		reasons.push(`step limit: ${s.calls_remaining} calls left`);
	}
	if (maxSpendUsd > 0 && s.committed_usd >= maxSpendUsd) {
		reasons.push(`spend: $${s.committed_usd} of $${maxSpendUsd}`);
	}
	return reasons;
}

function errorCode(body: unknown): string | null {
	const error = (body as { error?: unknown } | null | undefined)?.error;
	if (typeof error === 'string') return error;
	const code = (error as { code?: unknown } | null | undefined)?.code;
	return typeof code === 'string' ? code : null;
}

export class MarginGate implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'MarginGate',
		name: 'marginGate',
		icon: { light: 'file:margingate.svg', dark: 'file:margingate.dark.svg' },
		group: ['transform'],
		version: [1],
		usableAsTool: true,
		subtitle:
			'={{ { status: "Get run status", check: "Check budget", outcome: "Record outcome" }[$parameter["operation"]] }}',
		description:
			'Read what this workflow run has spent and has left, branch before it spends more, and record what it achieved',
		defaults: { name: 'MarginGate' },
		codex: {
			categories: ['AI', 'Development'],
			// n8n's Add node panel lists a node in the AI category only if it is a
			// "Root Nodes" one; with "Miscellaneous" alone it was hidden from search.
			subcategories: { AI: ['Miscellaneous', 'Root Nodes'] },
			resources: { primaryDocumentation: [{ url: 'https://margingate.dev/guides/n8n' }] },
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: `={{ $parameter["operation"] === "check" ? [{ type: "${NodeConnectionTypes.Main}", displayName: "Within limits" }, { type: "${NodeConnectionTypes.Main}", displayName: "Limit reached" }] : ["${NodeConnectionTypes.Main}"] }}`,
		credentials: [{ name: 'marginGateApi', required: true }],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'status',
				options: [
					{
						name: 'Check Budget',
						value: 'check',
						action: 'Check budget',
						description: "Route items to 'Within limits' or 'Limit reached'",
					},
					{
						name: 'Get Run Status',
						value: 'status',
						action: 'Get run status',
						description: 'Spent, budget and steps left, stopped or open',
					},
					{
						name: 'Record Outcome',
						value: 'outcome',
						action: 'Record outcome',
						description: 'What this run achieved, for cost per outcome',
					},
				],
			},
			{
				displayName: 'Run',
				name: 'runSource',
				type: 'options',
				required: true,
				default: 'execution',
				options: [
					{
						name: 'Run ID',
						value: 'custom',
						description: 'Any run ID your key made calls under',
					},
					{
						name: 'This Execution',
						value: 'execution',
						description: 'The run the MarginGate Chat Model uses in this execution',
					},
				],
			},
			{
				displayName: 'Run ID',
				name: 'runId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: { show: { runSource: ['custom'] } },
				description:
					'The run ID the model calls used: letters, digits, . _ : - (up to 128 characters).',
			},
			{
				displayName: 'Put Result in Field',
				name: 'field',
				type: 'string',
				required: true,
				default: 'marginGate',
				displayOptions: { show: { operation: ['status', 'check'] } },
				description:
					"The run's status is added to each item under this field; the item's own data is kept",
			},
			{
				displayName: 'Limit Reached When Budget Left Is at Most (USD)',
				name: 'minRemainingUsd',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0, numberPrecision: 4 },
				default: 0,
				displayOptions: { show: { operation: ['check'] } },
				description:
					'Only for runs with a run budget. 0 = only when nothing is left. MarginGate refuses a call whose worst-case cost is more than what is left, so a small margin routes items before that happens.',
			},
			{
				displayName: 'Limit Reached When Calls Left Are at Most',
				name: 'minCallsRemaining',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0 },
				default: 0,
				displayOptions: { show: { operation: ['check'] } },
				description: 'Only for runs with a step limit. 0 = only when no call is left.',
			},
			{
				displayName: 'Limit Reached When Run Has Spent (USD)',
				name: 'maxSpendUsd',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0, numberPrecision: 4 },
				default: 0,
				displayOptions: { show: { operation: ['check'] } },
				description:
					'Your own threshold, also for runs without a run budget: spent plus calls in progress. 0 = off. This routes items; it does not stop calls (set a Run Budget on the Chat Model for that).',
			},
			{
				displayName: 'Outcome',
				name: 'outcome',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'lead_qualified',
				displayOptions: { show: { operation: ['outcome'] } },
				description: 'Lowercase letters, digits, _ . - (up to 64 characters).',
			},
			{
				displayName: 'Success',
				name: 'success',
				type: 'boolean',
				required: true,
				default: true,
				displayOptions: { show: { operation: ['outcome'] } },
				description: 'Whether the run achieved the outcome',
			},
			{
				displayName: 'Value (USD)',
				name: 'valueUsd',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0, numberPrecision: 2 },
				default: 0,
				displayOptions: { show: { operation: ['outcome'] } },
				description: 'What the outcome was worth. 0 = not reported.',
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { operation: ['outcome'] } },
				options: [
					{
						displayName: 'External ID',
						name: 'externalId',
						type: 'string',
						default: '',
						description:
							'E.g. a ticket or order number: the same outcome is recorded once per run and external ID.',
					},
				],
			},
			// External ID was a top-level field up to 0.2.4: kept, hidden, so saved
			// workflows still send it (n8n drops values of fields a node no longer has).
			{
				displayName: 'External ID (Before 0.2.5)',
				name: 'externalId',
				type: 'hidden',
				default: '',
				displayOptions: { show: { operation: ['outcome'] } },
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const operation = this.getNodeParameter('operation', 0) as string;
		const credentials = await this.getCredentials('marginGateApi');
		const base = gatewayUrl(credentials);
		// The credential attaches the MarginGate key; the provider key is not sent.
		const headers = { 'User-Agent': `n8n-nodes-margingate/${VERSION}` };

		const runIdFor = (i: number): string => {
			if (this.getNodeParameter('runSource', i) === 'execution') return executionRunId(this);
			const id = String(this.getNodeParameter('runId', i) ?? '').trim();
			if (!RUN_KEY_RE.test(id)) {
				throw new NodeOperationError(this.getNode(), `Invalid run id "${id}"`, { itemIndex: i });
			}
			return id;
		};

		const request = async (method: IHttpRequestMethods, path: string, body?: IDataObject) => {
			const res = (await this.helpers.httpRequestWithAuthentication.call(this, 'marginGateApi', {
				method,
				url: `${base}${path}`,
				headers,
				body,
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
				timeout: 15000,
			})) as { statusCode: number; body: unknown };
			return { status: res.statusCode, body: res.body };
		};

		// One read per run id per node run: every item of the execution shares it.
		const statuses = new Map<string, RunStatus>();
		const statusOf = async (runId: string, i: number): Promise<RunStatus> => {
			if (!statuses.has(runId)) {
				const { status, body } = await request('GET', `/v1/runs/${encodeURIComponent(runId)}`);
				if (status === 404 && errorCode(body) === 'RUN_NOT_FOUND') {
					statuses.set(runId, notStarted(runId));
				} else if (status === 200) {
					statuses.set(runId, { ...(body as RunStatus), found: true });
				} else {
					throw new NodeOperationError(
						this.getNode(),
						`${status} ${errorCode(body) ?? 'MARGINGATE_ERROR'}`,
						{ itemIndex: i },
					);
				}
			}
			return statuses.get(runId) as RunStatus;
		};

		const within: INodeExecutionData[] = [];
		const reached: INodeExecutionData[] = [];
		for (let i = 0; i < items.length; i++) {
			try {
				const runId = runIdFor(i);
				if (operation === 'outcome') {
					const outcome = String(this.getNodeParameter('outcome', i) ?? '')
						.trim()
						.toLowerCase();
					if (!OUTCOME_RE.test(outcome)) {
						throw new NodeOperationError(
							this.getNode(),
							`Invalid outcome "${outcome}": lowercase letters, digits, _ . - (up to 64)`,
							{ itemIndex: i },
						);
					}
					const value = Number(this.getNodeParameter('valueUsd', i, 0));
					const additional = this.getNodeParameter('additionalFields', i, {}) as { externalId?: string };
					const externalId = String(
						additional.externalId || this.getNodeParameter('externalId', i, '') || '',
					).trim();
					const { status, body } = await request(
						'POST',
						`/v1/runs/${encodeURIComponent(runId)}/outcome`,
						{
							outcome,
							success: this.getNodeParameter('success', i, true) as boolean,
							...(value > 0 ? { value_usd: value } : {}),
							...(externalId ? { external_id: externalId } : {}),
						},
					);
					if (status !== 200 && status !== 201) {
						const code = errorCode(body) ?? 'MARGINGATE_ERROR';
						const hint =
							code === 'RUN_NOT_FOUND'
								? ': no model call has used this run yet (record outcomes after the MarginGate Chat Model ran)'
								: '';
						throw new NodeOperationError(this.getNode(), `${status} ${code}${hint}`, {
							itemIndex: i,
						});
					}
					within.push({
						json: { ...items[i].json, marginGateOutcome: body as IDataObject },
						pairedItem: { item: i },
					});
					continue;
				}

				const s = await statusOf(runId, i);
				const field = String(this.getNodeParameter('field', i, 'marginGate') || 'marginGate');
				if (operation === 'status') {
					within.push({ json: { ...items[i].json, [field]: s }, pairedItem: { item: i } });
				} else {
					const reasons = limitReasons(s, {
						minRemainingUsd: Number(this.getNodeParameter('minRemainingUsd', i, 0)),
						minCallsRemaining: Number(this.getNodeParameter('minCallsRemaining', i, 0)),
						maxSpendUsd: Number(this.getNodeParameter('maxSpendUsd', i, 0)),
					});
					const out: INodeExecutionData = {
						json: { ...items[i].json, [field]: { ...s, limit_reached: reasons.length > 0, reasons } },
						pairedItem: { item: i },
					};
					(reasons.length ? reached : within).push(out);
				}
			} catch (error) {
				if (this.continueOnFail()) {
					within.push({
						json: { ...items[i].json, error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}
		return operation === 'check' ? [within, reached] : [within];
	}
}

export const _test = { limitReasons, notStarted };
