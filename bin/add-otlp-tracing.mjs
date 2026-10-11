// Reads a workerd Config as Cap'n Proto JSON on stdin and writes it back with its spans exported to
// the OTLP/HTTP collector at $OTLP_ADDRESS. See bin/workerd-otlp.
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(0, 'utf8'));
config.services ??= [];
config.services.push({
	name: 'otlp-collector',
	external: { address: process.env.OTLP_ADDRESS, http: {} },
});
config.tracing = { otlp: { name: 'otlp-collector' } };
process.stdout.write(JSON.stringify(config));
