// Gemini 3 tool calls carry a thought signature (tool_calls[].extra_content)
// that must come back with the call on the next request, or Google refuses
// the request. LangChain keeps a tool call's id but drops extra_content, so
// the Chat Model's HTTP client remembers it by tool call id from each answer
// and puts it back on the matching tool call of later requests. Other
// providers never send extra_content: their requests are left byte for byte.
//
// n8n supplies a new model for every step of an agent, so what is remembered
// lives here, per execution (its MarginGate run id), not in one model: one
// execution never sees another's. Bounded: the oldest entries go first.

const MAX_REMEMBERED = 2000;
const remembered = new Map<string, unknown>();

/** The memory of one execution: a view of the shared store under its scope. */
export function memoryFor(scope: string): Map<string, unknown> {
	const key = (id: string) => `${scope}\u0000${id}`;
	const view = {
		get size() {
			return remembered.size;
		},
		get: (id: string) => remembered.get(key(id)),
		set(id: string, value: unknown) {
			remembered.delete(key(id));
			remembered.set(key(id), value);
			while (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value as string);
			return view;
		},
	};
	return view as unknown as Map<string, unknown>;
}

type FetchLike = (input: any, init?: any) => Promise<any>;
type ToolCall = { id?: unknown; index?: unknown; extra_content?: unknown };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Records every tool call's extra_content from one answer (a JSON body or SSE data lines). */
export function recordFromCompletion(json: unknown, seen: Map<string, unknown>, ids: Map<number, string> = new Map()): void {
	if (!isObject(json) || !Array.isArray(json.choices)) return;
	for (const choice of json.choices) {
		if (!isObject(choice)) continue;
		const calls = (isObject(choice.message) ? choice.message.tool_calls : isObject(choice.delta) ? choice.delta.tool_calls : undefined) as ToolCall[] | undefined;
		if (!Array.isArray(calls)) continue;
		calls.forEach((call, position) => {
			if (!isObject(call)) return;
			const index = typeof call.index === 'number' ? call.index : position;
			if (typeof call.id === 'string' && call.id) ids.set(index, call.id);
			const id = typeof call.id === 'string' && call.id ? call.id : ids.get(index);
			if (id && isObject(call.extra_content)) seen.set(id, call.extra_content);
		});
	}
}

/** The request body with remembered extra_content put back, or null when nothing changes. */
export function restoreInRequest(body: string, seen: Map<string, unknown>): string | null {
	if (seen.size === 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	if (!isObject(parsed) || !Array.isArray(parsed.messages)) return null;
	let changed = false;
	for (const message of parsed.messages) {
		if (!isObject(message) || !Array.isArray(message.tool_calls)) continue;
		for (const call of message.tool_calls as ToolCall[]) {
			if (!isObject(call) || typeof call.id !== 'string' || call.extra_content !== undefined) continue;
			const extra = seen.get(call.id);
			if (extra !== undefined) {
				call.extra_content = extra;
				changed = true;
			}
		}
	}
	return changed ? JSON.stringify(parsed) : null;
}

/** Reads an SSE body as it passes through, recording tool calls' extra_content. */
function watchStream(body: ReadableStream<Uint8Array>, seen: Map<string, unknown>): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	const ids = new Map<number, string>();
	let buffer = '';
	const scan = (final: boolean) => {
		const lines = buffer.split('\n');
		buffer = final ? '' : (lines.pop() ?? '');
		for (const line of lines) {
			const data = line.startsWith('data:') ? line.slice(5).trim() : '';
			if (!data || data === '[DONE]' || !data.includes('extra_content') && !data.includes('"id"')) continue;
			try {
				recordFromCompletion(JSON.parse(data), seen, ids);
			} catch {
				// not JSON: nothing to record
			}
		}
	};
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				controller.enqueue(chunk);
				buffer += decoder.decode(chunk, { stream: true });
				scan(false);
			},
			flush() {
				buffer += decoder.decode();
				scan(true);
			},
		}),
	);
}

const WRAPPED = Symbol('margingate.carryingFetch');

/** A fetch that carries tool calls' extra_content from answers to later requests. */
export function carryingFetch(inner: FetchLike, seen: Map<string, unknown> = new Map()): FetchLike {
	if ((inner as any)[WRAPPED]) return inner;
	const wrapped: FetchLike = async (input, init) => {
		if (init && typeof init.body === 'string') {
			const restored = restoreInRequest(init.body, seen);
			if (restored !== null) init = { ...init, body: restored };
		}
		const res = await inner(input, init);
		if (!res?.ok || !res.body) return res;
		const type = String(res.headers?.get?.('content-type') ?? '');
		if (type.includes('text/event-stream')) {
			return new Response(watchStream(res.body, seen), { status: res.status, statusText: res.statusText, headers: res.headers });
		}
		if (type.includes('json')) {
			try {
				recordFromCompletion(await res.clone().json(), seen);
			} catch {
				// not a completion: nothing to record
			}
		}
		return res;
	};
	(wrapped as any)[WRAPPED] = true;
	return wrapped;
}

/**
 * Wraps the HTTP client of a LangChain ChatOpenAI: its inner Completions and
 * Responses models, and the configuration it was built from, since
 * withConfig (used by bindTools, so by every agent) builds a new ChatOpenAI
 * from that configuration.
 */
export function carryThoughtSignatures(model: unknown, scope: string): void {
	if (!isObject(model)) return;
	const seen = memoryFor(scope);
	const fields = isObject(model.fields) ? model.fields : isObject(model.lc_kwargs) ? model.lc_kwargs : undefined;
	const configs = [model, model.completions, model.responses]
		.filter((t): t is Record<string, unknown> => isObject(t) && isObject(t.clientConfig) && !t.client)
		.map((t) => t.clientConfig);
	if (fields && isObject(fields.configuration)) configs.push(fields.configuration);
	for (const config of configs as Array<{ fetch?: FetchLike }>) {
		config.fetch = carryingFetch(config.fetch ?? ((input, init) => fetch(input, init)), seen);
	}
}
