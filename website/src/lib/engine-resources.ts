// Memory units throughout admission are MiB. The book vector grows while loading.
export const MAX_BOOK_BYTES = 64 * 1024 * 1024;
export const NON_TABLE_MIB = 128;
const MAX_HASH_MIB = 64;
const MAX_ENGINES = 4;
const MAX_POOL_MIB = 768;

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
  const perEngineMiB = hashMiB + NON_TABLE_MIB;
  const poolMiB = perEngineMiB * maxEngines;
  if (!Number.isSafeInteger(poolMiB) || poolMiB > MAX_POOL_MIB) {
    throw new Error(`Managed engine reservations must fit within ${MAX_POOL_MIB} MiB. Reduce BITBOARD_HASH_MIB or BITBOARD_ENGINE_COUNT.`);
  }
  return Object.freeze({ hashMiB, maxEngines, poolMiB, perEngineMiB });
}
