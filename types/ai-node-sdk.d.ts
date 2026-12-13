// Types for the one function these nodes use from @n8n/ai-node-sdk, which n8n
// provides at runtime (peer dependency, not installed for the build: .npmrc).
// Mirrors supplyModel(ctx, { type: 'openai', ... }) in @n8n/ai-utilities.
declare module '@n8n/ai-node-sdk' {
	import type { ISupplyDataFunctions, SupplyData } from 'n8n-workflow';

	export interface OpenAiModel {
		type: 'openai';
		baseUrl: string;
		model: string;
		apiKey: string;
		defaultHeaders?: Record<string, string>;
		useResponsesApi?: boolean;
		temperature?: number;
		maxTokens?: number;
		timeout?: number;
		maxRetries?: number;
	}

	export function supplyModel(ctx: ISupplyDataFunctions, model: OpenAiModel): SupplyData;
}
