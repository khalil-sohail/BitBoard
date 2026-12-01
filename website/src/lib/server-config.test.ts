import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { loadRuntimeConfig, resolveRuntimeConfig, validateEngineResources } from './server-config';

const dir = '/project/website';
assert.deepEqual(resolveRuntimeConfig({}, dir), {
  debug: false,
  engineResources: { hashMiB: 32, maxEngines: 2, poolMiB: 320, perEngineMiB: 160 },
  hostname: '127.0.0.1', port: 3000,
  enginePath: '/project/engine/chess-engine', bookPath: '/project/engine/openings/performance.bin',
});
const overrides = { BITBOARD_HOST: '::1', PORT: '3100', ENGINE_PATH: '../other', BOOK_PATH: 'custom.bin' };
assert.deepEqual(resolveRuntimeConfig(overrides, dir), {
  debug: false,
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
for (let hashMiB = 1; hashMiB <= 64; hashMiB++) {
  for (let maxEngines = 1; maxEngines <= 4; maxEngines++) {
    const perEngineMiB = hashMiB + 128;
    assert.deepEqual(policy({ BITBOARD_HASH_MIB: String(hashMiB), BITBOARD_ENGINE_COUNT: String(maxEngines) }),
      { hashMiB, maxEngines, perEngineMiB, poolMiB: perEngineMiB * maxEngines });
  }
}
for (const name of ['BITBOARD_HASH_MIB', 'BITBOARD_ENGINE_COUNT']) {
  for (const value of ['', ' ', ' 1', 'x', '0', '-1', '2.5', '1e2', 'NaN', 'Infinity', '9007199254740992']) {
    assert.throws(() => policy({ [name]: value }), new RegExp(name));
  }
}
for (const [name, value] of [['BITBOARD_HASH_MIB', '65'], ['BITBOARD_ENGINE_COUNT', '5']]) {
  assert.throws(() => policy({ [name]: value }), new RegExp(name));
}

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

const root = mkdtempSync(join(tmpdir(), 'bitboard-env-'));
try {
  const website = join(root, 'website');
  mkdirSync(website);
  assert.deepEqual(loadRuntimeConfig(website, {}), resolveRuntimeConfig({}, website));
  writeFileSync(join(root, '.env'), [
    'PORT=5100 # local port',
    'ENGINE_PATH="../custom engine"',
    'DEBUG=true',
    'BITBOARD_ENGINE_COUNT=3',
    'BITBOARD_HASH_MIB=8',
  ].join('\n'));
  for (const mode of ['development', 'production']) {
    writeFileSync(join(website, `.env.${mode}.local`), 'BITBOARD_HASH_MIB=64');
    const config = loadRuntimeConfig(website, { NODE_ENV: mode });
    assert.equal(config.port, 5100);
    assert.equal(config.enginePath, join(root, 'custom engine'));
    assert.equal(config.debug, true);
    assert.deepEqual(config.engineResources, { hashMiB: 8, maxEngines: 3, perEngineMiB: 136, poolMiB: 408 });
  }
  assert.equal(loadRuntimeConfig(website, { PORT: '5101' }).port, 5101);
  assert.throws(() => loadRuntimeConfig(website, { PORT: '' }), /PORT/);
  assert.equal(loadRuntimeConfig(website, { BITBOARD_ENGINE_COUNT: '4' }).engineResources.poolMiB, 544);
  assert.throws(() => loadRuntimeConfig(website, { DEBUG: 'yes' }), /DEBUG/);

  const warn = mock.method(console, 'warn', () => {});
  try {
    assert.equal(loadRuntimeConfig(website, {}).engineResources.poolMiB, 408);
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(loadRuntimeConfig(website, { BITBOARD_ENGINE_POOL_MIB: '1' }).engineResources.poolMiB, 408);
    writeFileSync(join(root, '.env'), 'BITBOARD_ENGINE_POOL_MIB=obsolete-probe');
    assert.equal(loadRuntimeConfig(website, {}).engineResources.poolMiB, 320);
    assert.equal(warn.mock.callCount(), 2);
    for (const call of warn.mock.calls) {
      assert.deepEqual(call.arguments, ['BITBOARD_ENGINE_POOL_MIB is obsolete and ignored. The server calculates the pool budget automatically.']);
    }
  } finally {
    warn.mock.restore();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log('server-config tests passed');
