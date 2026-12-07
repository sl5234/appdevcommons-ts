import assert from "node:assert/strict";
import { test } from "node:test";

import { UniqueIdGenerator } from "../dist/index.js";

test("generateId returns 32 lowercase hex characters", () => {
  assert.match(UniqueIdGenerator.generateId(), /^[0-9a-f]{32}$/);
});

test("generateId returns a different id each time", () => {
  const ids = new Set(Array.from({ length: 1000 }, () => UniqueIdGenerator.generateId()));
  assert.equal(ids.size, 1000);
});
