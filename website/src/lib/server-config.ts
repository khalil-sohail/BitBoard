import { loadEnvConfig } from '@next/env';
import { accessSync, constants, statSync } from 'node:fs';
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
  return {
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
      if (path === bookPath && stat.size > MAX_BOOK_BYTES) throw new Error('managed book exceeds 64 MiB');
      if (path === bookPath && stat.size % 16 !== 0) throw new Error('incomplete Polyglot entry');
    } catch (error) {
      throw new Error(`${label} unavailable at ${path}: ${(error as Error).message}`);
    }
  }
}

export function loadServerEnvironment(projectDir: string, devMode: boolean, forceReload = false) {
  const result = loadEnvConfig(projectDir, devMode, console, forceReload);
  return { loadedFiles: result.loadedEnvFiles.map(file => file.path) };
}
