export interface Proof {
  v: 1;
  timestamp: string;
  signature: string;
  body_b64: string;
  key_at_proof_time?: string;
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
