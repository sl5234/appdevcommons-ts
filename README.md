# appdevcommons-ts

Shared TypeScript runtime helpers for apps. TypeScript counterpart of
[appdevcommons](https://github.com/sl5234/AppDevCommons) (Python).

## UniqueIdGenerator

```ts
import { UniqueIdGenerator } from "appdevcommons-ts";

UniqueIdGenerator.generateId(); // "3f9c1a7e..." — 16 random bytes as 32 hex characters
```

Same format as the Python `UniqueIdGenerator.generate_id()`.

## Development

```bash
npm install
npm test        # builds to dist/ and runs the tests
```
