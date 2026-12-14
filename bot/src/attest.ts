import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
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

// The most downloaded for one converted file, whose real size isn't signed: Discord's largest upload.
export const MAX_CONVERTED_BYTES = 1024 * 1024 * 1024;

/** The most one file's download may be. */
const maxBytes = (a: Attachment) => (converted(a) ? MAX_CONVERTED_BYTES : a.size);

// Discord's largest upload, for Nitro, as of 2026-12. Larger files are left out.
export const MAX_FILE_BYTES = 1024 * 1024 * 1024;
// Together, at most this much is downloaded per proof: ten files at the Nitro limit. Files that go past it are left out.
export const MAX_TOTAL_BYTES = 10 * MAX_FILE_BYTES;
// At most this much is being downloaded or kept on disk for all proofs together.
export const MAX_HELD_BYTES = 16 * MAX_FILE_BYTES;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

// Room is taken by the bytes actually received, chunk by chunk, never by a file's largest possible size,
// so small files can't hold room they never use.
let held = 0;
/** Takes room for bytes just received, or false if all proofs together would hold too much. */
function reserve(bytes: number): boolean {
  if (held + bytes > MAX_HELD_BYTES) return false;
  held += bytes;
  return true;
}
/** Gives back room reserved for a download. Exported for copies, which keep theirs until deleted. */
export const release = (bytes: number) => void (held = Math.max(0, held - bytes));
export const heldBytes = () => held;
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
 * With keepPath, the bytes are also written there, so the copy is exactly what was hashed; it is deleted on failure.
 */
export async function hashAttachment(
  a: Attachment,
  fetcher: typeof fetch = fetch,
  keepPath?: string,
  /** Asked before each chunk is used. False stops the download and the file is left out. */
  take: (bytes: number) => boolean = () => true,
): Promise<{ sha256: string; bytes: number } | undefined> {
  const limit = maxBytes(a);
  let url: URL;
  try {
    url = new URL(a.url);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || !CDN_HOSTS.has(url.hostname)) return undefined;
  const out = keepPath ? await open(keepPath, "wx").catch(() => undefined) : undefined;
  let ok = false;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "error" });
    if (!response.ok || !response.body) return undefined;
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > limit || !take(chunk.length)) return undefined;
      hash.update(chunk);
      await out?.write(chunk);
    }
    if (size !== a.size && !converted(a)) return undefined;
    ok = true;
    return { sha256: hash.digest("hex"), bytes: size };
  } catch {
    return undefined;
  } finally {
    await out?.close().catch(() => {});
    if (out && !ok) await unlink(keepPath!).catch(() => {});
  }
}

/** A downloaded copy on disk, exactly the hashed bytes. release() gives back its room once it is deleted. */
export interface KeptFile {
  path: string;
  bytes: number;
  release: () => void;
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
  {
    fetcher = fetch,
    now = Date.now,
    keep,
  }: {
    fetcher?: typeof fetch;
    now?: () => number;
    /** Writes each file into dir, which must exist, and hands over the copies that worked. */
    keep?: { dir: string; copy: (a: Attachment, file: KeptFile) => void };
  } = {},
): Promise<AttachmentHashes | undefined> {
  const seen = new Set<string>();
  const chosen: Attachment[] = [];
  for (const a of attachmentsOf(message)) {
    if (seen.has(a.id) || !/^[0-9]+$/.test(a.id) || !Number.isSafeInteger(a.size) || a.size < 0 || a.size > MAX_FILE_BYTES) continue;
    seen.add(a.id);
    chosen.push(a);
  }
  // Each file takes room only as its bytes arrive, from this proof's total and from what all proofs hold.
  let proofTotal = 0;
  const taken = chosen.map(() => 0);
  const takeFor = (i: number) => (bytes: number) => {
    if (proofTotal + bytes > MAX_TOTAL_BYTES || !reserve(bytes)) return false;
    proofTotal += bytes;
    taken[i]! += bytes;
    return true;
  };
  const hashes = await Promise.all(chosen.map((a, i) => hashAttachment(a, fetcher, keep && join(keep.dir, a.id), takeFor(i))));
  chosen.forEach((a, i) => {
    const h = hashes[i];
    // A copy keeps its room until it is deleted; everything else gives it back now.
    if (!keep || !h) return release(taken[i]!);
    let done = false;
    keep.copy(a, { path: join(keep.dir, a.id), bytes: h.bytes, release: () => void (done || ((done = true), release(taken[i]!))) });
  });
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
