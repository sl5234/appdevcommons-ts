/**
 * The KMS client methods KMSEncryptor uses. The `KMS` client from `@aws-sdk/client-kms`
 * fits this shape, so this package doesn't depend on the AWS SDK itself.
 */
export interface KmsClient {
  encrypt(input: { KeyId: string; Plaintext: Uint8Array }): Promise<{ CiphertextBlob?: Uint8Array }>;
  decrypt(input: { CiphertextBlob: Uint8Array }): Promise<{ Plaintext?: Uint8Array }>;
}

/**
 * Encryptor and decryptor using AWS KMS.
 * TypeScript counterpart of appdevcommons (Python) `KMSEncryptor`.
 *
 * @example
 * import { KMS } from "@aws-sdk/client-kms";
 * const kms = new KMS({});
 * const ciphertext = await KMSEncryptor.encrypt("secret data", "arn:aws:kms:...", kms);
 * const plaintext = new TextDecoder().decode(await KMSEncryptor.decrypt(ciphertext, "arn:aws:kms:...", kms));
 */
export class KMSEncryptor {
  /** Encrypts `plaintext` (a string is encoded as UTF-8) with the given KMS key; returns the ciphertext blob. */
  static async encrypt(plaintext: string | Uint8Array, kmsKeyArn: string, kmsClient: KmsClient): Promise<Uint8Array> {
    const plaintextBytes = typeof plaintext === "string" ? new TextEncoder().encode(plaintext) : plaintext;
    const response = await kmsClient.encrypt({ KeyId: kmsKeyArn, Plaintext: plaintextBytes });
    if (!response.CiphertextBlob) {
      throw new Error("KMS encrypt response has no CiphertextBlob");
    }
    return response.CiphertextBlob;
  }

  /**
   * Decrypts a ciphertext blob made by `encrypt`. `kmsKeyArn` is kept for API consistency with
   * `encrypt`; KMS reads the key from the ciphertext, so it isn't sent.
   */
  static async decrypt(ciphertext: Uint8Array, kmsKeyArn: string, kmsClient: KmsClient): Promise<Uint8Array> {
    void kmsKeyArn;
    const response = await kmsClient.decrypt({ CiphertextBlob: ciphertext });
    if (!response.Plaintext) {
      throw new Error("KMS decrypt response has no Plaintext");
    }
    return response.Plaintext;
  }
}
