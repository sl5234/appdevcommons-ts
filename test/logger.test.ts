import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";

import {
  bindContext,
  cleanupExpiredTraces,
  configureLogging,
  getLogger,
  getRequestId,
  getTraceId,
  LogMode,
  Redactor,
  setRequestId,
  setTraceId,
  shutdownLogging,
  traceContext,
} from "../dist/index.js";

let dir: string;

beforeEach(() => {
  shutdownLogging();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "logger-test-")));
});

afterEach(() => {
  shutdownLogging();
  mock.timers.reset();
  mock.restoreAll();
  rmSync(dir, { recursive: true, force: true });
});

function readLines(...path: string[]): Record<string, any>[] {
  return readFileSync(join(...path), "utf-8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const messages = (...path: string[]) => readLines(...path).map((line) => line.message);
const mode = (...path: string[]) => statSync(join(...path)).mode & 0o777;

/** Finds a trace file in any date folder under `root`. */
function findTraceFile(root: string, traceId: string): string {
  const matches = readdirSync(root)
    .map((date) => join(root, date, `${traceId}.log`))
    .filter((path) => existsSync(path));
  assert.equal(matches.length, 1);
  return matches[0];
}

function configureModuleMode(): void {
  configureLogging({ logDir: dir, mode: "module", service: "svc", env: "test" });
}

function configureTraceMode(): void {
  configureLogging({ logDir: dir, mode: LogMode.TRACE, service: "svc", env: "test" });
}

describe("module mode", () => {
  test("each module gets its own file", () => {
    configureModuleMode();
    getLogger("app.billing").info("billing line");
    getLogger("app.users").info("users line");
    assert.deepEqual(messages(dir, "app.billing.log"), ["billing line"]);
    assert.deepEqual(messages(dir, "app.users.log"), ["users line"]);
  });

  test("a group shares one file, and the first group for a name is kept", () => {
    configureModuleMode();
    getLogger("app.billing", { group: "payments" }).info("one");
    getLogger("app.refunds", { group: "payments" }).info("two");
    getLogger("app.billing").info("three");
    const lines = readLines(dir, "payments.log");
    assert.deepEqual(lines.map((line) => line.message), ["one", "two", "three"]);
    assert.deepEqual(lines.map((line) => line.logger), ["app.billing", "app.refunds", "app.billing"]);
  });

  test("a line has all fields, in the same order as in Python", () => {
    configureModuleMode();
    function charge() {
      getLogger("app.fields").info("hello 이슬", { context: { amount: 12.5 } });
    }
    charge();
    const [line] = readLines(dir, "app.fields.log");
    assert.deepEqual(Object.keys(line), [
      "log_id", "event_timestamp", "log_timestamp", "level", "message", "trace_id", "request_id",
      "service", "env", "logger", "file", "function", "line", "context",
    ]);
    assert.match(line.log_id, /^[0-9a-f]{32}$/);
    assert.match(line.log_timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(line.message, "hello 이슬");
    assert.equal(line.level, "INFO");
    assert.equal(line.trace_id, null);
    assert.equal(line.service, "svc");
    assert.equal(line.env, "test");
    assert.equal(line.logger, "app.fields");
    assert.equal(line.file, "logger.test.ts");
    assert.equal(line.function, "charge");
    assert.equal(typeof line.line, "number");
    assert.deepEqual(line.context, { amount: 12.5 });
  });

  test("the function name is the method name, also after an await", async () => {
    configureModuleMode();
    class Billing {
      async refund() {
        await nextTick();
        getLogger("app.method").info("x");
      }
    }
    await new Billing().refund();
    assert.equal(readLines(dir, "app.method.log")[0].function, "refund");
  });

  test("eventTimestamp defaults to the log time and can be given", () => {
    configureModuleMode();
    const logger = getLogger("app.ts");
    logger.info("default");
    logger.info("given", { eventTimestamp: new Date("2026-01-02T03:04:05.678+09:00") });
    const lines = readLines(dir, "app.ts.log");
    assert.equal(lines[0].event_timestamp, lines[0].log_timestamp);
    assert.equal(lines[1].event_timestamp, "2026-01-01T18:04:05.678Z");
  });

  test("lines below the level are dropped", () => {
    configureLogging({ logDir: dir, level: "WARNING" });
    const logger = getLogger("app.level");
    logger.debug("dropped");
    logger.info("dropped");
    logger.warning("kept");
    logger.error("kept");
    logger.critical("kept");
    assert.deepEqual(readLines(dir, "app.level.log").map((line) => line.level), ["WARNING", "ERROR", "CRITICAL"]);
  });

  test("debug lines are written at DEBUG level", () => {
    configureLogging({ logDir: dir, level: "DEBUG" });
    getLogger("app.debug").debug("debug line");
    assert.equal(readLines(dir, "app.debug.log")[0].level, "DEBUG");
  });

  test("an exception is recorded with its causes", () => {
    configureModuleMode();
    getLogger("app.err").exception("failed", new TypeError("boom", { cause: new Error("root password=x") }));
    getLogger("app.err").error("failed", { error: "just a string" });
    const [line, stringLine] = readLines(dir, "app.err.log");
    assert.equal(line.level, "ERROR");
    assert.match(line.exception, /^TypeError: boom\n\s+at /);
    assert.match(line.exception, /\nCaused by: Error: root password=\[REDACTED\]\n/);
    assert.equal(stringLine.exception, "just a string");
  });

  test("stackInfo records the call's stack", () => {
    configureModuleMode();
    getLogger("app.stack").info("x", { stackInfo: true });
    assert.match(readLines(dir, "app.stack.log")[0].stack, /^\s+at .*logger\.test\.ts/);
  });

  test("files are not created until written", () => {
    configureModuleMode();
    getLogger("app.lazy");
    assert.deepEqual(readdirSync(dir), ["sensitive"]);
    assert.deepEqual(readdirSync(join(dir, "sensitive")), []);
  });

  test("reconfiguring moves existing loggers", () => {
    configureLogging({ logDir: join(dir, "first") });
    const logger = getLogger("app.move");
    logger.info("first");
    configureLogging({ logDir: join(dir, "second") });
    logger.info("second");
    assert.deepEqual(messages(dir, "first", "app.move.log"), ["first"]);
    assert.deepEqual(messages(dir, "second", "app.move.log"), ["second"]);
  });

  test("lines logged after shutdown are dropped", () => {
    configureModuleMode();
    const logger = getLogger("app.late");
    logger.info("kept");
    shutdownLogging();
    logger.info("dropped");
    assert.deepEqual(messages(dir, "app.late.log"), ["kept"]);
  });

  test("a line that can't be written is reported, not thrown", () => {
    configureModuleMode();
    const report = mock.method(console, "error", () => {});
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    getLogger("app.circular").info("private text", { context: circular });
    assert.equal(report.mock.callCount(), 1);
    assert.doesNotMatch(String(report.mock.calls[0].arguments[0]), /private text/);
  });
});

describe("daily rotation", () => {
  test("rotates at midnight UTC and keeps the newest files", () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T12:00:00Z") });
    configureLogging({ logDir: dir, retentionDays: 2 });
    const logger = getLogger("app");
    for (const day of ["16", "17", "18", "19"]) {
      mock.timers.setTime(new Date(`2026-12-${day}T12:00:00Z`).getTime());
      logger.info(day);
      logger.info(`${day} again`);
    }
    assert.deepEqual(readdirSync(dir).sort(), ["app.log", "app.log.2026-12-17", "app.log.2026-12-18", "sensitive"]);
    assert.deepEqual(messages(dir, "app.log.2026-12-18"), ["18", "18 again"]);
    assert.deepEqual(messages(dir, "app.log"), ["19", "19 again"]);
  });

  test("rotates a file left by an earlier run", () => {
    const path = join(dir, "app.log");
    writeFileSync(path, '{"message":"old"}\n');
    utimesSync(path, new Date("2026-12-18T12:00:00Z"), new Date("2026-12-18T12:00:00Z"));
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T12:00:00Z") });
    configureLogging({ logDir: dir });
    getLogger("app").info("new");
    assert.deepEqual(messages(dir, "app.log.2026-12-18"), ["old"]);
    assert.deepEqual(messages(path), ["new"]);
  });

  test("does not overwrite a file another process already rotated", () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-18T12:00:00Z") });
    configureLogging({ logDir: dir });
    const logger = getLogger("app");
    logger.info("before");
    writeFileSync(join(dir, "app.log.2026-12-18"), '{"message":"rotated elsewhere"}\n');
    mock.timers.setTime(new Date("2026-12-19T12:00:00Z").getTime());
    logger.info("after");
    assert.deepEqual(messages(dir, "app.log.2026-12-18"), ["rotated elsewhere"]);
    assert.deepEqual(messages(dir, "app.log"), ["before", "after"]);
  });
});

describe("sensitive lines and redaction", () => {
  test("sensitive lines go only to the sensitive folder", () => {
    configureModuleMode();
    const logger = getLogger("app.secret");
    logger.info("public");
    logger.error("private", { sensitive: true });
    assert.deepEqual(messages(dir, "app.secret.log"), ["public"]);
    assert.deepEqual(messages(dir, "sensitive", "app.secret.log"), ["private"]);
  });

  test("sensitive files are readable by the owner only", () => {
    configureModuleMode();
    getLogger("app.secret").info("private", { sensitive: true });
    assert.equal(mode(dir, "sensitive"), 0o700);
    assert.equal(mode(dir, "sensitive", "app.secret.log"), 0o600);
  });

  test("normal lines are redacted", () => {
    configureModuleMode();
    getLogger("app.redact").info("user a@b.com sent Bearer abc.def password=hunter2", {
      context: { api_key: "k-123", note: "card 4242 4242 4242 4242" },
    });
    const [line] = readLines(dir, "app.redact.log");
    assert.equal(line.message, "user [REDACTED_EMAIL] sent Bearer [REDACTED] password=[REDACTED]");
    assert.deepEqual(line.context, { api_key: "[REDACTED]", note: "card [REDACTED_CARD]" });
  });

  test("class instances, errors, maps and sets in context are redacted too", () => {
    configureModuleMode();
    class Login {
      user = "a@b.com";
      password = "hunter2";
    }
    getLogger("app.redact").info("x", {
      context: {
        login: new Login(),
        error: new Error("token=abc"),
        map: new Map([["secret", "s"]]),
        set: new Set(["a@b.com"]),
        big: 12n,
        at: new Date(0),
      },
    });
    assert.deepEqual(readLines(dir, "app.redact.log")[0].context, {
      login: { user: "[REDACTED_EMAIL]", password: "[REDACTED]" },
      error: "Error: token=[REDACTED]",
      map: { secret: "[REDACTED]" },
      set: ["[REDACTED_EMAIL]"],
      big: "12",
      at: "1970-01-01T00:00:00.000Z",
    });
  });

  test("sensitive lines are not redacted", () => {
    configureModuleMode();
    getLogger("app.redact").info("user a@b.com", { sensitive: true, context: { token: "t" } });
    const [line] = readLines(dir, "sensitive", "app.redact.log");
    assert.equal(line.message, "user a@b.com");
    assert.deepEqual(line.context, { token: "t" });
  });

  test("Redactor gives the same results as in Python", () => {
    assert.equal(
      Redactor.redactText("login a@b.com password=hunter2"),
      "login [REDACTED_EMAIL] password=[REDACTED]",
    );
    assert.deepEqual(Redactor.redactValue({ outer: [{ token: "t" }, "x@y.io"], n: 3 }), {
      outer: [{ token: "[REDACTED]" }, "[REDACTED_EMAIL]"],
      n: 3,
    });
  });
});

describe("trace context", () => {
  test("missing IDs are generated", () => {
    traceContext((traceId) => {
      assert.match(traceId, /^[0-9a-f]{32}$/);
      assert.equal(getTraceId(), traceId);
      assert.match(getRequestId() ?? "", /^[0-9a-f]{32}$/);
    }, { traceId: null, requestId: "" });
  });

  test("previous IDs are restored", () => {
    traceContext(() => {
      traceContext(() => assert.equal(getTraceId(), "inner"), { traceId: "inner" });
      assert.equal(getTraceId(), "outer");
      assert.equal(getRequestId(), "req-1");
    }, { traceId: "outer", requestId: "req-1" });
    assert.equal(getTraceId(), null);
  });

  test("setTraceId and setRequestId last for the rest of the context", async () => {
    await traceContext(async () => {
      assert.equal(setTraceId("t2"), "t2");
      assert.equal(setRequestId("r2"), "r2");
      await nextTick();
      assert.equal(getTraceId(), "t2");
      assert.equal(getRequestId(), "r2");
      assert.match(setTraceId(), /^[0-9a-f]{32}$/);
    });
    assert.equal(getTraceId(), null);
  });

  for (const badId of ["../etc", "a/b", "has space", "x".repeat(129), "newline\n"]) {
    test(`unsafe ID ${JSON.stringify(badId.slice(0, 10))} is rejected`, () => {
      assert.throws(() => setTraceId(badId), /Invalid traceId/);
      assert.throws(() => traceContext(() => {}, { requestId: badId }), /Invalid requestId/);
    });
  }

  test("a W3C traceparent is accepted", () => {
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    traceContext((traceId) => assert.equal(traceId, traceparent), { traceId: traceparent });
  });

  test("bindContext carries the IDs into event listeners", () => {
    const emitter = new EventEmitter();
    const seen: (string | null)[] = [];
    traceContext(() => {
      emitter.on("event", bindContext((suffix: string) => {
        seen.push(getTraceId() + suffix);
        setTraceId("changed");
      }));
      emitter.on("event", () => seen.push(getTraceId()));
    }, { traceId: "bound" });
    emitter.emit("event", "!");
    emitter.emit("event", "!");
    assert.deepEqual(seen, ["bound!", null, "bound!", null]);
  });
});

describe("trace mode", () => {
  test("a trace file holds lines from every module", () => {
    configureTraceMode();
    traceContext(() => {
      getLogger("app.api").info("received");
      getLogger("app.db").info("queried");
    }, { traceId: "t1", requestId: "r1" });
    const path = findTraceFile(join(dir, "traces"), "t1");
    assert.match(basename(dirname(path)), /^\d{4}-\d\d-\d\d$/);
    assert.deepEqual(
      readLines(path).map((line) => [line.message, line.trace_id, line.request_id]),
      [["received", "t1", "r1"], ["queried", "t1", "r1"]],
    );
  });

  test("lines with no trace go to untraced.log", () => {
    configureTraceMode();
    getLogger("app.api").info("no trace");
    assert.deepEqual(messages(dir, "untraced.log"), ["no trace"]);
    assert.equal(existsSync(join(dir, "traces")), false);
  });

  test("sensitive trace lines are separated and private", () => {
    configureTraceMode();
    const logger = getLogger("app.api");
    traceContext(() => {
      logger.info("public");
      logger.info("private", { sensitive: true });
    }, { traceId: "t1" });
    logger.info("private untraced", { sensitive: true });
    const privateFile = findTraceFile(join(dir, "sensitive", "traces"), "t1");
    assert.deepEqual(messages(findTraceFile(join(dir, "traces"), "t1")), ["public"]);
    assert.deepEqual(messages(privateFile), ["private"]);
    assert.equal(mode(privateFile), 0o600);
    assert.equal(mode(dirname(privateFile)), 0o700);
    assert.deepEqual(messages(dir, "sensitive", "untraced.log"), ["private untraced"]);
  });

  test("concurrent async traces stay in separate files", async () => {
    configureTraceMode();
    const logger = getLogger("app.async");
    const work = async (step: number) => {
      await nextTick();
      logger.info(`step ${step}`);
    };
    await Promise.all([
      traceContext(() => Promise.all([work(1), work(2)]), { traceId: "ta" }),
      traceContext(() => work(3), { traceId: "tb" }),
    ]);
    assert.deepEqual(messages(findTraceFile(join(dir, "traces"), "ta")).sort(), ["step 1", "step 2"]);
    assert.deepEqual(messages(findTraceFile(join(dir, "traces"), "tb")), ["step 3"]);
  });

  test("a trace running past midnight stays in one file", () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-18T23:59:00Z") });
    configureTraceMode();
    const logger = getLogger("app.midnight");
    traceContext(() => {
      logger.info("before midnight");
      mock.timers.setTime(new Date("2026-12-19T00:01:00Z").getTime());
      logger.info("after midnight");
    }, { traceId: "tlong" });
    traceContext(() => logger.info("new trace"), { traceId: "tnew" });
    assert.deepEqual(messages(dir, "traces", "2026-12-18", "tlong.log"), ["before midnight", "after midnight"]);
    assert.deepEqual(readdirSync(join(dir, "traces", "2026-12-19")), ["tnew.log"]);
  });

  test("a trace continues in yesterday's file after a restart", () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T00:01:00Z") });
    const existing = join(dir, "traces", "2026-12-18", "tlong.log");
    mkdirSync(dirname(existing), { recursive: true });
    writeFileSync(existing, '{"message": "from another process"}\n');
    configureTraceMode();
    traceContext(() => getLogger("app.midnight").info("continued"), { traceId: "tlong" });
    assert.deepEqual(messages(existing), ["from another process", "continued"]);
  });

  test("files closed by the open-file limit are reopened and appended to", () => {
    configureLogging({ logDir: dir, mode: "trace", maxOpenTraceFiles: 2 });
    for (const traceId of ["a", "b", "c", "a"]) {
      traceContext(() => getLogger("app.lru").info(traceId), { traceId });
    }
    assert.deepEqual(messages(findTraceFile(join(dir, "traces"), "a")), ["a", "a"]);
  });
});

describe("retention and validation", () => {
  test("cleanup removes expired trace folders", () => {
    configureLogging({ logDir: dir, mode: "trace", retentionDays: 3, sensitiveRetentionDays: 1 });
    for (const name of ["2026-12-19", "2026-12-16", "2026-12-15", "2026-02-30", "not-a-date"]) {
      mkdirSync(join(dir, "traces", name), { recursive: true });
    }
    for (const name of ["2026-12-18", "2026-12-17"]) {
      mkdirSync(join(dir, "sensitive", "traces", name), { recursive: true });
    }
    const removed = cleanupExpiredTraces(new Date("2026-12-19T12:00:00Z"));
    assert.deepEqual(removed.map((path) => basename(path)), ["2026-12-15", "2026-12-17"]);
    assert.deepEqual(readdirSync(join(dir, "traces")).sort(), ["2026-02-30", "2026-12-16", "2026-12-19", "not-a-date"]);
    assert.deepEqual(readdirSync(join(dir, "sensitive", "traces")), ["2026-12-18"]);
  });

  test("cleanup without a configuration does nothing", () => {
    assert.deepEqual(cleanupExpiredTraces(), []);
  });

  test("counts below one are rejected", () => {
    for (const options of [{ retentionDays: 0 }, { sensitiveRetentionDays: 0 }, { maxOpenTraceFiles: 0 }]) {
      assert.throws(() => configureLogging({ logDir: dir, ...options }), /at least 1/);
    }
  });

  test("an unknown mode or level is rejected", () => {
    // @ts-expect-error: not a LogMode
    assert.throws(() => configureLogging({ logDir: dir, mode: "daily" }), /Unknown mode/);
    // @ts-expect-error: not a LogLevel
    assert.throws(() => configureLogging({ logDir: dir, level: "debug" }), /Unknown level/);
  });
});
