import { createPublicKey, verify, type KeyObject } from "node:crypto";

export function publicKeyFromHex(hex: string): KeyObject {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("Public key must be 64 hex characters");
  const x = Buffer.from(hex, "hex").toString("base64url");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
}

/**
 * Discord signs the timestamp followed by the body, with nothing between them.
 * The timestamp must be digits only, so that bytes cannot move between the two.
 */
export function verifySignature(
  key: KeyObject,
  timestamp: string,
  signature: string,
  body: Buffer,
): boolean {
  if (!/^[0-9]+$/.test(timestamp)) return false;
  if (!/^[0-9a-f]{128}$/i.test(signature)) return false;
  const signed = Buffer.concat([Buffer.from(timestamp), body]);
  return verify(null, signed, key, Buffer.from(signature, "hex"));
}
