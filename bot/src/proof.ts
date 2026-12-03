import type { Attachment, Message } from "./types.ts";

/** A copy of an attachment, saved by the bot. Discord does not sign these bytes. */
export interface SavedAttachment {
  id: string;
  data_b64: string;
}

export interface Proof {
  v: 1;
  timestamp: string;
  signature: string;
  body_b64: string;
  key_at_proof_time?: string;
  attachments?: SavedAttachment[];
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

/** The message's own attachments and those on a message it forwards. */
export function attachmentsOf(message: Message): Attachment[] {
  const forwarded = message.message_snapshots?.flatMap((s) => s.message.attachments ?? []) ?? [];
  return [...(message.attachments ?? []), ...forwarded];
}

// Only Discord's own file hosts. The URL is in a signed body, but there is no reason to fetch anything else.
const DISCORD_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export function isDiscordFile(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && DISCORD_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export type Download = (url: string, maxBytes: number) => Promise<Buffer>;

export interface SaveResult {
  saved: string[];
  /** Filenames that were left out, with the reason. */
  skipped: { filename: string; reason: "too big" | "download failed" }[];
}

/**
 * Adds copies of the attachments to the proof, smallest first, while the
 * proof file stays within maxFileBytes. Attachments that do not fit or cannot
 * be downloaded are left out and reported. The signature is not affected.
 */
export async function saveAttachments(
  proof: Proof,
  attachments: Attachment[],
  download: Download,
  maxFileBytes: number,
): Promise<SaveResult> {
  const result: SaveResult = { saved: [], skipped: [] };
  const saved: SavedAttachment[] = [];
  const unique = [...new Map(attachments.map((a) => [a.id, a])).values()];
  const sizeWith = (list: SavedAttachment[]) =>
    Buffer.byteLength(proofFileText({ ...proof, attachments: list }));

  for (const a of unique.sort((x, y) => x.size - y.size)) {
    // A rough check first, so files that cannot fit are not downloaded.
    const room = maxFileBytes - sizeWith(saved);
    if (Math.ceil(a.size / 3) * 4 > room) {
      result.skipped.push({ filename: a.filename, reason: "too big" });
      continue;
    }
    let data: Buffer;
    try {
      if (!isDiscordFile(a.url)) throw new Error("Not a Discord file address");
      data = await download(a.url, a.size);
    } catch (error) {
      console.error(`Attachment ${a.id}: ${error instanceof Error ? error.message : error}`);
      result.skipped.push({ filename: a.filename, reason: "download failed" });
      continue;
    }
    const next = [...saved, { id: a.id, data_b64: data.toString("base64") }];
    if (sizeWith(next) > maxFileBytes) {
      result.skipped.push({ filename: a.filename, reason: "too big" });
      continue;
    }
    saved.push(next.at(-1)!);
    result.saved.push(a.filename);
  }
  if (saved.length) proof.attachments = saved;
  return result;
}
