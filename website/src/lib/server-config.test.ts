import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetEnv, updateInitialEnv } from '@next/env';
import { loadServerEnvironment, resolveRuntimeConfig, validateEngineResources } from './server-config';

const dir = '/project/website';
assert.deepEqual(resolveRuntimeConfig({}, dir), {
  engineResources: { hashMiB: 32, maxEngines: 2, poolMiB: 320, perEngineMiB: 160 },
  hostname: '127.0.0.1', port: 3000,
  enginePath: '/project/engine/chess-engine', bookPath: '/project/engine/openings/performance.bin',
});
const overrides = { BITBOARD_HOST: '::1', PORT: '3100', ENGINE_PATH: '../other', BOOK_PATH: 'custom.bin' };
assert.deepEqual(resolveRuntimeConfig(overrides, dir), {
  engineResources: { hashMiB: 32, maxEngines: 2, poolMiB: 320, perEngineMiB: 160 },
  hostname: '::1', port: 3100, enginePath: '/project/other', bookPath: dir + '/custom.bin',
});
for (const port of ['', '0', '-1', '3000.5', '3e3', '0xBB8', 'abc', '65536', ' 3000', '3000 ', 'Infinity']) {
  assert.throws(() => resolveRuntimeConfig({ PORT: port }, dir), /PORT must be an integer/);
}
assert.throws(() => resolveRuntimeConfig({ BITBOARD_HOST: ' ' }, dir), /BITBOARD_HOST/);
assert.throws(() => validateEngineResources(dir + '/absent', ''), /Engine executable unavailable/);
assert.throws(() => validateEngineResources(process.execPath, dir + '/absent'), /Opening book unavailable/);

const policy = (env: Record<string, string>) => resolveRuntimeConfig(env, dir).engineResources;
assert.deepEqual(policy({ BITBOARD_HASH_MIB: '64', BITBOARD_ENGINE_COUNT: '4', BITBOARD_ENGINE_POOL_MIB: '768' }),
  { hashMiB: 64, maxEngines: 4, poolMiB: 768, perEngineMiB: 192 });
assert.equal(policy({ BITBOARD_HASH_MIB: '1', BITBOARD_ENGINE_COUNT: '1', BITBOARD_ENGINE_POOL_MIB: '129' }).perEngineMiB, 129);
for (const name of ['BITBOARD_HASH_MIB', 'BITBOARD_ENGINE_COUNT', 'BITBOARD_ENGINE_POOL_MIB']) {
  for (const value of ['', ' ', ' 1', 'x', '0', '-1', '2.5', '1e2', 'NaN', 'Infinity', '9007199254740992']) {
    assert.throws(() => policy({ [name]: value }), new RegExp(name));
  }
}
for (const [name, value] of [['BITBOARD_HASH_MIB', '65'], ['BITBOARD_ENGINE_COUNT', '5'], ['BITBOARD_ENGINE_POOL_MIB', '769']]) {
  assert.throws(() => policy({ [name]: value }), new RegExp(name));
}
assert.throws(() => policy({ BITBOARD_ENGINE_POOL_MIB: '319' }), /must cover/);

const bookDir = mkdtempSync(join(tmpdir(), 'bitboard-book-'));
try {
  const book = join(bookDir, 'fixture.bin');
  writeFileSync(book, Buffer.alloc(16));
  validateEngineResources(process.execPath, book);
  // Sparse metadata tests the size boundary without materializing book entries.
  truncateSync(book, 64 * 1024 * 1024);
  validateEngineResources(process.execPath, book);
  truncateSync(book, 64 * 1024 * 1024 + 16);
  assert.throws(() => validateEngineResources(process.execPath, book), /exceeds 64 MiB/);
} finally {
  rmSync(bookDir, { recursive: true, force: true });
}

function loadedFilesFor(
  files: Record<string, string>,
  devMode: boolean,
  env: Record<string, string | undefined> = {},
): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'bitboard-env-'));
  const managedKeys = [
    'PORT',
    'BITBOARD_HOST',
    'NODE_ENV',
    '__NEXT_PROCESSED_ENV',
  ];
  const originalEnv = new Map(managedKeys.map((key) => [key, process.env[key]]));

  try {
    for (const [file, contents] of Object.entries(files)) {
      writeFileSync(join(dir, file), contents);
    }

    for (const key of managedKeys) {
      delete process.env[key];
    }

    Object.assign(process.env, {
      NODE_ENV: devMode ? 'development' : 'production',
      ...env,
    });
    updateInitialEnv({
      PORT: process.env.PORT,
      BITBOARD_HOST: process.env.BITBOARD_HOST,
      NODE_ENV: process.env.NODE_ENV,
      __NEXT_PROCESSED_ENV: undefined,
    });

    return loadServerEnvironment(dir, devMode, true).loadedFiles;
  } finally {
    resetEnv();
    for (const key of managedKeys) {
      const value = originalEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function testLoadingBehavior(): void {
  assert.deepEqual(
    loadedFilesFor({
      '.env': 'PORT=5100\n',
      '.env.development': 'PORT=5101\n',
    }, true),
    ['.env.development', '.env'],
  );

  assert.deepEqual(
    loadedFilesFor({
      '.env': 'PORT=5100\n',
      '.env.production': 'PORT=5102\n',
    }, false),
    ['.env.production', '.env'],
  );

  assert.deepEqual(
    loadedFilesFor({
      '.env': 'PORT=5100\n',
    }, true),
    ['.env'],
  );

  assert.deepEqual(
    loadedFilesFor({
      '.env': 'PORT=5100\n',
      '.env.local': 'PORT=5101\n',
      '.env.development': 'PORT=5102\n',
      '.env.development.local': 'PORT=5103\n',
    }, true),
    ['.env.development.local', '.env.local', '.env.development', '.env'],
  );
}

testLoadingBehavior();
console.log('server-config tests passed');
