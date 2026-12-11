// Pure-JS base58 (Bitcoin/Solana alphabet) — zero dependencies.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ALPHA_MAP = {};
for (let i = 0; i < ALPHABET.length; i++) ALPHA_MAP[ALPHABET[i]] = i;

export function encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] * 256;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i]];
  return out;
}

export function decode(str) {
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  const bytes = []; // little-endian digits
  for (let i = zeros; i < str.length; i++) {
    const value = ALPHA_MAP[str[i]];
    if (value === undefined) throw new Error(`Invalid base58 character: ${str[i]}`);
    let carry = value;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--; // drop high-order zero digits
  const out = new Uint8Array(zeros + end);
  for (let i = 0; i < end; i++) out[zeros + i] = bytes[end - 1 - i];
  return out;
}

export default { encode, decode };
