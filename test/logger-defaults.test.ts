// In its own file because it needs a process where logging was never configured or shut down.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { getLogger, shutdownLogging } from "../dist/index.js";

test("without configureLogging, the first line applies the defaults", (t) => {
  const originalDir = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "logger-test-"));
  t.after(() => {
    shutdownLogging();
    process.chdir(originalDir);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);

  const logger = getLogger("app.default");
  assert.equal(existsSync("logs"), false);
  logger.info("default");
  assert.equal(JSON.parse(readFileSync(join("logs", "app.default.log"), "utf-8")).message, "default");
});
