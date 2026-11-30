// Memory units throughout admission are MiB. The book vector grows while loading.
export const MAX_BOOK_BYTES = 64 * 1024 * 1024;
const NON_TABLE_MIB = 128;
const MAX_HASH_MIB = 64;
const MAX_ENGINES = 4;
const MAX_POOL_MIB = MAX_ENGINES * (MAX_HASH_MIB + NON_TABLE_MIB);

export function engineResourcePolicy(env: Record<string, string | undefined> = {}) {
  function integer(name: string, fallback: number, max: number) {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new Error(`${name} must be an integer from 1 to ${max}.`);
    }
    return value;
  }
  const hashMiB = integer('BITBOARD_HASH_MIB', 32, MAX_HASH_MIB);
  const maxEngines = integer('BITBOARD_ENGINE_COUNT', 2, MAX_ENGINES);
  const poolMiB = integer('BITBOARD_ENGINE_POOL_MIB', 320, MAX_POOL_MIB);
  const perEngineMiB = hashMiB + NON_TABLE_MIB;
  if (maxEngines * perEngineMiB > poolMiB) {
    throw new Error('BITBOARD_ENGINE_POOL_MIB must cover BITBOARD_ENGINE_COUNT × (BITBOARD_HASH_MIB + 128) MiB.');
  }
  return Object.freeze({ hashMiB, maxEngines, poolMiB, perEngineMiB });
}
