import assert from "node:assert/strict";
import { test } from "node:test";

import { HashGenerator } from "../dist/index.js";

test("HASH_ALGORITHM is sha256", () => {
  assert.equal(HashGenerator.HASH_ALGORITHM, "sha256");
});

test("generateHash returns 64 lowercase hex characters", () => {
  assert.match(HashGenerator.generateHash("test data"), /^[0-9a-f]{64}$/);
});

test("generateHash is deterministic and differs for different inputs", () => {
  assert.equal(HashGenerator.generateHash("hello world"), HashGenerator.generateHash("hello world"));
  assert.notEqual(HashGenerator.generateHash("hello"), HashGenerator.generateHash("world"));
});

test("generateHash gives the same hash for a string and its UTF-8 bytes", () => {
  assert.equal(HashGenerator.generateHash("test data"), HashGenerator.generateHash(new TextEncoder().encode("test data")));
  assert.equal(HashGenerator.generateHash("이슬"), HashGenerator.generateHash(Buffer.from("이슬", "utf-8")));
});

test("generateHash matches known SHA256 values (same as the Python tests)", () => {
  assert.equal(HashGenerator.generateHash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(
    HashGenerator.generateHash("hello world"),
    "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
  );
});
