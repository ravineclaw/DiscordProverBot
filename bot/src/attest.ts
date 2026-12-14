import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import type { Attachment, Message } from "./types.ts";

/**
 * The bot's own statement of each attachment's SHA-256, signed with the bot's key, not Discord's.
 * It names the Discord-signed request it belongs to by the SHA-256 of the signed bytes, so it
 * can't be moved to another proof. The verifier only trusts it under the key it has built in.
 */
export interface AttachmentHashes {
  /** The statement JSON, base64. Signed exactly as these bytes. */
  statement_b64: string;
  /** Ed25519 signature of the statement, hex. */
  signature: string;
}

export interface Statement {
  type: "attachment-hashes";
  v: 1;
  /** SHA-256 of the timestamp followed by the body, the bytes Discord signed. */
  signed_sha256: string;
  /** When the bot downloaded the files, Unix seconds. */
  hashed_at: number;
  /**
   * size is the size Discord signed. bytes, only when different, is the size of the file the link served:
   * when Discord converted an upload it signs the converted size but the link serves the original.
   */
  files: { id: string; size: number; bytes?: number; sha256: string }[];
}

/** True when Discord converted the upload, so the signed size isn't the size of the file the link serves. */
export const converted = (a: Attachment) =>
  Boolean(a.original_content_type && a.content_type) &&
  a.original_content_type!.split(";")[0]!.trim() !== a.content_type!.split(";")[0]!.trim();

// The most downloaded for one converted file, whose real size isn't signed. All of it counts
// against MAX_TOTAL_BYTES, so ten converted images still fit.
export const MAX_CONVERTED_BYTES = 20 * 1024 * 1024;

/** The most a file can add to the download, which is what it costs in MAX_TOTAL_BYTES. */
const maxBytes = (a: Attachment) => (converted(a) ? MAX_CONVERTED_BYTES : a.size);

// Together, at most this much is downloaded per proof. Smallest first; the rest are left out.
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** The key from a 32-byte Ed25519 seed in hex. */
export function attestationKey(seedHex: string): { privateKey: KeyObject; publicKeyHex: string } {
  if (!/^[0-9a-f]{64}$/i.test(seedHex)) throw new Error("ATTESTATION_KEY must be 64 hex characters");
  // PKCS#8 wrapper for a raw Ed25519 seed.
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seedHex, "hex")]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  return { privateKey, publicKeyHex: Buffer.from(x!, "base64url").toString("hex") };
}

/** Every attachment Discord signed for the message, including on a forwarded message. */
export function attachmentsOf(message: Message): Attachment[] {
  const forwarded = message.message_snapshots?.flatMap((s) => s.message.attachments ?? []) ?? [];
  return [...(message.attachments ?? []), ...forwarded];
}

export const signedSha256 = (timestamp: string, body: Buffer) =>
  createHash("sha256").update(timestamp).update(body).digest("hex");

/**
 * Downloads a file and hashes it. Undefined if it can't be fetched or isn't the signed size.
 * A converted file may be any size up to MAX_CONVERTED_BYTES, since its signed size is of the converted copy.
 */
export async function hashAttachment(a: Attachment, fetcher: typeof fetch = fetch): Promise<{ sha256: string; bytes: number } | undefined> {
  const limit = maxBytes(a);
  let url: URL;
  try {
    url = new URL(a.url);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || !CDN_HOSTS.has(url.hostname)) return undefined;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "error" });
    if (!response.ok || !response.body) return undefined;
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > limit) return undefined;
      hash.update(chunk);
    }
    return size === a.size || converted(a) ? { sha256: hash.digest("hex"), bytes: size } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Hashes the message's attachments and signs the result. Undefined when there is nothing
 * to sign. Files that can't be downloaded, don't match the signed size or don't fit in
 * MAX_TOTAL_BYTES are left out, and the verifier shows them as not hashed.
 */
export async function hashAttachments(
  message: Message,
  timestamp: string,
  body: Buffer,
  privateKey: KeyObject,
  { fetcher = fetch, now = Date.now }: { fetcher?: typeof fetch; now?: () => number } = {},
): Promise<AttachmentHashes | undefined> {
  const seen = new Set<string>();
  const chosen: Attachment[] = [];
  let total = 0;
  for (const a of [...attachmentsOf(message)].sort((x, y) => maxBytes(x) - maxBytes(y))) {
    if (seen.has(a.id) || !Number.isSafeInteger(a.size) || a.size < 0) continue;
    if (total + maxBytes(a) > MAX_TOTAL_BYTES) break;
    seen.add(a.id);
    total += maxBytes(a);
    chosen.push(a);
  }
  const hashes = await Promise.all(chosen.map((a) => hashAttachment(a, fetcher)));
  const files = chosen.flatMap((a, i) => {
    const h = hashes[i];
    if (!h) return [];
    return [h.bytes === a.size ? { id: a.id, size: a.size, sha256: h.sha256 } : { id: a.id, size: a.size, bytes: h.bytes, sha256: h.sha256 }];
  });
  if (!files.length) return undefined;

  const statement: Statement = {
    type: "attachment-hashes",
    v: 1,
    signed_sha256: signedSha256(timestamp, body),
    hashed_at: Math.floor(now() / 1000),
    files,
  };
  const bytes = Buffer.from(JSON.stringify(statement));
  return { statement_b64: bytes.toString("base64"), signature: sign(null, bytes, privateKey).toString("hex") };
}
