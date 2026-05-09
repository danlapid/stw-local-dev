import { SpanStatusCode, SpanKind } from '@opentelemetry/api';
import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from 'cloudflare:workers';

// `ctx.tracing` is not yet in the public Workers types. This tiny helper lets
// us call `enterSpan` / `setAttribute` without scattering `as any` and without
// crashing locally if tracing is not wired up.
type TraceSpan = { setAttribute?: (key: string, value: unknown) => void };
type TraceApi = {
	enterSpan: <T>(name: string, fn: (span: TraceSpan) => Promise<T> | T) => Promise<T>;
};

function getTracing(ctx: unknown): TraceApi {
	const tracing = (ctx as { tracing?: unknown } | null | undefined)?.tracing;
	if (tracing && typeof (tracing as TraceApi).enterSpan === 'function') {
		return tracing as TraceApi;
	}
	// Fallback no-op: still runs the function, just without producing a span.
	return {
		async enterSpan<T>(_name: string, fn: (span: TraceSpan) => Promise<T> | T) {
			return await fn({ setAttribute: () => {} });
		},
	};
}

export class TenantWorkflow extends WorkflowEntrypoint<Env, { name?: string }> {
	async run(event: WorkflowEvent<{ name?: string }>, step: WorkflowStep) {
		const name = event.payload?.name ?? 'world';
		console.log('starting workflow for', name);

		const tracing = getTracing(this.ctx);

		const summary = await tracing.enterSpan('workflow.run', async (span) => {
			span.setAttribute?.('workflow.name', 'tenant');
			span.setAttribute?.('workflow.payload.name', name);

			const shouted = await step.do('shout it', async () => {
				return tracing.enterSpan('shout', async (s) => {
					const result = name.toUpperCase() + '!!!';
					s.setAttribute?.('shout.length', result.length);
					console.warn('shouting:', result);
					return result;
				});
			});
			return shouted;
		});

		console.log('done, returning', summary);
		return summary;
	}
}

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

class CloudflareToOtelConverter {
	private spans: Map<string, OtelSpan> = new Map();
	private otelEndpoint: string;

	constructor(otelEndpoint = 'http://localhost:4318/v1/traces') {
		this.otelEndpoint = otelEndpoint;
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

	private handleOnset(event: TailStream.TailEvent<TailStream.Onset>) {
		const { event: onset, spanContext, timestamp } = event;

		const span: OtelSpan = {
			traceId: spanContext.traceId,
			spanId: onset.spanId,
			// Onset is the root span - only has parent if there's an existing spanContext.spanId (from upstream)
			parentSpanId: spanContext.spanId || undefined,
			operationName: this.getOperationName(onset.info),
			startTime: timestamp.getTime() * 1000000,
			tags: this.extractTags(onset),
			events: [],
			logs: []
		};

		this.spans.set(span.spanId, span);
	}

	private handleSpanOpen(event: TailStream.TailEvent<TailStream.SpanOpen>) {
		const { event: spanOpen, spanContext, timestamp } = event;

		const span: OtelSpan = {
			traceId: spanContext.traceId,
			spanId: spanOpen.spanId,
			// spanContext.spanId is the parent span where this spanOpen occurred
			parentSpanId: spanContext.spanId,
			operationName: spanOpen.name,
			startTime: timestamp.getTime() * 1000000,
			tags: spanOpen.info ? this.extractSpanInfo(spanOpen.info) : {},
			events: [],
			logs: []
		};

		this.spans.set(span.spanId, span);
	}

	private handleAttributes(event: TailStream.TailEvent<TailStream.Attributes>) {
		const { event: attributes, spanContext } = event;
		// spanContext.spanId tells us which span to add attributes to
		const span = this.spans.get(spanContext.spanId!);

		if (span && attributes.info && Array.isArray(attributes.info)) {
			for (const attr of attributes.info) {
				span.tags[attr.name] = attr.value;
			}
		}
	}

	private handleLog(event: TailStream.TailEvent<TailStream.Log>) {
		const { event: log, spanContext, timestamp } = event;
		// spanContext.spanId tells us which span this log belongs to
		const span = this.spans.get(spanContext.spanId!);

		if (span) {
			span.logs.push({
				timestamp: timestamp.getTime() * 1000000,
				fields: {
					level: log.level,
					message: Array.isArray(log.message) ? log.message.join(' ') : log.message
				}
			});
		}
	}

	private handleSpanClose(event: TailStream.TailEvent<TailStream.SpanClose>) {
		const { timestamp, spanContext } = event;

		// spanContext.spanId tells us which span is being closed
		const span = this.spans.get(spanContext.spanId!);
		if (span) {
			span.endTime = timestamp.getTime() * 1000000;
			span.status = {
				code: event.event.outcome === 'ok' ? SpanStatusCode.OK : SpanStatusCode.ERROR,
				message: event.event.outcome
			};
		}
	}

	private handleException(event: TailStream.TailEvent<TailStream.Exception>) {
		const { event: exception, spanContext, timestamp } = event;
		// spanContext.spanId tells us which span this exception belongs to
		const span = this.spans.get(spanContext.spanId!);

		if (span) {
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
	}

	private handleReturn(event: TailStream.TailEvent<TailStream.Return>) {
		const { event: returnEvent, spanContext, timestamp } = event;

		// Return event should be marked on the root span (the main invocation)
		// Find the root span (span without parent)
		const rootSpan = Array.from(this.spans.values()).find(span => !span.parentSpanId);

		if (rootSpan) {
			// Add a proper OTEL span event to mark when the handler returned
			rootSpan.events.push({
				timestamp: timestamp.getTime() * 1000000,
				name: 'handler.return',
				attributes: {
					'event.description': 'Worker handler returned response',
					'execution.phase': 'handler_complete',
					'note': 'Worker may continue executing ctx.waitUntil promises and streaming responses'
				}
			});

			// Add response information if available
			if (returnEvent.info?.type === 'fetch') {
				rootSpan.tags['http.response.status_code'] = returnEvent.info.statusCode;
				rootSpan.events.push({
					timestamp: timestamp.getTime() * 1000000,
					name: 'response.sent',
					attributes: {
						'http.response.status_code': returnEvent.info.statusCode.toString(),
						'response.type': 'fetch'
					}
				});
			}

			// Mark this timestamp for potential use in span analysis
			rootSpan.tags['handler.return.timestamp'] = timestamp.getTime();
		}

		// Also mark on the specific span if different from root
		const contextSpan = this.spans.get(spanContext.spanId!);
		if (contextSpan && contextSpan !== rootSpan && returnEvent.info?.type === 'fetch') {
			contextSpan.tags['http.response.status_code'] = returnEvent.info.statusCode;
		}
	}

	private handleDiagnosticChannel(event: TailStream.TailEvent<TailStream.DiagnosticChannelEvent>) {
		const { event: diagnostic, spanContext, timestamp } = event;
		// spanContext.spanId tells us which span this diagnostic belongs to
		const span = this.spans.get(spanContext.spanId!);

		if (span) {
			span.logs.push({
				timestamp: timestamp.getTime() * 1000000,
				fields: {
					level: 'debug',
					'diagnostic.channel': diagnostic.channel,
					'diagnostic.message': typeof diagnostic.message === 'string' ? diagnostic.message : JSON.stringify(diagnostic.message)
				}
			});
		}
	}

	private handleOutcome(event: TailStream.TailEvent<TailStream.Outcome>) {
		const { event: outcome, spanContext, timestamp } = event;

		// Outcome typically applies to the root span, but let's use spanContext if available
		// Otherwise, find the span without a parent (root span)
		const rootSpan = spanContext.spanId
			? this.spans.get(spanContext.spanId)
			: Array.from(this.spans.values()).find(span => !span.parentSpanId);

		if (rootSpan) {
			// IMPORTANT: Set the end time to close the onset span
			rootSpan.endTime = timestamp.getTime() * 1000000;

			rootSpan.status = {
				code: outcome.outcome === 'ok' ? SpanStatusCode.OK : SpanStatusCode.ERROR,
				message: outcome.outcome
			};

			rootSpan.tags['cpu.time.ms'] = outcome.cpuTime;
			rootSpan.tags['wall.time.ms'] = outcome.wallTime;
		}

		// Export all spans when the invocation completes
		this.exportSpans();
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
				return `rpc:${info.methodName}`;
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
		const tags: Record<string, any> = {
			'service.name': onset.scriptName || 'cloudflare-worker',
			'service.version': onset.scriptVersion?.id || 'unknown',
			'execution.model': onset.executionModel
		};

		if (onset.dispatchNamespace) {
			tags['dispatch.namespace'] = onset.dispatchNamespace;
		}
		if (onset.entrypoint) {
			tags['entrypoint'] = onset.entrypoint;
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

	private async exportSpans() {
		const allSpans = Array.from(this.spans.values());

		if (allSpans.length === 0) return;

		await this.sendToOtel(allSpans);

		// Clean up all spans
		this.spans.clear();
	}

	private async sendToOtel(spans: OtelSpan[]) {
		const otelTrace = this.convertToOtelFormat(spans);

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

	private convertToOtelFormat(spans: OtelSpan[]) {
		return {
			resourceSpans: [{
				resource: {
					attributes: [
						{ key: 'service.name', value: { stringValue: 'cloudflare-worker' } },
						{ key: 'service.version', value: { stringValue: '1.0.0' } }
					]
				},
				scopeSpans: [{
					scope: {
						name: 'cloudflare-worker-tracer',
						version: '1.0.0'
					},
					spans: spans.map(span => ({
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

	private padHex(hex: string, targetLength: number): string {
		// Ensure hex string is the correct length for OTEL (32 chars for traceId, 16 for spanId)
		return hex.padStart(targetLength, '0').toLowerCase();
	}
}

export default {
	async tail(events) {
		console.log(JSON.stringify(events));
	},

	tailStream(initialOnset: TailStream.TailEvent, env: Env, _ctx: ExecutionContext): TailStream.TailEventHandlerType {
		const converter = new CloudflareToOtelConverter(env.OTEL_ENDPOINT);

		// Handle the initial onset event immediately
		converter.handleEvent(initialOnset);

		return (event: TailStream.TailEvent) => {
			converter.handleEvent(event);
		};
	},

	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const tracing = getTracing(ctx);
		const url = new URL(request.url);

		return tracing.enterSpan('fetch.handler', async (rootSpan) => {
			rootSpan.setAttribute?.('http.method', request.method);
			rootSpan.setAttribute?.('http.url', request.url);
			rootSpan.setAttribute?.('http.route', url.pathname);

			// Workflow trigger route
			if (url.pathname === '/workflow') {
				return tracing.enterSpan('route.workflow.create', async (span) => {
					const name = url.searchParams.get('name') ?? undefined;
					span.setAttribute?.('workflow.payload.name', name ?? '(default)');
					const instance = await env.TENANT_WORKFLOW.create({ params: { name } });
					span.setAttribute?.('workflow.instance.id', instance.id);
					const status = await instance.status();
					return new Response(JSON.stringify({ id: instance.id, status }, null, 2), {
						headers: { 'Content-Type': 'application/json' }
					});
				});
			}

			// Workflow status route: /workflow/status?id=<id>
			if (url.pathname === '/workflow/status') {
				return tracing.enterSpan('route.workflow.status', async (span) => {
					const id = url.searchParams.get('id');
					span.setAttribute?.('workflow.instance.id', id ?? '(missing)');
					if (!id) {
						return new Response(JSON.stringify({ error: 'missing id query param' }), {
							status: 400,
							headers: { 'Content-Type': 'application/json' }
						});
					}
					const instance = await env.TENANT_WORKFLOW.get(id);
					const status = await instance.status();
					return new Response(JSON.stringify({ id: instance.id, status }, null, 2), {
						headers: { 'Content-Type': 'application/json' }
					});
				});
			}

			console.log("Starting comprehensive Cloudflare bindings demo");

			const startTime = Date.now();
			const results = {
				timestamp: new Date().toISOString(),
				operations: [] as string[],
				timings: {} as Record<string, number>
			};

			try {
				// 1. KV Operations - Check cache first
				const cacheKey = 'demo:last-run';
				const lastRun = await tracing.enterSpan('step.1.kv.get-last-run', async (span) => {
					span.setAttribute?.('kv.binding', 'CACHE_KV');
					span.setAttribute?.('kv.key', cacheKey);
					console.log("1. Checking KV cache");
					const value = await env.CACHE_KV?.get(cacheKey);
					span.setAttribute?.('kv.hit', value != null);
					return value;
				});
				results.operations.push(`KV GET: ${cacheKey} = ${lastRun}`);

				// 2. External API call with caching
				const ipCacheKey = 'demo:ip-data';
				const ipData = await tracing.enterSpan('step.2.external-api', async (span) => {
					console.log("2. Fetching external API data");
					const cachedIpData = await tracing.enterSpan('kv.get-ip-cache', async (s) => {
						s.setAttribute?.('kv.binding', 'CACHE_KV');
						s.setAttribute?.('kv.key', ipCacheKey);
						const v = await env.CACHE_KV?.get(ipCacheKey);
						s.setAttribute?.('kv.hit', v != null);
						return v;
					});

					if (cachedIpData) {
						span.setAttribute?.('cache.hit', true);
						console.log("Using cached IP data");
						results.operations.push("Using cached IP data");
						return JSON.parse(cachedIpData) as { ip: string };
					}

					span.setAttribute?.('cache.hit', false);
					return tracing.enterSpan('http.fetch.ipify', async (s) => {
						s.setAttribute?.('http.url', 'https://api.ipify.org?format=json');
						console.log("Fetching fresh IP data");
						const response = await fetch("https://api.ipify.org?format=json");
						s.setAttribute?.('http.status_code', response.status);
						const data = await response.json() as { ip: string };
						// Cache for 5 minutes
						await tracing.enterSpan('kv.put-ip-cache', async (ps) => {
							ps.setAttribute?.('kv.binding', 'CACHE_KV');
							ps.setAttribute?.('kv.key', ipCacheKey);
							ps.setAttribute?.('kv.ttl', 300);
							await env.CACHE_KV?.put(ipCacheKey, JSON.stringify(data), { expirationTtl: 300 });
						});
						results.operations.push(`Fetched fresh IP: ${data.ip}`);
						return data;
					});
				});

				// 3. D1 Database Operations
				await tracing.enterSpan('step.3.d1', async (span) => {
					span.setAttribute?.('db.system', 'd1');
					span.setAttribute?.('db.binding', 'DB');
					console.log("3. Database operations");
					try {
						await tracing.enterSpan('db.create-table.requests', async () => {
							await env.DB?.prepare(`
								CREATE TABLE IF NOT EXISTS requests (
									id INTEGER PRIMARY KEY AUTOINCREMENT,
									ip TEXT,
									timestamp INTEGER,
									user_agent TEXT
								)
							`).run();
						});

						const insertResult = await tracing.enterSpan('db.insert.requests', async (s) => {
							s.setAttribute?.('db.statement', 'INSERT INTO requests');
							return env.DB?.prepare(`
								INSERT INTO requests (ip, timestamp, user_agent)
								VALUES (?1, ?2, ?3)
							`).bind(
								ipData.ip,
								startTime,
								request.headers.get('User-Agent') || 'Unknown'
							).run();
						});
						results.operations.push(`DB INSERT: ID ${insertResult?.meta?.last_row_id}`);

						const recentRequests = await tracing.enterSpan('db.select.recent-requests', async (s) => {
							s.setAttribute?.('db.statement', 'SELECT COUNT(*) FROM requests');
							return env.DB?.prepare(`
								SELECT COUNT(*) as count FROM requests
								WHERE timestamp > ?1
							`).bind(startTime - 3600000).first(); // Last hour
						});
						span.setAttribute?.('db.rows.last_hour', Number(recentRequests?.count ?? 0));
						results.operations.push(`DB SELECT: ${recentRequests?.count} requests in last hour`);
					} catch (dbError) {
						span.setAttribute?.('error', true);
						console.log("DB operations skipped (not configured)");
						results.operations.push("DB operations skipped (not configured)");
					}
				});

				// 4. R2 Storage Operations
				await tracing.enterSpan('step.4.r2', async (span) => {
					span.setAttribute?.('r2.binding', 'ASSETS');
					console.log("4. R2 storage operations");
					try {
						const filename = `demo-${Date.now()}.json`;
						span.setAttribute?.('r2.object.key', filename);
						const demoData = {
							request_id: crypto.randomUUID(),
							timestamp: startTime,
							ip: ipData.ip,
							metadata: "Generated by Cloudflare Workers demo"
						};

						await tracing.enterSpan('r2.put', async (s) => {
							s.setAttribute?.('r2.object.key', filename);
							await env.ASSETS?.put(filename, JSON.stringify(demoData, null, 2), {
								httpMetadata: { contentType: 'application/json' },
								customMetadata: {
									source: 'cloudflare-workers-demo',
									timestamp: startTime.toString()
								}
							});
						});
						results.operations.push(`R2 PUT: ${filename}`);

						const listing = await tracing.enterSpan('r2.list', async (s) => {
							s.setAttribute?.('r2.list.limit', 5);
							return env.ASSETS?.list({ limit: 5 });
						});
						span.setAttribute?.('r2.list.count', listing?.objects?.length ?? 0);
						results.operations.push(`R2 LIST: ${listing?.objects?.length || 0} recent objects`);
					} catch (r2Error) {
						span.setAttribute?.('error', true);
						console.log("R2 operations skipped (not configured)");
						results.operations.push("R2 operations skipped (not configured)");
					}
				});

				// 5. Queue Operations - Send analytics event
				await tracing.enterSpan('step.5.queue.send', async (span) => {
					span.setAttribute?.('queue.binding', 'ANALYTICS_QUEUE');
					console.log("5. Queue operations");
					try {
						const analyticsEvent = {
							type: 'demo_request',
							userId: 'demo-user',
							timestamp: startTime,
							data: {
								ip: ipData.ip,
								userAgent: request.headers.get('User-Agent'),
								path: url.pathname,
								operationCount: results.operations.length
							}
						};
						span.setAttribute?.('queue.event.type', analyticsEvent.type);
						await env.ANALYTICS_QUEUE?.send(analyticsEvent);
						results.operations.push("QUEUE SEND: Analytics event queued");
					} catch (queueError) {
						span.setAttribute?.('error', true);
						console.log("Queue operations skipped (not configured)");
						results.operations.push("Queue operations skipped (not configured)");
					}
				});

				// 6. Service Binding (if available)
				await tracing.enterSpan('step.6.service-binding', async (span) => {
					span.setAttribute?.('service.binding', 'AUTH_SERVICE');
					console.log("6. Service binding operations");
					try {
						if (env.AUTH_SERVICE) {
							const authResponse = await env.AUTH_SERVICE.fetch(new Request('https://auth/validate', {
								method: 'POST',
								headers: { 'Content-Type': 'application/json' },
								body: JSON.stringify({ token: 'demo-token' })
							}));
							span.setAttribute?.('http.status_code', authResponse.status);
							const authResult = await authResponse.json();
							results.operations.push(`AUTH SERVICE: ${authResponse.status} - ${JSON.stringify(authResult)}`);
						} else {
							span.setAttribute?.('service.configured', false);
							results.operations.push("AUTH SERVICE: Not configured");
						}
					} catch (authError) {
						span.setAttribute?.('error', true);
						results.operations.push("AUTH SERVICE: Error or not configured");
					}
				});

				// 7. More KV operations - Update counters and cache
				const newCount = await tracing.enterSpan('step.7.kv.counters', async (span) => {
					span.setAttribute?.('kv.binding', 'CACHE_KV');
					console.log("7. Updating counters and cache");
					const counterKey = 'demo:request-count';
					const currentCount = await tracing.enterSpan('kv.get.counter', async (s) => {
						s.setAttribute?.('kv.key', counterKey);
						return env.CACHE_KV?.get(counterKey);
					});
					const updated = (parseInt(currentCount || '0') + 1).toString();
					await tracing.enterSpan('kv.put.counter', async (s) => {
						s.setAttribute?.('kv.key', counterKey);
						s.setAttribute?.('kv.value', updated);
						await env.CACHE_KV?.put(counterKey, updated);
					});
					await tracing.enterSpan('kv.put.last-run', async (s) => {
						s.setAttribute?.('kv.key', cacheKey);
						s.setAttribute?.('kv.ttl', 3600);
						await env.CACHE_KV?.put(cacheKey, startTime.toString(), { expirationTtl: 3600 });
					});
					results.operations.push(`KV PUT: Request count = ${updated}`);
					results.operations.push(`KV PUT: Last run timestamp cached`);
					return updated;
				});

				// 8. Environment and runtime info
				await tracing.enterSpan('step.8.runtime-info', async (span) => {
					console.log("8. Runtime information");
					span.setAttribute?.('env.ENVIRONMENT', env.ENVIRONMENT || 'development');
					span.setAttribute?.('env.api_secret_configured', !!env.API_SECRET);
					results.operations.push(`Environment: ${env.ENVIRONMENT || 'development'}`);
					results.operations.push(`API Secret configured: ${!!env.API_SECRET}`);
				});

				// Calculate total time
				const totalTime = Date.now() - startTime;
				results.timings.total_ms = totalTime;
				results.operations.push(`Total execution time: ${totalTime}ms`);
				rootSpan.setAttribute?.('demo.operations.count', results.operations.length);
				rootSpan.setAttribute?.('demo.duration_ms', totalTime);

				console.log("Demo completed successfully");

				// Return comprehensive response
				const response = new Response(JSON.stringify({
					message: "Cloudflare Workers Bindings Demo - Complete!",
					summary: {
						operations_performed: results.operations.length,
						execution_time_ms: totalTime,
						ip_address: ipData.ip,
						request_count: newCount
					},
					details: results,
					trace_info: "Check Jaeger UI at http://localhost:16686 for detailed trace visualization"
				}, null, 2), {
					headers: {
						'Content-Type': 'application/json',
						'X-Demo-Operations': results.operations.length.toString(),
						'X-Demo-Time': totalTime.toString()
					}
				});
				rootSpan.setAttribute?.('http.status_code', response.status);

				// Demonstrate work continuing after response returned via ctx.waitUntil
				ctx.waitUntil(tracing.enterSpan('waitUntil.post-response', async (span) => {
					console.log("Handler returned, but work continues via ctx.waitUntil...");

					await tracing.enterSpan('sleep', async (s) => {
						s.setAttribute?.('sleep.ms', 20);
						await new Promise(resolve => setTimeout(resolve, 20));
					});

					const postResponseData = await tracing.enterSpan('kv.get.post-response', async (s) => {
						s.setAttribute?.('kv.key', 'post-response-demo');
						return env.CACHE_KV.get("post-response-demo");
					});
					span.setAttribute?.('kv.post-response.hit', postResponseData != null);
					console.log("Post-response KV get completed:", postResponseData || "null");

					await tracing.enterSpan('kv.put.last-post-response', async (s) => {
						s.setAttribute?.('kv.key', 'last-post-response');
						await env.CACHE_KV.put("last-post-response", new Date().toISOString());
					});
				}));

				return response;

			} catch (error) {
				rootSpan.setAttribute?.('error', true);
				rootSpan.setAttribute?.('error.message', error instanceof Error ? error.message : String(error));
				console.error("Demo failed:", error);
				return new Response(JSON.stringify({
					error: "Demo failed",
					message: error instanceof Error ? error.message : 'Unknown error',
					operations_completed: results.operations,
					partial_results: results
				}, null, 2), {
					status: 500,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		});
	},

	// Queue consumer for analytics
	async queue(batch: MessageBatch<any>, env: Env, ctx: ExecutionContext): Promise<void> {
		const tracing = getTracing(ctx);
		await tracing.enterSpan('queue.consumer', async (batchSpan) => {
			batchSpan.setAttribute?.('queue.name', 'analytics-queue');
			batchSpan.setAttribute?.('queue.batch.size', batch.messages.length);
			console.log(`Processing ${batch.messages.length} analytics events`);

			// Ensure analytics table exists
			await tracing.enterSpan('db.create-table.analytics', async (span) => {
				try {
					await env.DB?.prepare(`
						CREATE TABLE IF NOT EXISTS analytics (
							id INTEGER PRIMARY KEY AUTOINCREMENT,
							event_type TEXT,
							user_id TEXT,
							timestamp INTEGER,
							data TEXT
						)
					`).run();
				} catch (dbError) {
					span.setAttribute?.('error', true);
					console.log('Could not create analytics table (DB not configured)');
				}
			});

			for (const message of batch.messages) {
				await tracing.enterSpan('queue.process-message', async (msgSpan) => {
					msgSpan.setAttribute?.('queue.message.id', message.id);
					try {
						const event = message.body;
						msgSpan.setAttribute?.('event.type', event?.type ?? 'unknown');
						msgSpan.setAttribute?.('event.user_id', event?.userId ?? 'unknown');
						console.log('Processing analytics event:', event.type);

						// Store in D1 database (with error handling)
						await tracing.enterSpan('db.insert.analytics', async (s) => {
							s.setAttribute?.('db.statement', 'INSERT INTO analytics');
							try {
								await env.DB?.prepare(`
									INSERT INTO analytics (event_type, user_id, timestamp, data)
									VALUES (?1, ?2, ?3, ?4)
								`).bind(event.type, event.userId, Date.now(), JSON.stringify(event.data)).run();
								console.log('Analytics event stored in DB');
							} catch (dbError) {
								s.setAttribute?.('error', true);
								console.log('DB storage failed (continuing with KV only):', dbError);
							}
						});

						// Update KV counters
						await tracing.enterSpan('kv.increment.counter', async (s) => {
							const counterKey = `analytics:${event.type}:count`;
							s.setAttribute?.('kv.key', counterKey);
							try {
								const current = await env.CACHE_KV?.get(counterKey);
								const newCount = (parseInt(current || '0') + 1).toString();
								s.setAttribute?.('kv.value', newCount);
								await env.CACHE_KV?.put(counterKey, newCount);
								console.log(`Updated analytics counter: ${event.type} = ${newCount}`);
							} catch (kvError) {
								s.setAttribute?.('error', true);
								console.log('KV update failed:', kvError);
							}
						});

						message.ack();
						msgSpan.setAttribute?.('queue.message.outcome', 'ack');
					} catch (error) {
						msgSpan.setAttribute?.('error', true);
						msgSpan.setAttribute?.('queue.message.outcome', 'retry');
						console.error('Failed to process analytics event:', error);
						message.retry();
					}
				});
			}
		});
	},
} satisfies ExportedHandler<Env>;
