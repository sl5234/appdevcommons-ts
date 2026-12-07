import { randomBytes } from "node:crypto";

/** Generator for unique identifiers using cryptographically secure random bytes. */
export class UniqueIdGenerator {
  /** 16 bytes (128 bits), similar to a UUID v4. */
  static readonly ID_LENGTH_BYTES = 16;

  /**
   * A new unique id: random bytes as a hex string, 32 characters long.
   * Same format as appdevcommons (Python) `UniqueIdGenerator.generate_id()`.
   */
  static generateId(): string {
    return randomBytes(UniqueIdGenerator.ID_LENGTH_BYTES).toString("hex");
  }
}
