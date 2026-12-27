# appdevcommons-ts

Shared TypeScript runtime helpers for apps. TypeScript counterpart of
[appdevcommons](https://github.com/sl5234/AppDevCommons) (Python): same class names, constants and
output formats, with camelCase method names (`generateId` ↔ `generate_id`).

## UniqueIdGenerator

```ts
import { UniqueIdGenerator } from "appdevcommons-ts";

UniqueIdGenerator.generateId(); // "3f9c1a7e..." — 16 random bytes as 32 hex characters
```

Same format as the Python `UniqueIdGenerator.generate_id()`.

## HashGenerator

```ts
import { HashGenerator } from "appdevcommons-ts";

HashGenerator.generateHash("hello world"); // "b94d27b9..." — SHA-256 as 64 hex characters
```

Strings are hashed as UTF-8, so a string and its bytes give the same hash. Same output as the Python
`HashGenerator.generate_hash()`.

## KMSEncryptor

```ts
import { KMS } from "@aws-sdk/client-kms";
import { KMSEncryptor } from "appdevcommons-ts";

const kms = new KMS({ region: "us-east-1" });
const keyArn = "arn:aws:kms:us-east-1:123456789012:key/...";

const ciphertext = await KMSEncryptor.encrypt("secret data", keyArn, kms); // Uint8Array
const plaintext = new TextDecoder().decode(await KMSEncryptor.decrypt(ciphertext, keyArn, kms));
```

Mirrors the Python `KMSEncryptor`, except that the methods are async and return `Uint8Array`. This package
doesn't depend on the AWS SDK. Pass any client with `encrypt`/`decrypt` methods shaped like the `KMS`
client from `@aws-sdk/client-kms`, and install that package in your app.

## TavilyService

```ts
import { tavily } from "@tavily/core";
import { TavilyService } from "appdevcommons-ts";

const client = tavily({ apiKey: "..." });
const results = await TavilyService.search("latest AI news", client, { maxResults: 5 });
const pageMarkdown = await TavilyService.extract("https://example.com", client);
```

Mirrors the Python `TavilyService`, except that the methods are async and `search` returns the JavaScript
client's response, which has camelCase fields. Install `@tavily/core` in your app; this package doesn't
depend on it.

## Logging

Structured JSON logging. Every line is one JSON object. Lines marked sensitive go to a separate folder so
you can keep them away from coding agents like Claude Code. The file layout and line format are the same as
in the Python package.

```ts
import { configureLogging, getLogger, traceContext } from "appdevcommons-ts";

configureLogging({ logDir: "logs", mode: "trace", service: "billing", env: "prod" });
const logger = getLogger("payments.billing");

await traceContext(async () => {
  logger.info("charged card", { context: { amount: 12.5 } });
  logger.error("card declined", { context: { cardNumber: "4242..." }, sensitive: true });
});
```

Call `configureLogging` once at startup. If you never call it, the first log line applies the defaults
(`./logs`, module mode, `INFO`).

### File layout: module mode or trace mode

| | `mode: "module"` (default) | `mode: "trace"` |
|---|---|---|
| Normal lines | `logs/<module>.log` | `logs/traces/<YYYY-MM-DD>/<traceId>.log` |
| Sensitive lines | `logs/sensitive/<module>.log` | `logs/sensitive/traces/<YYYY-MM-DD>/<traceId>.log` |
| Lines with no trace ID | n/a | `logs/untraced.log` |
| Rotation | daily at midnight UTC | not needed: one file per trace |
| Retention | `retentionDays` rotated files | date folders older than `retentionDays` are deleted |

- **Module mode**: every line from a logger name goes to that name's file. Use
  `getLogger("payments.billing", { group: "payments" })` to have several modules share one file.
- **Trace mode**: everything logged during one trace, across all modules, goes to one file. A trace still
  running after midnight UTC keeps writing to the previous day's file. Old date folders are deleted when
  `configureLogging` runs; long-running services should also call `cleanupExpiredTraces()` periodically.

### `configureLogging` options

| Option | Default | Meaning |
|---|---|---|
| `logDir` | `"logs"` | Folder for log files |
| `mode` | `"module"` | `"module"` or `"trace"` |
| `service`, `env` | none | Written on every line |
| `level` | `"INFO"` | Minimum level: `DEBUG`, `INFO`, `WARNING`, `ERROR` or `CRITICAL` |
| `retentionDays` | `14` | Days of normal logs to keep |
| `sensitiveRetentionDays` | `7` | Days of sensitive logs to keep |
| `maxOpenTraceFiles` | `128` | Trace files kept open at once (trace mode) |

### Log calls

Loggers have `debug`, `info`, `warning`, `error`, `critical` and `exception(message, error)`. Each also
accepts these options:

| Option | Meaning |
|---|---|
| `sensitive: true` | Write the line to `logs/sensitive/` instead of the normal file |
| `eventTimestamp: Date` | When the event happened. Defaults to the time the line is logged |
| `context: {...}` | Structured fields, written under `"context"` |
| `error` | A caught error, written with its stack trace and causes under `"exception"` (`exception` takes it as an argument instead) |
| `stackInfo: true` | Write the call's own stack trace under `"stack"` |

### Sensitive data and redaction

- Lines logged with `sensitive: true` go only to `logs/sensitive/`. Files there are created readable by the
  owner only (`0600`, folder `0700`).
- Normal lines are scrubbed as a safety net: emails, `Bearer` tokens, `password=`/`token=`/`api_key=` values
  and card numbers are masked, and `context` values under keys like `password`, `token` or `authorization`
  are replaced with `[REDACTED]`. Sensitive lines are written unmasked.
- Redaction catches common patterns only. Mark anything personal or secret as `sensitive: true`.
- To stop Claude Code from reading `logs/sensitive/`, follow
  [the steps in the Python README](https://github.com/sl5234/AppDevCommons#keeping-sensitive-logs-away-from-claude-code).

### Passing the trace ID through your application

The trace ID and request ID are kept in an `AsyncLocalStorage`. Set them once at the entry point and
everything called or awaited afterwards logs with them, without passing them as arguments.

```ts
import { bindContext, getTraceId, traceContext } from "appdevcommons-ts";

// Entry point: IDs are generated if not given
await traceContext(() => handleRequest(request), { traceId: request.headers.get("X-Trace-Id") });

// Across services: send the trace ID as a header
await fetch(url, { headers: { "X-Trace-Id": getTraceId() ?? "" } });

// Callbacks that something else calls later: keep the current IDs
emitter.on("done", bindContext(onDone));
```

`setTraceId()` and `setRequestId()` set an ID for the rest of the current async context instead. Trace and
request IDs must be 1-128 letters, digits, `-` or `_` (W3C `traceparent` values qualify), because trace IDs
become file names. Other values throw.

### Differences from the Python logger

- `traceContext` takes a function instead of being a `with` block.
- `exception` takes the caught error as an argument.
- Messages have no `%s` formatting; use template literals.
- Pass a name to `getLogger`; there is no `__name__`.
- Lines logged after `shutdownLogging()` are dropped until `configureLogging` is called again.

## Development

Uses the Node version in `.nvmrc` (`nvm use`).

```bash
npm install
npm test        # builds to dist/ and runs the tests
```

## License

MIT. See [LICENSE](LICENSE).
