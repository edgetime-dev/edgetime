// Reports the minified and gzipped size of each public entry point, bundled the way a Worker
// build would bundle it. Run with `pnpm size`.
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const entries = [
  ['@edgetime/router', 'packages/router/src/index.ts'],
  ['@edgetime/openapi', 'packages/openapi/src/index.ts'],
  ['@edgetime/http', 'packages/http/src/index.ts'],
  ['@edgetime/log', 'packages/log/src/index.ts'],
  ['@edgetime/config', 'packages/config/src/index.ts'],
  ['@edgetime/resilience', 'packages/resilience/src/index.ts'],
  ['@edgetime/middleware', 'packages/middleware/src/index.ts'],
  ['@edgetime/auth', 'packages/auth/src/index.ts'],
  ['@edgetime/auth/jwt (with jose)', 'packages/auth/src/jwt.ts'],
  ['@edgetime/auth/session (with jose)', 'packages/auth/src/session.ts'],
  ['@edgetime/cloudflare', 'packages/cloudflare/src/index.ts'],
  ['@edgetime/cloudflare/access (with jose)', 'packages/cloudflare/src/access.ts'],
  ['@edgetime/cloudflare/durable', 'packages/cloudflare/src/durable.ts'],
  ['example Worker (everything)', 'examples/api/src/worker.ts'],
];

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`.padStart(9);

console.log(`${'entry'.padEnd(38)}${'minified'.padStart(9)}${'gzip'.padStart(9)}`);
for (const [name, entry] of entries) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2023',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*', 'node:*'],
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].contents;
  console.log(`${name.padEnd(38)}${kb(code.byteLength)}${kb(gzipSync(code).byteLength)}`);
}
