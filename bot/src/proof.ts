import type { AttachmentHashes } from "./attest.ts";

export interface Proof {
  v: 1;
  timestamp: string;
  signature: string;
  body_b64: string;
  key_at_proof_time?: string;
  /** Signed by the bot, not Discord. Left out when there are no attachments or no bot key. */
  attachment_hashes?: AttachmentHashes;
}

export function buildProof(
  timestamp: string,
  signature: string,
  body: Buffer,
  publicKeyHex: string,
): Proof {
  return {
    v: 1,
    timestamp,
    signature,
    body_b64: body.toString("base64"),
    key_at_proof_time: publicKeyHex,
  };
}

export const proofFileText = (proof: Proof) => JSON.stringify(proof, null, 2);
