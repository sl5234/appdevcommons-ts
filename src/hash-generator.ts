import { createHash } from "node:crypto";

/** Generator for SHA256 hash values. */
export class HashGenerator {
  static readonly HASH_ALGORITHM = "sha256";

  /**
   * The SHA256 hash of `data` as a hex string, 64 characters long.
   * A string is hashed as its UTF-8 bytes, so a string and its bytes give the same hash.
   * Same output as appdevcommons (Python) `HashGenerator.generate_hash()`.
   */
  static generateHash(data: string | Uint8Array): string {
    return createHash(HashGenerator.HASH_ALGORITHM).update(data).digest("hex");
  }
}
