import { SpanStatusCode, SpanKind } from '@opentelemetry/api';
import { WorkerEntrypoint, DurableObject, RpcTarget } from 'cloudflare:workers';

// -----------------------------------------------------------------------------
// JSRPC demo
// -----------------------------------------------------------------------------
// The point of this file is to show what JSRPC looks like in tail-stream
// traces, both:
//
//   1. worker-to-worker  (via ctx.exports.Calculator)
//   2. worker-to-DO      (via ctx.exports.Counter)
//
// Both entrypoints expose a "factory" JSRPC method (`session` / `forName`)
// that returns an `RpcTarget`. The default fetch handler then calls a
// method on that returned target. That second hop is itself an RPC call,
// so each example should produce a trace with TWO nested JSRPC spans
// crossing the worker (or DO) boundary.
//
// We intentionally do NOT add manual ctx.tracing.enterSpan calls — the
// runtime already emits jsRpcCall spans (which we prettify in the tail
// converter using the jsrpc.* attributes) plus the onset span for each
// entrypoint/DO invocation. That's enough for the trace to tell the
// whole story without app code being aware of tracing at all.
// -----------------------------------------------------------------------------

// --- Worker-to-worker example -------------------------------------------------

class CalculatorSession extends RpcTarget {
	#total: number;

	constructor(initial: number) {
		super();
		this.#total = initial;
	}

	add(n: number): number {
		this.#total += n;
		return this.#total;
	}

	multiply(n: number): number {
		this.#total *= n;
		return this.#total;
	}

	get total(): number {
		return this.#total;
	}
}

export class Calculator extends WorkerEntrypoint<Env> {
	// JSRPC method (worker entrypoint) that returns an RpcTarget. The
	// returned object's methods are themselves invoked over JSRPC by
	// the caller.
	session(initial: number): CalculatorSession {
		return new CalculatorSession(initial);
	}
}

// --- Worker-to-DurableObject example -----------------------------------------

class CounterHandle extends RpcTarget {
	#name: string;
	#storage: DurableObjectStorage;

	constructor(name: string, storage: DurableObjectStorage) {
		super();
		this.#name = name;
		this.#storage = storage;
	}

	async increment(by = 1): Promise<number> {
		const key = `count:${this.#name}`;
		const current = (await this.#storage.get<number>(key)) ?? 0;
		const next = current + by;
		await this.#storage.put(key, next);
		return next;
	}

	async value(): Promise<number> {
		return (await this.#storage.get<number>(`count:${this.#name}`)) ?? 0;
	}
}

export class Counter extends DurableObject<Env> {
	// JSRPC method (durable object) that returns an RpcTarget. As above,
	// the caller will then make a *second* RPC call on the returned
	// handle, which is what makes the worker-to-DO trace interesting.
	forName(name: string): CounterHandle {
		return new CounterHandle(name, this.ctx.storage);
	}
}

// -----------------------------------------------------------------------------
// Default handler: runs both JSRPC examples back-to-back via ctx.exports.
// -----------------------------------------------------------------------------

export default {
	async fetch(_request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
		// Worker-to-worker JSRPC.
		// Hop 1: call a method on the WorkerEntrypoint -> returns an RpcTarget.
		// Hop 2: call a method on that returned RpcTarget.
		const session = await ctx.exports.Calculator.session(10);
		const calcTotal = await session.add(5);

		// Worker-to-DurableObject JSRPC.
		// Hop 1: call a method on the DO -> returns an RpcTarget.
		// Hop 2: call a method on that returned RpcTarget.
		const stub = ctx.exports.Counter.getByName('demo');
		// const handle = await stub.forName('demo');
		const counterTotal = await stub.forName('demo').increment(1);

		return Response.json({ calcTotal, counterTotal });
	},

	// -------------------------------------------------------------------------
	// Tail-stream OTEL bridge (unchanged from before — this is what actually
	// turns the runtime's tracing events into OTLP traces that show up in
	// Jaeger).
	// -------------------------------------------------------------------------

	async tail(events) {
		console.log(JSON.stringify(events));
	},

	tailStream(initialOnset: TailStream.TailEvent, env: Env, ctx: ExecutionContext): TailStream.TailEventHandlerType {
		// One tailStream invocation == one upstream invocation. Each parent
		// fetch / WorkerEntrypoint / DurableObject invocation gets its own
		// tail-consumer invocation here, with its own converter.
		//
		// We pass `ctx` in so the converter can register the outbound OTLP
		// export with ctx.waitUntil — without this, fast upstream invocations
		// (e.g. a JSRPC entrypoint method that returns immediately) close
		// their tail-consumer worker before the fetch to Jaeger completes,
		// and the export gets cancelled mid-flight. That's why traces show
		// up only partially and non-deterministically.
		const converter = new CloudflareToOtelConverter(env.OTEL_ENDPOINT, ctx);

		// Handle the initial onset event immediately
		converter.handleEvent(initialOnset);

		return (event: TailStream.TailEvent) => {
			converter.handleEvent(event);
		};
	},
} satisfies ExportedHandler<Env>;


// =============================================================================
// Tail-stream -> OTEL converter
// =============================================================================

interface OtelSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	operationName: string;
	startTime: number;
	endTime?: number;
	tags: Record<string, any>;
	events: Array<{ timestamp: number; name: string; attributes: Record<string, any> }>;
	logs: Array<{ timestamp: number; fields: Record<string, any> }>; // Keep logs for actual console.log
	status?: { code: SpanStatusCode; message?: string };
}

// One bucket per invocation. The runtime emits events from many concurrent
// invocations through the same streaming tail consumer (parent worker,
// callee worker, durable object, ...). We MUST keep them separate, otherwise
// flushing one invocation's outcome will export half-finished spans from
// the others.
interface InvocationState {
	onsetSpanId: string;
	// service.name to put on the OTel resource for this invocation.
	// Format: "<scriptName>:<entrypointName>" if both are present, else
	// whichever one is, else a generic fallback. Computed once on Onset
	// because that's the only event that carries scriptName/entrypoint.
	serviceName: string;
	scriptVersion: string;
	spans: Map<string, OtelSpan>;
	// Maps the runtime's per-invocation span id (small numeric strings like
	// "1", "2", ... plus this invocation's own onset id) to the canonical
	// 64-bit hex id we put into the OTLP payload. Populated as each Onset /
	// SpanOpen event is processed. Within-invocation parent refs
	// (spanContext.spanId) resolve via this map.
	smallIdToCanonical: Map<string, string>;
}

class CloudflareToOtelConverter {
	private invocations: Map<string, InvocationState> = new Map();
	private otelEndpoint: string;
	private ctx?: ExecutionContext;

	constructor(otelEndpoint: string = 'http://localhost:4318/v1/traces', ctx?: ExecutionContext) {
		this.otelEndpoint = otelEndpoint;
		this.ctx = ctx;
	}

	handleEvent(event: TailStream.TailEvent<TailStream.EventType>) {

		switch (event.event.type) {
			case 'onset':
				this.handleOnset(event as TailStream.TailEvent<TailStream.Onset>);
				break;
			case 'spanOpen':
				this.handleSpanOpen(event as TailStream.TailEvent<TailStream.SpanOpen>);
				break;
			case 'attributes':
				this.handleAttributes(event as TailStream.TailEvent<TailStream.Attributes>);
				break;
			case 'log':
				this.handleLog(event as TailStream.TailEvent<TailStream.Log>);
				break;
			case 'spanClose':
				this.handleSpanClose(event as TailStream.TailEvent<TailStream.SpanClose>);
				break;
			case 'outcome':
				this.handleOutcome(event as TailStream.TailEvent<TailStream.Outcome>);
				break;
			case 'exception':
				this.handleException(event as TailStream.TailEvent<TailStream.Exception>);
				break;
			case 'return':
				this.handleReturn(event as TailStream.TailEvent<TailStream.Return>);
				break;
			case 'diagnosticChannel':
				this.handleDiagnosticChannel(event as TailStream.TailEvent<TailStream.DiagnosticChannelEvent>);
				break;
		}
	}

	// Look up the invocation bucket for an event. Created lazily on Onset.
	private getInvocation(invocationId: string): InvocationState | undefined {
		return this.invocations.get(invocationId);
	}

	// Find a span by the RUNTIME id the tail-stream events use to refer to
	// it. This handles the runtime-id -> canonical-id translation via the
	// invocation's smallIdToCanonical map. Returns undefined if either the
	// invocation or the span isn't tracked yet.
	private getSpan(invocationId: string, runtimeSpanId: string | undefined): OtelSpan | undefined {
		if (!runtimeSpanId) return undefined;
		const state = this.invocations.get(invocationId);
		if (!state) return undefined;
		const canonical = state.smallIdToCanonical.get(runtimeSpanId);
		if (!canonical) return undefined;
		return state.spans.get(canonical);
	}

	// Resolve a runtime span id (as carried in spanContext.spanId) to the
	// canonical id we previously emitted for it. Always within the SAME
	// invocation — the runtime hands us per-invocation-local small ids and
	// our smallIdToCanonical map is keyed by exactly those.
	private resolveCanonical(state: InvocationState, runtimeSpanId: string): string | undefined {
		return state.smallIdToCanonical.get(runtimeSpanId);
	}

	// ID translation strategy:
	// -------------------------
	// The runtime emits span ids with two very different shapes:
	//
	//   1. Onset.spanId — a real, globally-unique 64-bit hex id.
	//   2. SpanOpen.spanId — a per-invocation-local small integer ("1",
	//      "2", "3", ...) that's only unique inside its own invocation.
	//
	// Across the parent fetch / Calculator entrypoint / Counter DO of a
	// single trace, the small ids COLLIDE — each invocation's first
	// SpanOpen has id "1", etc. If we emit those raw, Jaeger keys spans
	// globally by (traceId, spanId) and silently drops duplicates, so we
	// end up with the "partial trace" symptom: only the first-arriving
	// span per colliding id is rendered.
	//
	// We therefore canonicalize. Two functions, used for two purposes:
	//
	//   crossRefId(traceId, smallId)
	//     The id space for spans that get cross-referenced from a child
	//     invocation's Onset.parentSpanId. The parent and child are
	//     processed by separate tailStream invocations with no shared
	//     state, so the function must be a pure function of inputs both
	//     sides have. (traceId, smallId) is all we get.
	//
	//   internalId(onsetSpanId, smallId)
	//     The id space for spans that are NOT referenced cross-invocation.
	//     Mixing in the invocation's own onset spanId (a real random
	//     64-bit id) means small id 1 in invocation A doesn't collide
	//     with small id 1 in invocation B.
	//
	// At SpanOpen time we don't know whether the new span will be
	// cross-referenced. Empirically only certain runtime-emitted span
	// names sit on the JSRPC boundary and act as the parent of a child
	// invocation: `jsRpcSession` and `durable_object_subrequest`. Those
	// get crossRefId; everything else gets internalId.
	//
	// If the runtime adds more boundary-wrapping spans in the future, add
	// their names to CROSS_REF_SPAN_NAMES below. Getting this list wrong
	// only breaks cross-invocation linking; intra-invocation parent links
	// still work because we look them up in smallIdToCanonical regardless
	// of which scheme produced the id.
	private static readonly CROSS_REF_SPAN_NAMES = new Set([
		'jsRpcSession',
		'durable_object_subrequest',
	]);

	private crossRefId(traceId: string, runtimeSpanId: string): string {
		return this.mixHex(traceId, runtimeSpanId);
	}

	private internalId(onsetSpanId: string, runtimeSpanId: string): string {
		return this.mixHex(onsetSpanId, runtimeSpanId);
	}

	// XOR-mix two hex strings down to a 64-bit hex string.
	private mixHex(keyHex: string, valHex: string): string {
		const mask = (1n << 64n) - 1n;
		const a = BigInt('0x' + valHex) & mask;
		const b = BigInt('0x' + keyHex.slice(-16)) & mask;
		return (a ^ b).toString(16).padStart(16, '0');
	}

	private handleOnset(event: TailStream.TailEvent<TailStream.Onset>) {
		const { event: onset, spanContext, timestamp, invocationId } = event;

		// Per the spec: for Onset events, spanContext.spanId is the PARENT
		// (the span in the calling invocation that initiated this one).
		// onset.spanId is the new span being opened by this onset.
		//
		// The onset's own id is already a real 64-bit unique id — pass it
		// through unchanged.
		//
		// The parent id, when present, is a small id from the CALLER's
		// invocation. The caller's converter emitted that span using
		// crossRefId (because boundary-wrapping spans like jsRpcSession
		// are in CROSS_REF_SPAN_NAMES). We compute the same crossRefId
		// here so the parent link points at the right span in Jaeger.
		const canonicalSpanId = onset.spanId;
		const canonicalParentId = spanContext.spanId
			? this.crossRefId(spanContext.traceId, spanContext.spanId)
			: undefined;

		const span: OtelSpan = {
			traceId: spanContext.traceId,
			spanId: canonicalSpanId,
			parentSpanId: canonicalParentId,
			operationName: this.getOperationName(onset.info),
			startTime: timestamp.getTime() * 1000000,
			tags: this.extractTags(onset),
			events: [],
			logs: []
		};

		const state: InvocationState = {
			onsetSpanId: canonicalSpanId,
			serviceName: this.buildServiceName(onset),
			scriptVersion: onset.scriptVersion?.id || 'unknown',
			spans: new Map(),
			smallIdToCanonical: new Map(),
		};
		// Make the onset's own id resolvable as a parent reference: future
		// SpanOpens within this invocation may have spanContext.spanId
		// equal to onset.spanId.
		state.smallIdToCanonical.set(onset.spanId, canonicalSpanId);
		state.spans.set(canonicalSpanId, span);
		this.invocations.set(invocationId, state);
	}

	// service.name = "<scriptName>:<entrypointName>" when both are available
	// (e.g. "stw-local-dev:Calculator"), otherwise whichever side we have.
	// In Jaeger this becomes the per-trace "service" facet, which is what
	// makes worker-to-worker / worker-to-DO traces readable.
	private buildServiceName(onset: TailStream.Onset): string {
		const script = onset.scriptName;
		const entrypoint = onset.entrypoint;
		if (script && entrypoint) return `${script}:${entrypoint}`;
		if (script) return script;
		if (entrypoint) return entrypoint;
		return 'cloudflare-worker';
	}

	private handleSpanOpen(event: TailStream.TailEvent<TailStream.SpanOpen>) {
		const { event: spanOpen, spanContext, timestamp, invocationId } = event;
		const state = this.getInvocation(invocationId);
		if (!state) return;

		// Per the spec: for SpanOpen events, spanContext.spanId is the PARENT
		// (the span this new span is being opened inside of). spanOpen.spanId
		// is the new child span (small per-invocation id).
		//
		// Pick the canonical id namespace based on whether this span will
		// likely be cross-referenced from a child invocation. See the long
		// comment above CROSS_REF_SPAN_NAMES.
		const willBeCrossReferenced = CloudflareToOtelConverter.CROSS_REF_SPAN_NAMES.has(spanOpen.name);
		const canonicalSpanId = willBeCrossReferenced
			? this.crossRefId(spanContext.traceId, spanOpen.spanId)
			: this.internalId(state.onsetSpanId, spanOpen.spanId);

		// Record the mapping so within-invocation children can find us.
		state.smallIdToCanonical.set(spanOpen.spanId, canonicalSpanId);

		// Parent ref: look up in this invocation's map. SpanOpen events
		// arrive in causal order (a span is always opened after its parent)
		// so the parent's canonical id is already registered.
		const canonicalParentId = spanContext.spanId
			? this.resolveCanonical(state, spanContext.spanId)
			: undefined;

		const span: OtelSpan = {
			traceId: spanContext.traceId,
			spanId: canonicalSpanId,
			parentSpanId: canonicalParentId,
			operationName: spanOpen.name,
			startTime: timestamp.getTime() * 1000000,
			tags: spanOpen.info ? this.extractSpanInfo(spanOpen.info) : {},
			events: [],
			logs: []
		};

		state.spans.set(canonicalSpanId, span);
	}

	private handleAttributes(event: TailStream.TailEvent<TailStream.Attributes>) {
		const { event: attributes, spanContext, invocationId } = event;
		// For non-onset/non-spanOpen events, spanContext.spanId IS the span
		// the event is happening in. Trust it; never guess.
		const span = this.getSpan(invocationId, spanContext.spanId);
		if (!span) return;

		if (attributes.info && Array.isArray(attributes.info)) {
			for (const attr of attributes.info) {
				span.tags[attr.name] = attr.value;
			}
		}
	}

	private handleLog(event: TailStream.TailEvent<TailStream.Log>) {
		const { event: log, spanContext, timestamp, invocationId } = event;
		const span = this.getSpan(invocationId, spanContext.spanId);
		if (!span) return;

		span.logs.push({
			timestamp: timestamp.getTime() * 1000000,
			fields: {
				level: log.level,
				message: Array.isArray(log.message) ? log.message.join(' ') : log.message
			}
		});
	}

	private handleSpanClose(event: TailStream.TailEvent<TailStream.SpanClose>) {
		const { timestamp, spanContext, invocationId } = event;
		// For SpanClose, spanContext.spanId IS the span being closed.
		const span = this.getSpan(invocationId, spanContext.spanId);
		if (!span) return;

		span.endTime = timestamp.getTime() * 1000000;
		span.status = {
			code: event.event.outcome === 'ok' ? SpanStatusCode.OK : SpanStatusCode.ERROR,
			message: event.event.outcome
		};
	}

	private handleException(event: TailStream.TailEvent<TailStream.Exception>) {
		const { event: exception, spanContext, timestamp, invocationId } = event;
		const span = this.getSpan(invocationId, spanContext.spanId);
		if (!span) return;

		span.logs.push({
			timestamp: timestamp.getTime() * 1000000,
			fields: {
				level: 'error',
				'exception.type': exception.name,
				'exception.message': exception.message,
				'exception.stacktrace': exception.stack || ''
			}
		});

		span.status = {
			code: SpanStatusCode.ERROR,
			message: exception.message
		};
	}

	private handleReturn(event: TailStream.TailEvent<TailStream.Return>) {
		const { event: returnEvent, spanContext, timestamp, invocationId } = event;
		// Return is emitted under whichever span was active when the handler
		// returned. spanContext.spanId tells us exactly which one — typically
		// the invocation's onset span.
		const span = this.getSpan(invocationId, spanContext.spanId);
		if (!span) return;

		span.events.push({
			timestamp: timestamp.getTime() * 1000000,
			name: 'handler.return',
			attributes: {
				'event.description': 'Worker handler returned response',
				'execution.phase': 'handler_complete',
				'note': 'Worker may continue executing ctx.waitUntil promises and streaming responses'
			}
		});

		if (returnEvent.info?.type === 'fetch') {
			span.tags['http.response.status_code'] = returnEvent.info.statusCode;
			span.events.push({
				timestamp: timestamp.getTime() * 1000000,
				name: 'response.sent',
				attributes: {
					'http.response.status_code': returnEvent.info.statusCode.toString(),
					'response.type': 'fetch'
				}
			});
		}
	}

	private handleDiagnosticChannel(event: TailStream.TailEvent<TailStream.DiagnosticChannelEvent>) {
		const { event: diagnostic, spanContext, timestamp, invocationId } = event;
		const span = this.getSpan(invocationId, spanContext.spanId);
		if (!span) return;

		span.logs.push({
			timestamp: timestamp.getTime() * 1000000,
			fields: {
				level: 'debug',
				'diagnostic.channel': diagnostic.channel,
				'diagnostic.message': typeof diagnostic.message === 'string' ? diagnostic.message : JSON.stringify(diagnostic.message)
			}
		});
	}

	private handleOutcome(event: TailStream.TailEvent<TailStream.Outcome>) {
		const { event: outcome, spanContext, timestamp, invocationId } = event;
		const state = this.getInvocation(invocationId);
		if (!state) return;

		// Per the spec: for Outcome, spanContext.spanId is the span id of
		// the opening Onset event for this invocation. Use it directly.
		const onsetSpan = this.getSpan(invocationId, spanContext.spanId)
			?? state.spans.get(state.onsetSpanId);

		if (onsetSpan) {
			onsetSpan.endTime = timestamp.getTime() * 1000000;
			onsetSpan.status = {
				code: outcome.outcome === 'ok' ? SpanStatusCode.OK : SpanStatusCode.ERROR,
				message: outcome.outcome
			};
			onsetSpan.tags['cpu.time.ms'] = outcome.cpuTime;
			onsetSpan.tags['wall.time.ms'] = outcome.wallTime;
		}

		// Rewrite jsRpcCall spans into something readable now that all the
		// `jsrpc.*` attribute events have been delivered. Doing this at
		// flush time means we don't have to care about the order in which
		// spanOpen / attributes events arrived.
		for (const span of state.spans.values()) {
			this.maybeRenameJsRpcCall(span);
		}

		// Flush ONLY this invocation; leave other invocations alone — they
		// will flush themselves when their own outcome arrives.
		const spans = Array.from(state.spans.values());
		const { serviceName, scriptVersion } = state;
		this.invocations.delete(invocationId);

		// CRITICAL: register the export with ctx.waitUntil. The Outcome event
		// is the last event we receive for this invocation, and as soon as
		// the event-handler callback returns, the runtime is free to tear
		// down our isolate. Without waitUntil the fetch() to Jaeger gets
		// cancelled mid-flight — silently — producing partial traces that
		// are racy and very confusing to debug.
		const exportPromise = this.sendToOtel(spans, serviceName, scriptVersion);
		if (this.ctx) {
			this.ctx.waitUntil(exportPromise);
		} else {
			void exportPromise;
		}
	}

	// The runtime opens jsRpcCall spans with a generic name and then attaches
	// `jsrpc.operation` / `jsrpc.method` / `jsrpc.target_kind` attributes via
	// later `attributes` events. Once we have those, build a readable name:
	//   "RPC call: session [entrypoint]"
	//   "RPC getProperty: total [stub]"
	private maybeRenameJsRpcCall(span: OtelSpan): void {
		const method = span.tags['jsrpc.method'];
		if (typeof method !== 'string' || method.length === 0) return;

		const operation = span.tags['jsrpc.operation'];
		const targetKind = span.tags['jsrpc.target_kind'];

		const op = typeof operation === 'string' && operation.length > 0
			? operation
			: 'call';
		const head = `RPC ${op}: ${method}`;
		span.operationName = typeof targetKind === 'string' && targetKind.length > 0
			? `${head} [${targetKind}]`
			: head;
	}

	private getOperationName(info: TailStream.Onset['info']): string {
		switch (info.type) {
			case 'fetch':
				return `${info.method} ${info.url}`;
			case 'scheduled':
				return `scheduled:${info.cron}`;
			case 'queue':
				return `queue:${info.queueName}`;
			case 'email':
				return `email:${info.mailFrom}`;
			case 'jsrpc':
				return `jsRpcSession`;
			case 'alarm':
				return 'alarm';
			case 'custom':
				return 'custom';
			case 'trace':
				return 'trace';
			case 'hibernatableWebSocket':
				return `websocket:${info.info.type}`;
			default:
				return 'unknown';
		}
	}

	private extractTags(onset: TailStream.Onset): Record<string, any> {
		// service.name / service.version are emitted as OTel resource
		// attributes (see convertToOtelFormat), so we don't repeat them
		// on every span here.
		const tags: Record<string, any> = {
			'execution.model': onset.executionModel,
		};

		if (onset.dispatchNamespace) {
			tags['dispatch.namespace'] = onset.dispatchNamespace;
		}
		if (onset.entrypoint) {
			tags['entrypoint'] = onset.entrypoint;
		}
		if (onset.scriptName) {
			tags['script.name'] = onset.scriptName;
		}
		if (onset.scriptTags) {
			tags['script.tags'] = onset.scriptTags.join(',');
		}

		// Add event-specific tags
		const info = onset.info;
		if (info.type === 'fetch') {
			tags['http.method'] = info.method;
			tags['http.url'] = info.url;
			if (info.cfJson) {
				tags['cf.properties'] = JSON.stringify(info.cfJson);
			}
		} else if (info.type === 'scheduled') {
			tags['cron.expression'] = info.cron;
			tags['scheduled.time'] = info.scheduledTime.toISOString();
		} else if (info.type === 'queue') {
			tags['queue.name'] = info.queueName;
			tags['queue.batch_size'] = info.batchSize;
		}

		// Add attributes (check if attributes exists and is iterable)
		if (onset.attributes && Array.isArray(onset.attributes)) {
			for (const attr of onset.attributes) {
				tags[attr.name] = attr.value;
			}
		}

		return tags;
	}

	private extractSpanInfo(info: TailStream.SpanOpen['info']): Record<string, any> {
		if (!info) return {};

		if ('type' in info && info.type === 'fetch') {
			return {
				'http.method': info.method,
				'http.url': info.url
			};
		} else if ('type' in info && info.type === 'attributes') {
			const tags: Record<string, any> = {};
			if (info.info && Array.isArray(info.info)) {
				for (const attr of info.info) {
					tags[attr.name] = attr.value;
				}
			}
			return tags;
		}

		return {};
	}

	private async sendToOtel(spans: OtelSpan[], serviceName: string, serviceVersion: string) {
		if (spans.length === 0) return;
		const otelTrace = this.convertToOtelFormat(spans, serviceName, serviceVersion);

		try {
			await fetch(this.otelEndpoint, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json'
				},
				body: JSON.stringify(otelTrace)
			});
		} catch (error) {
			console.error('Failed to export traces to OTEL endpoint:', error);
		}
	}

	private convertToOtelFormat(spans: OtelSpan[], serviceName: string, serviceVersion: string) {
		return {
			resourceSpans: [{
				resource: {
					attributes: [
						{ key: 'service.name', value: { stringValue: serviceName } },
						{ key: 'service.version', value: { stringValue: serviceVersion } }
					]
				},
				scopeSpans: [{
					scope: {
						name: 'cloudflare-worker-tracer',
						version: '1.0.0'
					},
					spans: spans.map(span => ({
						// OTLP/HTTP+JSON: traceId/spanId are bytes fields, but
						// the OTLP spec deviates from the standard Protobuf
						// JSON mapping and requires CASE-INSENSITIVE HEX
						// strings (not base64). Jaeger v2 strictly enforces
						// this — wrong encoding silently rejects the batch.
						// traceId is 16 bytes (32 hex chars), spanId is 8
						// bytes (16 hex chars).
						traceId: this.padHex(span.traceId, 32),
						spanId: this.padHex(span.spanId, 16),
						parentSpanId: span.parentSpanId ? this.padHex(span.parentSpanId, 16) : undefined,
						name: span.operationName,
						kind: SpanKind.SERVER,
						startTimeUnixNano: span.startTime.toString(),
						endTimeUnixNano: span.endTime?.toString(),
						attributes: Object.entries(span.tags).map(([key, value]) => ({
							key,
							value: this.convertAttributeValue(value)
						})),
						events: [
							// Add proper OTEL span events
							...span.events.map(event => ({
								timeUnixNano: event.timestamp.toString(),
								name: event.name,
								attributes: Object.entries(event.attributes).map(([key, value]) => ({
									key,
									value: this.convertAttributeValue(value)
								}))
							})),
							// Add console logs as log events
							...span.logs.map(log => ({
								timeUnixNano: log.timestamp.toString(),
								name: 'log',
								attributes: Object.entries(log.fields).map(([key, value]) => ({
									key,
									value: this.convertAttributeValue(value)
								}))
							}))
						],
						status: span.status ? {
							code: span.status.code,
							message: span.status.message
						} : undefined
					}))
				}]
			}]
		};
	}

	private convertAttributeValue(value: any): { [key: string]: any } {
		if (typeof value === 'string') {
			return { stringValue: value };
		} else if (typeof value === 'number') {
			if (Number.isInteger(value)) {
				return { intValue: value.toString() };
			} else {
				return { doubleValue: value };
			}
		} else if (typeof value === 'boolean') {
			return { boolValue: value };
		} else if (Array.isArray(value)) {
			return { arrayValue: { values: value.map((v: any) => this.convertAttributeValue(v)) } };
		} else {
			return { stringValue: String(value) };
		}
	}

	// OTLP/HTTP+JSON wants bytes fields (traceId, spanId) as case-insensitive
	// hex strings of a fixed width — 32 chars for traceId (16 bytes) and 16
	// chars for spanId (8 bytes). The runtime hands us hex already, but
	// possibly without leading-zero padding; pad it to the right width.
	private padHex(hex: string, targetLength: number): string {
		return hex.padStart(targetLength, '0').toLowerCase();
	}
}
