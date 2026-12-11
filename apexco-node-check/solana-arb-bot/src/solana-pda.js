import { createHash } from 'node:crypto';
import { decode as decodeBase58, encode as encodeBase58 } from './bs58.js';

const FIELD_P = (1n << 255n) - 19n;
const EDWARDS_D = mod(-121665n * modPow(121666n, FIELD_P - 2n));

export const PUMP_BONDING_CURVE_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMP_SWAP_PROGRAM_ID = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const PUMP_FEES_PROGRAM_ID = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';

function mod(value, modulus = FIELD_P) {
  const result = value % modulus;
  return result < 0n ? result + modulus : result;
}

function modPow(base, exponent, modulus = FIELD_P) {
  let x = mod(base, modulus);
  let power = exponent;
  let result = 1n;
  while (power > 0n) {
    if (power & 1n) result = (result * x) % modulus;
    x = (x * x) % modulus;
    power >>= 1n;
  }
  return result;
}

function isEd25519Point(compressed) {
  if (!Buffer.isBuffer(compressed) || compressed.length !== 32) return false;
  const bytes = Buffer.from(compressed);
  const sign = bytes[31] >> 7;
  bytes[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) y = (y << 8n) + BigInt(bytes[i]);
  if (y >= FIELD_P) return false;
  const ySquared = (y * y) % FIELD_P;
  const numerator = mod(ySquared - 1n);
  const denominator = mod(EDWARDS_D * ySquared + 1n);
  if (denominator === 0n) return false;
  const xSquared = (numerator * modPow(denominator, FIELD_P - 2n)) % FIELD_P;
  const legendre = modPow(xSquared, (FIELD_P - 1n) / 2n);
  if (xSquared !== 0n && legendre !== 1n) return false;
  return !(xSquared === 0n && sign === 1);
}

export function createProgramAddress(seeds, programId) {
  if (!Array.isArray(seeds) || seeds.length > 16) throw new Error('invalid_pda_seed_count');
  const normalized = seeds.map((seed) => Buffer.from(seed));
  if (normalized.some((seed) => seed.length > 32)) throw new Error('invalid_pda_seed_length');
  const programBytes = Buffer.isBuffer(programId) ? programId : decodeBase58(programId);
  if (programBytes.length !== 32) throw new Error('invalid_pda_program_id');
  const hash = createHash('sha256')
    .update(Buffer.concat([...normalized, programBytes, Buffer.from('ProgramDerivedAddress')]))
    .digest();
  if (isEd25519Point(hash)) throw new Error('pda_on_curve');
  return encodeBase58(hash);
}

export function findProgramAddress(seeds, programId) {
  if (!Array.isArray(seeds) || seeds.length >= 16) throw new Error('invalid_pda_seed_count');
  for (let bump = 255; bump >= 0; bump -= 1) {
    try {
      const address = createProgramAddress([...seeds, Buffer.from([bump])], programId);
      return { address, bump };
    } catch (error) {
      if (error?.message !== 'pda_on_curve') throw error;
    }
  }
  throw new Error('unable_to_find_program_address');
}

export function derivePumpPoolAuthority(baseMint) {
  return findProgramAddress(
    [Buffer.from('pool-authority'), decodeBase58(baseMint)],
    PUMP_BONDING_CURVE_PROGRAM_ID,
  );
}

export function derivePumpSwapGlobalConfig() {
  return findProgramAddress([Buffer.from('global_config')], PUMP_SWAP_PROGRAM_ID);
}

export function derivePumpSwapFeeConfig() {
  return findProgramAddress(
    [Buffer.from('fee_config'), decodeBase58(PUMP_SWAP_PROGRAM_ID)],
    PUMP_FEES_PROGRAM_ID,
  );
}


export function derivePumpSwapPool(index, creator, baseMint, quoteMint) {
  if (!Number.isInteger(index) || index < 0 || index > 65_535) throw new Error('invalid_pumpswap_pool_index');
  const indexSeed = Buffer.alloc(2);
  indexSeed.writeUInt16LE(index);
  return findProgramAddress(
    [
      Buffer.from('pool'),
      indexSeed,
      decodeBase58(creator),
      decodeBase58(baseMint),
      decodeBase58(quoteMint),
    ],
    PUMP_SWAP_PROGRAM_ID,
  );
}
