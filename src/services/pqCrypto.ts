// Post-quantum hybrid seal (v2), wire-compatible with the Globe map
// (step_by_step/sodium.js encryptMessagePq). This app only READS v2: the
// send path stays on the classic crypto_box_seal. sealHybrid is for tests.
//   blob = eph X25519 pub (32) || ML-KEM-768 ciphertext (1088) || nonce (24)
//          || XChaCha20-Poly1305 ciphertext with its 16-byte tag
//   key  = generichash(32, label || ssX || ssK || eph pub || ML-KEM ciphertext)
// Nothing here logs a key, a shared secret, or plaintext.
import _sodium from 'libsodium-wrappers-sumo';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';

type Sodium = typeof _sodium;

let sodium: Sodium = _sodium;
const pqReadyPromise: Promise<void> = _sodium.ready.then(() => {
  sodium = _sodium;
});

export function pqReady(): Promise<void> {
  return pqReadyPromise;
}

const MLKEM_SEED_LABEL = 'hedera-e2ee/mlkem768/v1';
const HYBRID_KEY_LABEL = 'hedera-e2ee/hybrid/v1';
const EPH_BYTES = 32;
const MLKEM_CIPHER_BYTES = 1088;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
export const HYBRID_MIN_BYTES = EPH_BYTES + MLKEM_CIPHER_BYTES + NONCE_BYTES + TAG_BYTES;

export interface HybridSealed {
  v: 2;
  alg: 'hybrid';
  ciphertext: string;
}

export interface MlkemKeypair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

// Computed once per seed. Keyed by a hash of the seed, never the seed itself.
const derived = new Map<string, MlkemKeypair>();

export async function deriveMlkem(seed32: Uint8Array): Promise<MlkemKeypair> {
  await pqReadyPromise;
  const id = sodium.to_hex(sodium.crypto_generichash(16, seed32, null));
  const hit = derived.get(id);
  if (hit) return hit;
  const seed64 = sodium.crypto_generichash(64, sodium.from_string(MLKEM_SEED_LABEL), seed32);
  const keypair = ml_kem768.keygen(seed64);
  sodium.memzero(seed64);
  derived.set(id, keypair);
  return keypair;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function hybridKey(ssX: Uint8Array, ssK: Uint8Array, ephPublic: Uint8Array, cipherText: Uint8Array): Uint8Array {
  const input = concatBytes(sodium.from_string(HYBRID_KEY_LABEL), ssX, ssK, ephPublic, cipherText);
  const key = sodium.crypto_generichash(32, input, null);
  sodium.memzero(input);
  return key;
}

// Test only: this app never sends v2.
export async function sealHybrid(
  plain: string,
  edPub32: Uint8Array,
  mlkemPub: Uint8Array
): Promise<HybridSealed> {
  await pqReadyPromise;
  const eph = sodium.crypto_box_keypair();
  const xpk = sodium.crypto_sign_ed25519_pk_to_curve25519(edPub32);
  const ssX = sodium.crypto_scalarmult(eph.privateKey, xpk);
  const { cipherText, sharedSecret: ssK } = ml_kem768.encapsulate(mlkemPub);
  const key = hybridKey(ssX, ssK, eph.publicKey, cipherText);
  sodium.memzero(ssX);
  sodium.memzero(ssK);
  sodium.memzero(eph.privateKey);
  const nonce = sodium.randombytes_buf(NONCE_BYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    sodium.from_string(plain),
    null,
    null,
    nonce,
    key
  );
  sodium.memzero(key);
  return { v: 2, alg: 'hybrid', ciphertext: sodium.to_base64(concatBytes(eph.publicKey, cipherText, nonce, ct)) };
}

// Returns the plaintext bytes. Throws on any failure.
export async function openHybrid(
  obj: { ciphertext: string; v?: number; alg?: string },
  sk64: Uint8Array
): Promise<Uint8Array> {
  await pqReadyPromise;
  if (!obj || obj.v !== 2 || obj.alg !== 'hybrid' || typeof obj.ciphertext !== 'string') {
    throw new Error('Not a hybrid message');
  }
  const blob = sodium.from_base64(obj.ciphertext);
  if (blob.length < HYBRID_MIN_BYTES) throw new Error('Hybrid message too short');
  let at = 0;
  const eph = blob.slice(at, (at += EPH_BYTES));
  const cipherText = blob.slice(at, (at += MLKEM_CIPHER_BYTES));
  const nonce = blob.slice(at, (at += NONCE_BYTES));
  const ct = blob.slice(at);
  const xsk = sodium.crypto_sign_ed25519_sk_to_curve25519(sk64);
  const ssX = sodium.crypto_scalarmult(xsk, eph);
  sodium.memzero(xsk);
  const seed32 = sk64.slice(0, 32);
  const { secretKey } = await deriveMlkem(seed32);
  sodium.memzero(seed32);
  const ssK = ml_kem768.decapsulate(cipherText, secretKey);
  const key = hybridKey(ssX, ssK, eph, cipherText);
  sodium.memzero(ssX);
  sodium.memzero(ssK);
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, null, nonce, key);
  } catch {
    throw new Error('Decryption failed');
  } finally {
    sodium.memzero(key);
  }
}
