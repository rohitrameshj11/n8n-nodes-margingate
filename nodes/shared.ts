// Shared by the MarginGate nodes: the run id of an n8n execution (the Chat
// Model sends it with every call; the MarginGate node reads that run's status
// and records its outcomes), the gateway URL and the package version.
import { createHash } from 'node:crypto';
import type { ICredentialDataDecryptedObject, IExecuteFunctions, ISupplyDataFunctions } from 'n8n-workflow';

export const VERSION = '0.2.3';
const RUN_ID_RE = /[^A-Za-z0-9._:-]/g;

type RunContext = Pick<IExecuteFunctions | ISupplyDataFunctions, 'getWorkflow' | 'getExecutionId'> & {
	getInstanceId?: () => string;
};

/** A MarginGate agent name: printable ASCII, 1–128 characters. */
export function agentName(raw: unknown): string {
	const s = String(raw ?? '')
		.replace(/[^ -~]/g, '-')
		.trim()
		.slice(0, 128)
		.trim();
	return s.length ? s : 'n8n-workflow';
}

/**
 * A MarginGate run id: [A-Za-z0-9._:-], 1–128 characters, the same for every
 * call of one execution. Execution ids restart at 1 on a fresh n8n, and an
 * imported workflow keeps its id, so the id also carries a short tag of the
 * n8n instance (a hash: the instance id itself never leaves n8n). Without it,
 * a new install would continue an old run, possibly one already stopped.
 */
export function runId(workflowId: unknown, executionId: unknown, instanceId: unknown): string {
	const clean = (v: unknown) => String(v).replace(RUN_ID_RE, '-');
	const tag = instanceId
		? `-${createHash('sha256').update(String(instanceId)).digest('hex').slice(0, 8)}`
		: '';
	const tail = `-${clean(executionId ?? Date.now())}${tag}`.slice(-80);
	return `n8n-${clean(workflowId ?? 'wf')}`.slice(0, 128 - tail.length) + tail;
}

export function instanceIdOf(ctx: RunContext): string | null {
	try {
		return typeof ctx.getInstanceId === 'function' ? ctx.getInstanceId() : null;
	} catch {
		return null;
	}
}

/** The run id of the execution this node runs in. */
export function executionRunId(ctx: RunContext): string {
	return runId(ctx.getWorkflow()?.id, ctx.getExecutionId(), instanceIdOf(ctx));
}

export function gatewayUrl(credentials: ICredentialDataDecryptedObject): string {
	return String(credentials.url || 'https://api.margingate.dev').replace(/\/+$/, '');
}
