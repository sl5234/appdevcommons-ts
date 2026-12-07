import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { KMSEncryptor } from "../dist/index.js";

const KEY_ARN = "arn:aws:kms:us-east-1:123456789012:key/abc123";
const bytes = (s: string) => new TextEncoder().encode(s);

function fakeKms(responses: { encrypt?: object; decrypt?: object }) {
  return {
    encrypt: mock.fn(async (_input: { KeyId: string; Plaintext: Uint8Array }) => responses.encrypt ?? {}),
    decrypt: mock.fn(async (_input: { CiphertextBlob: Uint8Array }) => responses.decrypt ?? {}),
  };
}

test("encrypt encodes string plaintext as UTF-8 and sends the key ARN", async () => {
  const kms = fakeKms({ encrypt: { CiphertextBlob: bytes("encrypted_data") } });
  const result = await KMSEncryptor.encrypt("test plaintext", KEY_ARN, kms);
  assert.deepEqual(result, bytes("encrypted_data"));
  assert.equal(kms.encrypt.mock.callCount(), 1);
  assert.deepEqual(kms.encrypt.mock.calls[0].arguments[0], { KeyId: KEY_ARN, Plaintext: bytes("test plaintext") });
});

test("encrypt passes bytes plaintext through unchanged", async () => {
  const kms = fakeKms({ encrypt: { CiphertextBlob: bytes("encrypted_data") } });
  const plaintext = bytes("test plaintext");
  await KMSEncryptor.encrypt(plaintext, KEY_ARN, kms);
  assert.equal(kms.encrypt.mock.calls[0].arguments[0].Plaintext, plaintext);
});

test("decrypt sends only the ciphertext, not the key ARN", async () => {
  const kms = fakeKms({ decrypt: { Plaintext: bytes("decrypted_data") } });
  const result = await KMSEncryptor.decrypt(bytes("encrypted_blob"), KEY_ARN, kms);
  assert.deepEqual(result, bytes("decrypted_data"));
  assert.deepEqual(kms.decrypt.mock.calls[0].arguments[0], { CiphertextBlob: bytes("encrypted_blob") });
});

test("encrypt and decrypt round-trip", async () => {
  const kms = fakeKms({ encrypt: { CiphertextBlob: bytes("mock_ciphertext") }, decrypt: { Plaintext: bytes("test data") } });
  const encrypted = await KMSEncryptor.encrypt("test data", KEY_ARN, kms);
  const decrypted = await KMSEncryptor.decrypt(encrypted, KEY_ARN, kms);
  assert.equal(new TextDecoder().decode(decrypted), "test data");
});

test("encrypt and decrypt throw when KMS returns no data", async () => {
  const kms = fakeKms({});
  await assert.rejects(KMSEncryptor.encrypt("x", KEY_ARN, kms), /no CiphertextBlob/);
  await assert.rejects(KMSEncryptor.decrypt(bytes("x"), KEY_ARN, kms), /no Plaintext/);
});
