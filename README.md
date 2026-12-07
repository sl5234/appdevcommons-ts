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

## Development

Uses the Node version in `.nvmrc` (`nvm use`).

```bash
npm install
npm test        # builds to dist/ and runs the tests
```

## License

MIT. See [LICENSE](LICENSE).
