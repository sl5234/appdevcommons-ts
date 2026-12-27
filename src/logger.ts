/**
 * Structured JSON logging with one log file per module or one log file per trace.
 * TypeScript counterpart of appdevcommons (Python) `logger`: same file layout and line format.
 *
 * Every log line is a JSON object. Lines marked `sensitive: true` are written to a separate
 * `sensitive/` folder so that tools (e.g. coding agents) can be denied access to that folder
 * alone while still reading everything else.
 *
 * Two file layouts are supported:
 *
 * - `LogMode.MODULE`: `<logDir>/<module>.log`, rotated daily at midnight UTC.
 * - `LogMode.TRACE`: `<logDir>/traces/<YYYY-MM-DD>/<traceId>.log`, one file per trace. Lines
 *   logged with no trace ID go to `<logDir>/untraced.log`.
 *
 * The trace ID and request ID travel through the application in an `AsyncLocalStorage`, so they
 * reach every function called inside `traceContext` without being passed as arguments.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { UniqueIdGenerator } from "./unique-id.js";

const SENSITIVE_DIR_NAME = "sensitive";
const TRACES_DIR_NAME = "traces";
const UNTRACED_FILE_STEM = "untraced";
const LOG_FILE_SUFFIX = ".log";
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;
// Normal files and folders get the usual defaults; the OS umask still narrows them.
const DEFAULT_FILE_MODE = 0o666;
const DEFAULT_DIR_MODE = 0o777;
// Two weeks covers a typical debugging window.
const DEFAULT_RETENTION_DAYS = 14;
// Sensitive data is kept for less time than normal logs.
const DEFAULT_SENSITIVE_RETENTION_DAYS = 7;
// Stays well under the usual per-process open-file limit (256 on macOS, 1024 on Linux).
const DEFAULT_MAX_OPEN_TRACE_FILES = 128;
// Long enough for a W3C traceparent (55 characters) and short enough for a file name.
const MAX_ID_LENGTH = 128;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Trace and request IDs may come from HTTP headers, and trace IDs become file names, so only a
// safe character set is accepted (this also blocks "../").
const SAFE_ID_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_ID_LENGTH}}$`);
const UNSAFE_FILENAME_CHARS = /[^A-Za-z0-9._-]/g;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// A V8 stack frame: "at name (file:line:column)" or "at file:line:column".
const STACK_FRAME_PATTERN = /^\s*at (?:(.+) \()?(.+?):(\d+):\d+\)?$/;

/** How log lines are split into files. */
export const LogMode = {
  MODULE: "module",
  TRACE: "trace",
} as const;
export type LogMode = (typeof LogMode)[keyof typeof LogMode];

// Same names and order as Python's logging levels.
const LEVEL_SEVERITY = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40, CRITICAL: 50 } as const;
/** Severity of a log line, with the same names as Python's logging levels. */
export type LogLevel = keyof typeof LEVEL_SEVERITY;

/** Settings accepted by `configureLogging`. */
export interface LoggingOptions {
  /** Folder for log files. Sensitive logs go to `<logDir>/sensitive`. Defaults to `"logs"`. */
  logDir?: string;
  /** `"module"` (default) for one file per module, `"trace"` for one file per trace. */
  mode?: LogMode;
  /** Service name written on every line. */
  service?: string;
  /** Environment name written on every line. */
  env?: string;
  /** Minimum level written. Defaults to `"INFO"`. */
  level?: LogLevel;
  /** Days of normal logs to keep (at least 1). Defaults to 14. */
  retentionDays?: number;
  /** Days of sensitive logs to keep (at least 1). Defaults to 7. */
  sensitiveRetentionDays?: number;
  /** Trace files kept open at once in trace mode (at least 1). Defaults to 128. */
  maxOpenTraceFiles?: number;
}

/** Settings applied by `configureLogging`. `logDir` is an absolute path. */
export interface LogConfig {
  readonly logDir: string;
  readonly mode: LogMode;
  readonly service: string | null;
  readonly env: string | null;
  readonly level: LogLevel;
  readonly retentionDays: number;
  readonly sensitiveRetentionDays: number;
  readonly maxOpenTraceFiles: number;
}

/** Optional fields of a log call. */
export interface LogOptions {
  /** Write the line to the `sensitive/` folder instead of the normal file. */
  sensitive?: boolean;
  /** When the event happened. Defaults to the time the line is logged. */
  eventTimestamp?: Date;
  /** Structured fields, written under `"context"`. */
  context?: Record<string, unknown>;
  /** A caught error; its stack trace is written under `"exception"`. */
  error?: unknown;
  /** Write the call's own stack trace under `"stack"`. */
  stackInfo?: boolean;
}

// ---------------------------------------------------------------------------
// Trace / request context
// ---------------------------------------------------------------------------

/** IDs for `traceContext`. A missing or empty ID is replaced by a new random one. */
export interface TraceContextIds {
  traceId?: string | null;
  requestId?: string | null;
}

interface CurrentIds {
  readonly traceId: string | null;
  readonly requestId: string | null;
}

const NO_IDS: CurrentIds = { traceId: null, requestId: null };
const idStorage = new AsyncLocalStorage<CurrentIds>();

function currentIds(): CurrentIds {
  return idStorage.getStore() ?? NO_IDS;
}

function validateOrGenerateId(value: string | null | undefined, idName: string): string {
  if (!value) {
    return UniqueIdGenerator.generateId();
  }
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${idName} ${JSON.stringify(value)}: use 1-${MAX_ID_LENGTH} characters of letters, digits, '-' or '_'`,
    );
  }
  return value;
}

/**
 * Sets the trace ID for the rest of the current async context, generating one if not given, and
 * returns it. Prefer `traceContext` where one function covers the whole trace: it restores the
 * previous IDs afterwards.
 *
 * Throws if the ID has characters other than letters, digits, `-` or `_`, or is longer than 128.
 */
export function setTraceId(traceId?: string | null): string {
  const value = validateOrGenerateId(traceId, "traceId");
  idStorage.enterWith({ ...currentIds(), traceId: value });
  return value;
}

/** The trace ID of the current async context, or null if none was set. */
export function getTraceId(): string | null {
  return currentIds().traceId;
}

/**
 * Sets the request ID for the rest of the current async context, generating one if not given, and
 * returns it. Accepts the same characters as `setTraceId`.
 */
export function setRequestId(requestId?: string | null): string {
  const value = validateOrGenerateId(requestId, "requestId");
  idStorage.enterWith({ ...currentIds(), requestId: value });
  return value;
}

/** The request ID of the current async context, or null if none was set. */
export function getRequestId(): string | null {
  return currentIds().requestId;
}

/**
 * Runs `fn` with a trace ID and request ID, and returns its result. Everything `fn` calls or
 * awaits sees the same IDs; the caller's IDs are unchanged. `fn` receives the trace ID.
 *
 * Counterpart of the Python `with trace_context():` block.
 *
 * @example
 * await traceContext(async () => handleRequest(req), { traceId: req.headers.get("X-Trace-Id") });
 */
export function traceContext<Result>(fn: (traceId: string) => Result, ids: TraceContextIds = {}): Result {
  const traceId = validateOrGenerateId(ids.traceId, "traceId");
  const requestId = validateOrGenerateId(ids.requestId, "requestId");
  return idStorage.run({ traceId, requestId }, fn, traceId);
}

/**
 * Wraps a function so it always runs with the trace and request IDs current at the time of the
 * `bindContext` call. Promises and timers keep the IDs without it; use it for callbacks that
 * something else calls later, such as event listeners and queue workers.
 */
export function bindContext<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const capturedIds = currentIds();
  return (...args) => idStorage.run(capturedIds, fn, ...args);
}

// ---------------------------------------------------------------------------
// Formatting and redaction
// ---------------------------------------------------------------------------

/** Masks common secrets in log text that is not marked sensitive. */
export class Redactor {
  static readonly REDACTED = "[REDACTED]";

  static readonly #TEXT_PATTERNS: readonly (readonly [RegExp, string])[] = [
    [/\bbearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]"],
    [/\b(password|passwd|secret|api[_-]?key|token)\b(\s*[=:]\s*)\S+/gi, "$1$2[REDACTED]"],
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]"],
    // Card numbers are 13-19 digits: 12-18 digits (each optionally followed by a space or dash)
    // plus a final digit.
    [/\b(?:\d[ -]?){12,18}\d\b/g, "[REDACTED_CARD]"],
  ];
  static readonly #SENSITIVE_KEY = /password|passwd|secret|token|api[_-]?key|authorization|ssn/i;

  /**
   * Masks bearer tokens, key=value secrets, emails and card numbers in text.
   *
   * @example
   * Redactor.redactText("login a@b.com password=hunter2"); // "login [REDACTED_EMAIL] password=[REDACTED]"
   */
  static redactText(text: string): string {
    return Redactor.#TEXT_PATTERNS.reduce(
      (redacted, [pattern, replacement]) => redacted.replace(pattern, replacement),
      text,
    );
  }

  /**
   * A copy of a JSON-like value with its strings scrubbed and whole values under secret keys
   * masked. Other values are returned unchanged.
   */
  static redactValue(value: unknown): unknown {
    if (typeof value === "string") {
      return Redactor.redactText(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => Redactor.redactValue(item));
    }
    if (isPlainObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          Redactor.#SENSITIVE_KEY.test(key) ? Redactor.REDACTED : Redactor.redactValue(item),
        ]),
      );
    }
    return value;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Reduces a value to plain JSON data. Doing this before redaction means that class instances and
 * errors are scrubbed too, not only plain objects.
 */
function toJsonData(value: unknown): unknown {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "bigint" || item instanceof Error) {
      return String(item);
    }
    if (item instanceof Map) {
      return Object.fromEntries(item);
    }
    return item instanceof Set ? [...item] : item;
  });
  return json === undefined ? null : JSON.parse(json);
}

/** The stack trace of an error and of each error that caused it. */
function formatException(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    parts.push(current.stack ?? String(current));
    current = current.cause;
  }
  // A thrown or causing value that isn't an Error.
  if (parts.length === 0 || (current !== undefined && !seen.has(current))) {
    parts.push(String(current));
  }
  return parts.join("\nCaused by: ");
}

interface CallSite {
  readonly file: string | null;
  readonly function: string | null;
  readonly line: number | null;
  /** The stack frames, one per line. */
  readonly stack: string;
}

/** Where `logMethod` was called from. */
function captureCallSite(logMethod: Function): CallSite {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, logMethod);
  // The first line is the "Error" header.
  const frames = String(holder.stack ?? "").split("\n").slice(1);
  const match = STACK_FRAME_PATTERN.exec(frames[0] ?? "");
  return {
    file: match ? basename(match[2]) : null,
    function: match ? shortFunctionName(match[1]) : null,
    line: match ? Number(match[3]) : null,
    stack: frames.join("\n"),
  };
}

/** "async Billing.charge [as run]" -> "charge", like Python's function names. */
function shortFunctionName(name: string | undefined): string {
  if (!name) {
    return "<anonymous>";
  }
  const withoutAlias = name.replace(/ \[as .+\]$/, "").replace(/^(?:async |new )+/, "");
  return withoutAlias.slice(withoutAlias.lastIndexOf(".") + 1);
}

interface LogRecord {
  readonly loggerName: string;
  readonly level: LogLevel;
  readonly message: string;
  readonly ids: CurrentIds;
  readonly callSite: CallSite;
  readonly options: LogOptions;
}

/** One line of JSON, ending in a newline. Sensitive lines are written unmasked. */
function formatLine(config: LogConfig, record: LogRecord): string {
  const { options, callSite, ids } = record;
  const logTime = new Date();
  const redactText = (text: string) => (options.sensitive ? text : Redactor.redactText(text));
  const context = toJsonData(options.context);

  const line: Record<string, unknown> = {
    log_id: UniqueIdGenerator.generateId(),
    event_timestamp: (options.eventTimestamp ?? logTime).toISOString(),
    log_timestamp: logTime.toISOString(),
    level: record.level,
    message: redactText(record.message),
    trace_id: ids.traceId,
    request_id: ids.requestId,
    service: config.service,
    env: config.env,
    logger: record.loggerName,
    file: callSite.file,
    function: callSite.function,
    line: callSite.line,
    context: options.sensitive ? context : Redactor.redactValue(context),
  };
  if (options.error !== undefined) {
    line.exception = redactText(formatException(options.error));
  }
  if (options.stackInfo) {
    line.stack = redactText(callSite.stack);
  }
  return JSON.stringify(line) + "\n";
}

// ---------------------------------------------------------------------------
// Log files
// ---------------------------------------------------------------------------

function utcDate(moment: Date): string {
  return moment.toISOString().slice(0, 10);
}

function daysBefore(moment: Date, days: number): Date {
  return new Date(moment.getTime() - days * MS_PER_DAY);
}

function isDate(text: string): boolean {
  if (!DATE_PATTERN.test(text)) {
    return false;
  }
  const parsed = new Date(`${text}T00:00:00Z`);
  // The second check rejects dates that roll over, such as 2026-02-30.
  return !Number.isNaN(parsed.getTime()) && utcDate(parsed) === text;
}

function logFilename(stem: string): string {
  return `${stem.replace(UNSAFE_FILENAME_CHARS, "_") || "_"}${LOG_FILE_SUFFIX}`;
}

/** Opens a file for appending. Private files are readable by the owner only. */
function openLogFile(path: string, isPrivate: boolean): number {
  const fd = openSync(path, "a", isPrivate ? PRIVATE_FILE_MODE : DEFAULT_FILE_MODE);
  if (isPrivate) {
    // The mode above applies only to new files.
    fchmodSync(fd, PRIVATE_FILE_MODE);
  }
  return fd;
}

/**
 * A log file rotated daily at midnight UTC: the finished day is renamed to `<path>.<YYYY-MM-DD>`,
 * and only the newest `retentionDays` renamed files are kept.
 */
class DailyFile {
  readonly #path: string;
  readonly #isPrivate: boolean;
  readonly #retentionDays: number;
  #fd: number | null = null;
  /** The UTC date of the lines in the current file. */
  #fileDate: string | null = null;

  constructor(path: string, isPrivate: boolean, retentionDays: number) {
    this.#path = path;
    this.#isPrivate = isPrivate;
    this.#retentionDays = retentionDays;
  }

  write(line: string): void {
    const today = utcDate(new Date());
    this.#fileDate ??= this.#existingFileDate() ?? today;
    if (this.#fileDate < today) {
      this.#rotate(this.#fileDate);
      this.#fileDate = today;
    }
    this.#fd ??= openLogFile(this.#path, this.#isPrivate);
    appendFileSync(this.#fd, line);
  }

  close(): void {
    if (this.#fd !== null) {
      closeSync(this.#fd);
      this.#fd = null;
    }
  }

  /** The date a file left by an earlier run was last written, or null if there is none. */
  #existingFileDate(): string | null {
    const stats = statSync(this.#path, { throwIfNoEntry: false });
    return stats ? utcDate(stats.mtime) : null;
  }

  #rotate(finishedDate: string): void {
    this.close();
    const rotatedPath = `${this.#path}.${finishedDate}`;
    // If the rotated file exists, another process sharing this log has already rotated it.
    if (existsSync(this.#path) && !existsSync(rotatedPath)) {
      renameSync(this.#path, rotatedPath);
    }
    this.#deleteOldestRotatedFiles();
  }

  #deleteOldestRotatedFiles(): void {
    const dir = dirname(this.#path);
    const prefix = `${basename(this.#path)}.`;
    const rotated = readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && isDate(name.slice(prefix.length)))
      .sort();
    for (const name of rotated.slice(0, -this.#retentionDays)) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

/**
 * Writes each line to `<baseDir>/<YYYY-MM-DD>/<traceId>.log`.
 *
 * The date folder is the UTC date when the trace's file is first created. A trace still running
 * after midnight keeps writing to the previous day's file; one running longer than that is split.
 * Only the most recently used files stay open, so many concurrent traces do not exhaust file
 * descriptors.
 */
class TraceFiles {
  readonly #baseDir: string;
  readonly #isPrivate: boolean;
  readonly #maxOpenFiles: number;
  /** Path -> file descriptor, least recently used first. */
  readonly #openFiles = new Map<string, number>();

  constructor(baseDir: string, isPrivate: boolean, maxOpenFiles: number) {
    this.#baseDir = baseDir;
    this.#isPrivate = isPrivate;
    this.#maxOpenFiles = maxOpenFiles;
  }

  write(traceId: string, line: string): void {
    appendFileSync(this.#getOrOpen(this.#traceFilePath(traceId)), line);
  }

  close(): void {
    for (const fd of this.#openFiles.values()) {
      closeSync(fd);
    }
    this.#openFiles.clear();
  }

  #traceFilePath(traceId: string): string {
    const now = new Date();
    const pathOn = (moment: Date) => join(this.#baseDir, utcDate(moment), logFilename(traceId));
    const exists = (path: string) => this.#openFiles.has(path) || existsSync(path);
    const today = pathOn(now);
    const yesterday = pathOn(daysBefore(now, 1));
    return !exists(today) && exists(yesterday) ? yesterday : today;
  }

  #getOrOpen(path: string): number {
    let fd = this.#openFiles.get(path);
    if (fd === undefined) {
      mkdirSync(dirname(path), {
        recursive: true,
        mode: this.#isPrivate ? PRIVATE_DIR_MODE : DEFAULT_DIR_MODE,
      });
      fd = openLogFile(path, this.#isPrivate);
    }
    // Re-inserting moves the file to the most recently used end.
    this.#openFiles.delete(path);
    this.#openFiles.set(path, fd);
    this.#closeLeastRecentFiles();
    return fd;
  }

  #closeLeastRecentFiles(): void {
    for (const [path, fd] of this.#openFiles) {
      if (this.#openFiles.size <= this.#maxOpenFiles) {
        return;
      }
      this.#openFiles.delete(path);
      closeSync(fd);
    }
  }
}

/** The open files of one configuration. Picks the file each line belongs in. */
class LogFiles {
  readonly #config: LogConfig;
  readonly #dailyFiles = new Map<string, DailyFile>();
  readonly #normalTraces: TraceFiles;
  readonly #sensitiveTraces: TraceFiles;

  constructor(config: LogConfig) {
    this.#config = config;
    const sensitiveDir = join(config.logDir, SENSITIVE_DIR_NAME);
    this.#normalTraces = new TraceFiles(join(config.logDir, TRACES_DIR_NAME), false, config.maxOpenTraceFiles);
    this.#sensitiveTraces = new TraceFiles(join(sensitiveDir, TRACES_DIR_NAME), true, config.maxOpenTraceFiles);
  }

  write(line: string, fileStem: string, traceId: string | null, sensitive: boolean): void {
    if (this.#config.mode === LogMode.MODULE) {
      this.#dailyFile(fileStem, sensitive).write(line);
    } else if (traceId === null) {
      this.#dailyFile(UNTRACED_FILE_STEM, sensitive).write(line);
    } else {
      (sensitive ? this.#sensitiveTraces : this.#normalTraces).write(traceId, line);
    }
  }

  close(): void {
    for (const file of this.#dailyFiles.values()) {
      file.close();
    }
    this.#dailyFiles.clear();
    this.#normalTraces.close();
    this.#sensitiveTraces.close();
  }

  #dailyFile(stem: string, sensitive: boolean): DailyFile {
    const { logDir, retentionDays, sensitiveRetentionDays } = this.#config;
    const path = join(logDir, sensitive ? SENSITIVE_DIR_NAME : "", logFilename(stem));
    let file = this.#dailyFiles.get(path);
    if (!file) {
      file = new DailyFile(path, sensitive, sensitive ? sensitiveRetentionDays : retentionDays);
      this.#dailyFiles.set(path, file);
    }
    return file;
  }
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

let active: { readonly config: LogConfig; readonly files: LogFiles } | null = null;
// Set by shutdownLogging, so that lines logged while a process exits don't recreate log files.
let isShutDown = false;
// Logger name -> file stem (the group, or the logger name).
const fileStemByLoggerName = new Map<string, string>();

/**
 * Logger returned by `getLogger`. Lines are written synchronously, so none are lost when the
 * process exits. A line that can't be written is reported on stderr; logging never throws.
 */
export class AppLogger {
  readonly name: string;
  readonly #fileStem: string;

  constructor(name: string, fileStem: string) {
    this.name = name;
    this.#fileStem = fileStem;
  }

  debug(message: string, options: LogOptions = {}): void {
    this.#log("DEBUG", message, options, this.debug);
  }

  info(message: string, options: LogOptions = {}): void {
    this.#log("INFO", message, options, this.info);
  }

  warning(message: string, options: LogOptions = {}): void {
    this.#log("WARNING", message, options, this.warning);
  }

  error(message: string, options: LogOptions = {}): void {
    this.#log("ERROR", message, options, this.error);
  }

  /**
   * Logs a caught error at ERROR level with its stack trace. Unlike in Python, the error is passed
   * in, because JavaScript has no "current exception".
   */
  exception(message: string, error: unknown, options: Omit<LogOptions, "error"> = {}): void {
    this.#log("ERROR", message, { ...options, error }, this.exception);
  }

  critical(message: string, options: LogOptions = {}): void {
    this.#log("CRITICAL", message, options, this.critical);
  }

  #log(level: LogLevel, message: string, options: LogOptions, logMethod: Function): void {
    try {
      if (!active) {
        if (isShutDown) {
          return;
        }
        configureLogging();
      }
      if (!active || LEVEL_SEVERITY[level] < LEVEL_SEVERITY[active.config.level]) {
        return;
      }
      const ids = currentIds();
      const callSite = captureCallSite(logMethod);
      const line = formatLine(active.config, { loggerName: this.name, level, message, ids, callSite, options });
      active.files.write(line, this.#fileStem, ids.traceId, options.sensitive ?? false);
    } catch (error) {
      // Leaves out the message and context, which may be sensitive.
      console.error(`appdevcommons-ts: could not write a log line from logger "${this.name}":`, error);
    }
  }
}

function validateOptions(config: LogConfig): void {
  const { mode, level, retentionDays, sensitiveRetentionDays, maxOpenTraceFiles } = config;
  if (!Object.values(LogMode).includes(mode)) {
    throw new Error(`Unknown mode ${JSON.stringify(mode)}: use "module" or "trace"`);
  }
  if (!Object.hasOwn(LEVEL_SEVERITY, level)) {
    throw new Error(`Unknown level ${JSON.stringify(level)}: use ${Object.keys(LEVEL_SEVERITY).join(", ")}`);
  }
  for (const [label, count] of Object.entries({ retentionDays, sensitiveRetentionDays, maxOpenTraceFiles })) {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`${label} must be a whole number of at least 1, got ${count}`);
    }
  }
}

function createLogDirs(config: LogConfig): void {
  const sensitiveDir = join(config.logDir, SENSITIVE_DIR_NAME);
  mkdirSync(config.logDir, { recursive: true });
  mkdirSync(sensitiveDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  // The mode above applies only to a new folder.
  chmodSync(sensitiveDir, PRIVATE_DIR_MODE);
}

/**
 * Configures where and how logs are written, and returns the settings now in effect. Call once at
 * application startup.
 *
 * Calling it again closes the current files and moves every logger to the new settings. If it is
 * never called, the first log line applies the defaults. Throws if a setting is invalid.
 *
 * @example
 * configureLogging({ logDir: "logs", mode: "trace", service: "billing", env: "prod" });
 */
export function configureLogging(options: LoggingOptions = {}): LogConfig {
  const config: LogConfig = {
    logDir: resolve(options.logDir ?? "logs"),
    mode: options.mode ?? LogMode.MODULE,
    service: options.service ?? null,
    env: options.env ?? null,
    level: options.level ?? "INFO",
    retentionDays: options.retentionDays ?? DEFAULT_RETENTION_DAYS,
    sensitiveRetentionDays: options.sensitiveRetentionDays ?? DEFAULT_SENSITIVE_RETENTION_DAYS,
    maxOpenTraceFiles: options.maxOpenTraceFiles ?? DEFAULT_MAX_OPEN_TRACE_FILES,
  };
  validateOptions(config);
  createLogDirs(config);
  active?.files.close();
  active = { config, files: new LogFiles(config) };
  isShutDown = false;
  if (config.mode === LogMode.TRACE) {
    cleanupExpiredTraces();
  }
  return config;
}

/**
 * The logger for a module. In module mode `name` names the file. Several modules can share one
 * file by passing the same `group`; the group given on the first call for a name is kept.
 *
 * Safe to call at the top of a module, before `configureLogging` runs: nothing is created on disk
 * until the first line is logged.
 *
 * @example
 * const logger = getLogger("payments.billing");
 * logger.info("started", { context: { version: "1.2.0" } });
 */
export function getLogger(name: string, { group }: { group?: string } = {}): AppLogger {
  const fileStem = fileStemByLoggerName.get(name) ?? (group || name);
  fileStemByLoggerName.set(name, fileStem);
  return new AppLogger(name, fileStem);
}

/**
 * Closes all log files and forgets the configuration. Lines logged afterwards are dropped until
 * `configureLogging` is called again.
 */
export function shutdownLogging(): void {
  active?.files.close();
  active = null;
  isShutDown = true;
  fileStemByLoggerName.clear();
}

/**
 * Deletes trace date folders older than the retention period and returns their paths.
 *
 * Runs automatically when trace mode is configured; call it periodically in long-running services.
 * Normal and sensitive traces use their own retention. `now` is for testing.
 */
export function cleanupExpiredTraces(now: Date = new Date()): string[] {
  if (!active) {
    return [];
  }
  const { logDir, retentionDays, sensitiveRetentionDays } = active.config;
  return [
    ...deleteDateFoldersBefore(join(logDir, TRACES_DIR_NAME), utcDate(daysBefore(now, retentionDays))),
    ...deleteDateFoldersBefore(
      join(logDir, SENSITIVE_DIR_NAME, TRACES_DIR_NAME),
      utcDate(daysBefore(now, sensitiveRetentionDays)),
    ),
  ];
}

function deleteDateFoldersBefore(tracesDir: string, cutoff: string): string[] {
  if (!existsSync(tracesDir)) {
    return [];
  }
  const expired = readdirSync(tracesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isDate(entry.name) && entry.name < cutoff)
    .map((entry) => join(tracesDir, entry.name));
  for (const folder of expired) {
    rmSync(folder, { recursive: true, force: true });
  }
  return expired;
}
