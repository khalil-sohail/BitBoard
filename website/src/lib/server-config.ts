import { parseEnv } from 'node:util';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { engineResourcePolicy, MAX_BOOK_BYTES } from './engine-resources';
import { resolve } from 'node:path';

export function resolveRuntimeConfig(env: Record<string, string | undefined>, dir: string) {
  const rawPort = env.PORT ?? '3000';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  const hostname = env.BITBOARD_HOST ?? '127.0.0.1';
  if (!hostname || hostname.trim() !== hostname) throw new Error('BITBOARD_HOST must be a nonempty hostname or IP address.');
  if (env.DEBUG !== undefined && env.DEBUG !== 'true' && env.DEBUG !== 'false') {
    throw new Error('DEBUG must be true or false.');
  }
  return {
    debug: env.DEBUG === 'true',
    engineResources: engineResourcePolicy(env),
    hostname,
    port,
    enginePath: resolve(dir, env.ENGINE_PATH ?? '../engine/chess-engine'),
    bookPath: resolve(dir, env.BOOK_PATH ?? '../engine/openings/performance.bin'),
  };
}

export function validateEngineResources(enginePath: string, bookPath: string) {
  for (const [path, mode, label] of [
    [enginePath, constants.X_OK, 'Engine executable'],
    [bookPath, constants.R_OK, 'Opening book'],
  ] as const) {
    try {
      accessSync(path, mode);
      const stat = statSync(path);
      if (!stat.isFile() || !stat.size) throw new Error('expected a nonempty regular file');
      if (mode === constants.R_OK && stat.size > MAX_BOOK_BYTES) throw new Error('managed book exceeds 64 MiB');
      if (mode === constants.R_OK && stat.size % 16 !== 0) throw new Error('incomplete Polyglot entry');
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      throw new Error(`${label} unavailable: ${reason}`);
    }
  }
}

// Read only the application file. Next manages its own mode-specific environment.
export function loadRuntimeConfig(websiteDir: string, shell: Record<string, string | undefined> = process.env) {
  let file: Record<string, string | undefined> = {};
  try {
    file = parseEnv(readFileSync(resolve(websiteDir, '../.env'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const env = { ...file, ...shell };
  if (env.BITBOARD_ENGINE_POOL_MIB !== undefined) {
    console.warn('BITBOARD_ENGINE_POOL_MIB is obsolete and ignored. The server calculates the pool budget automatically.');
  }
  return resolveRuntimeConfig(env, websiteDir);
}
