import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from './stubs.js';

/**
 * Wallet helpers: reuse the configured keypair or generate an ephemeral
 * preview address. Real trading requires the keypair to be funded on mainnet.
 */
export function getOrCreateWallet(config) {
  if (config.keypair) {
    return { keypair: config.keypair, created: false, address: config.keypair.publicKey.toBase58() };
  }
  const secret = new Uint8Array(64);
  crypto.getRandomValues(secret.subarray(0, 32));
  const kp = Keypair.fromSecretKey(secret);
  return { keypair: null, address: kp.publicKey.toBase58(), ephemeral: true };
}

export function exportKeypairFile(filePath) {
  const secret = new Uint8Array(64);
  crypto.getRandomValues(secret);
  const kp = Keypair.fromSecretKey(secret);
  const abs = path.resolve(filePath);
  fs.writeFileSync(abs, JSON.stringify(Array.from(secret)));
  return { address: kp.publicKey.toBase58(), path: abs };
}

export function walletAddress(config) {
  return config.keypair ? config.keypair.publicKey.toBase58() : null;
}
