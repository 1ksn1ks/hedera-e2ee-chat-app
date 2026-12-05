import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import _sodium from 'libsodium-wrappers-sumo';
import { HYBRID_MIN_BYTES, deriveMlkem, openHybrid, sealHybrid } from './pqCrypto.ts';
import { decryptMessage, encryptMessage, parsePrivateKey, parsePublicKey } from './sodium.ts';

await _sodium.ready;
const sodium = _sodium;

// Cross-repo check imports the Globe map's own sodium.js from the
// step_by_step checkout next to this repo; skipped when it is not there.
const GLOBE_SODIUM = resolve(process.cwd(), '../step_by_step/sodium.js');
const NO_GLOBE = existsSync(GLOBE_SODIUM) ? false : 'needs the step_by_step checkout next to this repo';

// A fresh Ed25519 topic key in the DER hex the apps store.
function freshKey(): { privDer: string; pubDer: string } {
  const pair = sodium.crypto_sign_keypair();
  return {
    privDer: '302e020100300506032b657004220420' + sodium.to_hex(pair.privateKey.slice(0, 32)),
    pubDer: '302a300506032b6570032100' + sodium.to_hex(pair.publicKey),
  };
}

async function mlkemPubFor(privDer: string): Promise<Uint8Array> {
  return (await deriveMlkem(parsePrivateKey(privDer).slice(0, 32))).publicKey;
}

test('hybrid seal/open round trip with a runtime key', async () => {
  const key = freshKey();
  const sk64 = parsePrivateKey(key.privDer);
  const plain = '\u001echat1\n{"text":"pq ✓ hello"}';
  const sealed = await sealHybrid(plain, parsePublicKey(key.pubDer), await mlkemPubFor(key.privDer));
  assert.equal(sealed.v, 2);
  assert.equal(sealed.alg, 'hybrid');
  assert.equal(sodium.from_base64(sealed.ciphertext).length, HYBRID_MIN_BYTES + sodium.from_string(plain).length);
  assert.equal(sodium.to_string(await openHybrid(sealed, sk64)), plain);
  // Through the app's reader, after a JSON round trip like the wire.
  assert.equal(await decryptMessage(JSON.parse(JSON.stringify(sealed)), sk64), plain);
});

test('a different key, a flipped byte, or a short blob fails', async () => {
  const key = freshKey();
  const other = freshKey();
  const sealed = await sealHybrid('secret', parsePublicKey(key.pubDer), await mlkemPubFor(key.privDer));
  await assert.rejects(decryptMessage(sealed, parsePrivateKey(other.privDer)));
  const blob = sodium.from_base64(sealed.ciphertext);
  blob[blob.length - 1] ^= 1;
  await assert.rejects(decryptMessage({ ...sealed, ciphertext: sodium.to_base64(blob) }, parsePrivateKey(key.privDer)));
  const short = sodium.to_base64(blob.slice(0, HYBRID_MIN_BYTES - 1));
  await assert.rejects(decryptMessage({ ...sealed, ciphertext: short }, parsePrivateKey(key.privDer)));
  await assert.rejects(decryptMessage({ ...sealed, alg: 'other' }, parsePrivateKey(key.privDer)));
});

test('a classic { ciphertext } from encryptMessage still opens', async () => {
  const key = freshKey();
  const sealed = await encryptMessage('classic text', parsePublicKey(key.pubDer));
  assert.deepEqual(Object.keys(sealed), ['ciphertext']);
  assert.equal(await decryptMessage(sealed, parsePrivateKey(key.privDer)), 'classic text');
});

test('an unknown v throws', async () => {
  const key = freshKey();
  const sealed = await encryptMessage('classic text', parsePublicKey(key.pubDer));
  await assert.rejects(decryptMessage({ ...sealed, v: 1 }, parsePrivateKey(key.privDer)), /Unknown encryption version/);
  await assert.rejects(decryptMessage({ ...sealed, v: 3 }, parsePrivateKey(key.privDer)), /Unknown encryption version/);
});

test('Globe encryptMessagePq opens here, and the derived ML-KEM key matches', { skip: NO_GLOBE }, async () => {
  const globe = await import(pathToFileURL(GLOBE_SODIUM).href);
  const key = freshKey();
  const pin = globe.mlkemPinFields(key.privDer);
  const globePub = sodium.from_base64(pin.mlkemPublicKey);
  assert.deepEqual(globePub, await mlkemPubFor(key.privDer));
  assert.equal(pin.mlkemFor, sodium.to_hex(parsePublicKey(key.pubDer)));
  const plain = JSON.stringify({ marker: { data: { title: 'from globe', msg: 'hi' } } });
  const sealed = await globe.encryptMessagePq(plain, parsePublicKey(key.pubDer), globePub);
  assert.equal(await decryptMessage(sealed, parsePrivateKey(key.privDer)), plain);
  // And the other way: this app's test seal opens with the Globe reader.
  const back = await sealHybrid('from the app', parsePublicKey(key.pubDer), globePub);
  assert.equal(await globe.decryptMessage(back, globe.parsePrivateKey(key.privDer)), 'from the app');
});
