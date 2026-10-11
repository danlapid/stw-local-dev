# Workers traces in Jaeger, exported by workerd

This branch traces the stw-local-dev playground Worker without a tail worker. On `master`, a
streaming tail handler rebuilds spans in JavaScript from tail events and POSTs them to Jaeger. Here
the Worker has no tracing code: workerd exports each invocation's spans itself, as OTLP/HTTP
protobuf, straight to a local Jaeger. This uses the `tracing.otlp` config setting from workerd's
`dlapid/user-tracing-otlp` branch.

```
curl ──> wrangler dev (miniflare: KV / D1 / R2 / Queues simulators)
            │
            └─ bin/workerd-otlp ── adds tracing.otlp ──> workerd (local checkout)
                                                            │ POST /v1/traces
                                                            ▼
                                                  Jaeger :4318 ──> UI :16686
```

## Running it

You need Docker, Node, the `capnp` tool (`brew install capnp`), and a workerd checkout of that
branch next to this directory (or set `WORKERD_REPO`), built with
`bazel build //src/workerd/server:workerd`.

```sh
npm install
npm run jaeger     # docker compose up -d
npm run dev        # wrangler dev, on http://localhost:8787
npm run traffic    # in another terminal: 5 requests
```

Then open <http://localhost:16686> and pick the `core:user:otlp-local-dev` service. Each request is
one trace:

```
http_request                    workers-runtime           the listener accepting the request
└ GET / fetch                   core:entry                miniflare's entry Worker
  └ GET                         core:user:otlp-local-dev  the playground Worker's invocation
    ├ kv_get                                              one span per binding call ...
    │ └ GET ... durable_object_storage_exec  kv:ns        ... continuing into miniflare's simulator
    ├ fetch                                               api.ipify.org (when not cached in KV)
    ├ d1_run, d1_first, r2_put, r2_list, queue_send, kv_put
    └ kv_get, kv_put                                      from ctx.waitUntil(), after the response
```

The queue consumer's `queue` invocation joins the trace of the request whose message it processed.
The D1 simulator's spans land at the root of the trace rather than under `d1_run`: their parent is
a span that is never exported.

## How it works

wrangler starts workerd through miniflare, which generates workerd's config and passes it as binary
Cap'n Proto on stdin. `npm run dev` sets `MINIFLARE_WORKERD_PATH` to `bin/workerd-otlp`, which
converts that config to JSON with `capnp convert`, adds

```capnp
services = [..., (name = "otlp-collector", external = (address = "localhost:4318", http = ()))],
tracing = (otlp = "otlp-collector"),
```

converts it back, and execs the checkout's workerd with miniflare's arguments. `OTLP_ADDRESS`
points it at a different collector.

`tracing.otlp` applies to every Worker in the config, so miniflare's own Workers (the entry Worker
and the binding simulators) export spans too and appear as services of their own in Jaeger.

Pin wrangler to a release whose miniflare is no newer than the workerd checkout: the config is
converted with the checkout's schema, which drops fields it does not know.
