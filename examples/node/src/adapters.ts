import { flag, required } from '@edgetime/config';
import { clientAddress, memoryIdempotencyStore, memoryRateLimiter } from '@edgetime/middleware';
import type { AppEnv, FileStore } from '../../api/src/app.ts';

/** An object store held in process memory, standing in for a bucket. */
export function memoryFileStore(): FileStore {
  const objects = new Map<string, Uint8Array>();
  return {
    async get(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const digest = await crypto.subtle.digest('SHA-256', bytes.slice());
      const tag = Array.from(new Uint8Array(digest, 0, 8), (b) => b.toString(16).padStart(2, '0'));
      return { body: new Blob([bytes.slice()]).stream(), httpEtag: `"${tag.join('')}"` };
    },
    async put(key, value) {
      objects.set(key, value.slice());
    },
  };
}

/**
 * The composition root for Node: the same dependencies `worker.ts` builds from Cloudflare
 * bindings, built here from environment variables and in-process implementations.
 */
export function dependencies(vars: Record<string, string | undefined>): AppEnv {
  return {
    JWT_ISSUER: required(vars, 'JWT_ISSUER'),
    JWT_AUDIENCE: required(vars, 'JWT_AUDIENCE'),
    JWT_SECRET: required(vars, 'JWT_SECRET'),
    // Only a header the proxy overwrites is safe to count by. With none configured every caller
    // shares one key, because a default header could be set by the client itself.
    clientAddress: (request) =>
      vars.CLIENT_ADDRESS_HEADER ? clientAddress(request, vars.CLIENT_ADDRESS_HEADER) : 'unknown',
    apiLimit: memoryRateLimiter({ limit: 300, period: 60 }),
    files: memoryFileStore(),
    idempotency: memoryIdempotencyStore(),
    ...(flag(vars.REPLICA_ENABLED) ? { filesReplica: memoryFileStore() } : {}),
    ...(flag(vars.STRICT_LIMIT_ENABLED)
      ? { reportLimit: memoryRateLimiter({ limit: 5, period: 60 }) }
      : {}),
  };
}
