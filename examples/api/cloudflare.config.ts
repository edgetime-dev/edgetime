import { defineConfig } from 'cf/config';
// Importing the entry module types `ctx.exports` and `env` from what the Worker really exports.
import * as entrypoint from './src/worker.ts' with { type: 'cf-worker' };

// Deployment flags are read when the configuration is evaluated and passed to the Worker as
// `*_ENABLED` text variables holding `true` or `false`.
const strictLimit = process.env.EDGETIME_STRICT_LIMIT === 'on';
const replica = process.env.EDGETIME_REPLICA === 'on';

export default defineConfig({
  worker: {
    name: 'edgetime-example-api',
    entrypoint,
    compatibilityDate: '2026-11-29',
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
    exports: {
      // One SQLite-backed object per rate-limit key; see @edgetime/cloudflare/durable.
      StrictLimiter: { type: 'durable-object', storage: 'sqlite' },
      // One SQLite-backed object per idempotency key; see @edgetime/cloudflare/durable.
      Idempotency: { type: 'durable-object', storage: 'sqlite' },
    },
    env: {
      // Approximate, per-location limit applied to every request.
      API_LIMIT: { type: 'rate-limit', namespace: '1001', simple: { limit: 300, period: 60 } },
      JWT_ISSUER: { type: 'text', value: 'https://issuer.example.com' },
      JWT_AUDIENCE: { type: 'text', value: 'edgetime-example-api' },
      // Set with `cf workers secrets`; at least 32 bytes.
      JWT_SECRET: { type: 'secret' },
      STRICT_LIMIT_ENABLED: { type: 'text', value: strictLimit ? 'true' : 'false' },
      FILES: { type: 'r2', name: 'edgetime-example-files' },
      // A second bucket that receives every write and serves reads the first cannot.
      ...(replica ? { FILES_REPLICA: { type: 'r2', name: 'edgetime-example-files-replica' } } : {}),
      REPLICA_ENABLED: { type: 'text', value: replica ? 'true' : 'false' },
    },
  },
});
