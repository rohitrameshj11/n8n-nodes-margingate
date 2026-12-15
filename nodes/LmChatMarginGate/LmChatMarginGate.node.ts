// MarginGate Chat Model for n8n: an OpenAI-compatible chat model that sends
// every call through MarginGate with a run id taken from the n8n execution,
// so run budgets, step limits and the loop breaker apply to each workflow run.
import { supplyModel } from '@n8n/ai-node-sdk';
import {
	NodeConnectionTypes,
	type ILoadOptionsFunctions,
	type INodePropertyOptions,
	type INodeType,
	type INodeTypeDescription,
	type ISupplyDataFunctions,
	type SupplyData,
} from 'n8n-workflow';

import { VERSION, agentName, executionRunId, gatewayUrl, runId } from '../shared';
import { carryThoughtSignatures } from './thoughtSignatures';

const DEFAULT_MAX_TOKENS = 4096;

interface ChatOptions {
	agentName?: string;
	api?: 'auto' | 'responses' | 'chat';
	maxTokens?: number;
	temperature?: number;
	timeout?: number;
}

/** The Responses API serves OpenAI and xAI models; everything else uses Chat Completions. */
export function usesResponsesApi(model: string, choice: string): boolean {
	if (choice === 'responses') return true;
	if (choice === 'chat') return false;
	return /^(gpt-|o\d|grok-|chatgpt-)/.test(model);
}

export class LmChatMarginGate implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'MarginGate Chat Model',
		name: 'lmChatMarginGate',
		icon: { light: 'file:margingate.svg', dark: 'file:margingate.dark.svg' },
		group: ['transform'],
		version: [1],
		subtitle: '={{ $parameter["model"] }}',
		description:
			'Chat model with hard spend limits: every call goes through MarginGate, and each workflow run gets its own budget and loop breaker',
		defaults: { name: 'MarginGate Chat Model' },
		codex: {
			categories: ['AI'],
			subcategories: {
				AI: ['Language Models', 'Root Nodes'],
				'Language Models': ['Chat Models (Recommended)'],
			},
			resources: { primaryDocumentation: [{ url: 'https://margingate.dev/guides/n8n' }] },
		},
		inputs: [],
		outputs: [NodeConnectionTypes.AiLanguageModel],
		outputNames: ['Model'],
		credentials: [{ name: 'marginGateApi', required: true }],
		properties: [
			{
				displayName: 'Model Name or ID',
				name: 'model',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getModels' },
				required: true,
				default: 'gpt-4.1-mini',
				description:
					'Models your MarginGate key may use (OpenAI, Anthropic, Gemini, DeepSeek, xAI, Mistral). Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			},
			{
				displayName: 'Run Budget (USD)',
				name: 'runBudgetUsd',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0, numberPrecision: 4 },
				default: 0,
				description:
					"Most this workflow run may spend on model calls. 0 = the key's default run budget.",
			},
			{
				displayName: 'Max Model Calls per Run',
				name: 'maxSteps',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0 },
				default: 0,
				description: "Stop the run after this many model calls. 0 = the key's default.",
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Agent Name',
						name: 'agentName',
						type: 'string',
						default: '',
						placeholder: 'Defaults to the workflow name',
						description:
							"Name this agent's calls are grouped under in the MarginGate dashboard. If it matches an agent profile, the profile's limits apply.",
					},
					{
						displayName: 'API',
						name: 'api',
						type: 'options',
						default: 'auto',
						options: [
							{ name: 'Auto (Responses API for OpenAI and xAI)', value: 'auto' },
							{ name: 'Chat Completions', value: 'chat' },
							{ name: 'Responses API', value: 'responses' },
						],
					},
					{
						displayName: 'Maximum Number of Tokens',
						name: 'maxTokens',
						type: 'number',
						typeOptions: { minValue: 1 },
						default: 4096,
						description:
							'Most output tokens per call. MarginGate reserves the worst case of each call against your budgets, so a modest limit keeps small run budgets usable.',
					},
					{
						displayName: 'Sampling Temperature',
						name: 'temperature',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 2, numberPrecision: 1 },
						default: 0.7,
					},
					{
						displayName: 'Timeout (Milliseconds)',
						name: 'timeout',
						type: 'number',
						default: 120000,
					},
				],
			},
			// Agent Name was a top-level field up to 0.2.4. n8n drops saved values of
			// fields a node no longer has, so the old one stays, hidden, and is still read.
			{
				displayName: 'Agent Name (Before 0.2.5)',
				name: 'agentName',
				type: 'hidden',
				default: '',
			},
		],
	};

	methods = {
		loadOptions: {
			async getModels(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const credentials = await this.getCredentials('marginGateApi');
				// MarginGate's model list also needs the provider key (it checks one is present).
				const res = (await this.helpers.httpRequestWithAuthentication.call(this, 'marginGateApi', {
					method: 'GET',
					url: `${gatewayUrl(credentials)}/v1/models`,
					headers: { Authorization: `Bearer ${credentials.providerKey}` },
					json: true,
				})) as { data?: Array<{ id: string }> } | undefined;
				return (res?.data ?? [])
					.map((m) => ({ name: m.id, value: m.id }))
					.sort((a, b) => a.name.localeCompare(b.name));
			},
		},
	};

	async supplyData(this: ISupplyDataFunctions, itemIndex: number): Promise<SupplyData> {
		const credentials = await this.getCredentials('marginGateApi');
		const model = this.getNodeParameter('model', itemIndex) as string;
		const options = this.getNodeParameter('options', itemIndex, {}) as ChatOptions;
		const workflow = this.getWorkflow();
		const name = agentName(
			options.agentName || this.getNodeParameter('agentName', itemIndex, '') || workflow?.name,
		);
		const budget = Number(this.getNodeParameter('runBudgetUsd', itemIndex, 0));
		const steps = Number(this.getNodeParameter('maxSteps', itemIndex, 0));

		const run = executionRunId(this);
		const headers: Record<string, string> = {
			'X-MarginGate-Key': String(credentials.marginGateKey),
			'X-MarginGate-Run-Id': run,
			'X-MarginGate-Run-Name': name,
			'User-Agent': `n8n-nodes-margingate/${VERSION}`,
		};
		if (budget > 0) headers['X-MarginGate-Run-Budget-Usd'] = String(budget);
		if (steps > 0) headers['X-MarginGate-Run-Max-Steps'] = String(Math.floor(steps));

		const supplied = supplyModel(this, {
			type: 'openai',
			baseUrl: `${gatewayUrl(credentials)}/v1`,
			apiKey: String(credentials.providerKey),
			model,
			defaultHeaders: headers,
			useResponsesApi: usesResponsesApi(model, options.api ?? 'auto'),
			...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
			// Without a limit, each call reserves the model's full output maximum
			// (e.g. 32k tokens), which a small run budget refuses outright.
			maxTokens: options.maxTokens && options.maxTokens > 0 ? options.maxTokens : DEFAULT_MAX_TOKENS,
			timeout: options.timeout ?? 120000,
			maxRetries: 0, // a refused call (budget, loop) must not be retried
		});
		// Gemini 3 tool calls need their thought signature sent back (see thoughtSignatures.ts).
		carryThoughtSignatures(supplied.response, run);
		return supplied;
	}
}

export const _test = { agentName, runId, usesResponsesApi };
