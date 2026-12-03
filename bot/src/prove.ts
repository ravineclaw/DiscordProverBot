import type { DiscordApi, ProofFile } from "./discord.ts";
import { attachmentsOf, proofFileText, saveAttachments, type Download, type Proof } from "./proof.ts";
import { buildProofMessage, TOKEN_LIFETIME_SECONDS } from "./summary.ts";
import type { Interaction, Message, User } from "./types.ts";

/** Discord's upload limit for a bot message without boosts. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const CHECK_EVERY_MS = 30_000;
const MAX_CHECKS = 60;

export interface ProveRequest {
  interaction: Interaction;
  message: Message;
  invoker: User;
  proof: Proof;
}

/** Caps how many proofs, and how many bytes, are held in memory while their tokens expire. */
export class PendingLimits {
  private total = 0;
  private bytes = 0;
  private readonly perUser = new Map<string, number>();
  private readonly maxTotal: number;
  private readonly maxPerUser: number;
  private readonly maxBytes: number;

  constructor(maxTotal = 100, maxPerUser = 5, maxBytes = 512 * 1024 * 1024) {
    this.maxTotal = maxTotal;
    this.maxPerUser = maxPerUser;
    this.maxBytes = maxBytes;
  }

  reserve(userId: string): boolean {
    const mine = this.perUser.get(userId) ?? 0;
    if (this.total >= this.maxTotal || mine >= this.maxPerUser) return false;
    this.total++;
    this.perUser.set(userId, mine + 1);
    return true;
  }

  addBytes(size: number): boolean {
    if (this.bytes + size > this.maxBytes) return false;
    this.bytes += size;
    return true;
  }

  release(userId: string, size = 0): void {
    this.total--;
    this.bytes -= size;
    const mine = (this.perUser.get(userId) ?? 1) - 1;
    if (mine > 0) this.perUser.set(userId, mine);
    else this.perUser.delete(userId);
  }
}

export interface DeliverOptions {
  verifierUrl: string;
  /** Channel that gets a copy of every proof, with who ran it. */
  logChannelId?: string;
  limits?: PendingLimits;
  maxFileBytes?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const BUSY = "Too many proofs are waiting. Try again in a few minutes.";

/**
 * DMs the proof's embed at once, and adds the file only once Discord rejects
 * the interaction token inside it, so a shared file can't be used to act as
 * the bot. The log channel, if set, gets the same with who ran the command.
 * The proof is only held in memory while waiting.
 */
export async function deliverProof(
  api: DiscordApi,
  download: Download,
  { interaction, message, invoker, proof }: ProveRequest,
  options: DeliverOptions,
): Promise<void> {
  const { application_id: appId, token } = interaction;
  const fail = (text: string) => api.editReply(appId, token, text).catch(logError);
  const { limits } = options;
  if (limits && !limits.reserve(invoker.id)) return fail(BUSY);
  let held = 0;
  try {
    const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
    const saved = await saveAttachments(proof, attachmentsOf(message), download, maxFileBytes);
    const file: ProofFile = { name: `message-${message.id}.proof.json`, data: proofFileText(proof) };
    const size = Buffer.byteLength(file.data);
    if (limits && !limits.addBytes(size)) return fail(BUSY);
    held = size;
    await post(api, { interaction, message, invoker, proof }, options, saved, file);
  } finally {
    limits?.release(invoker.id, held);
  }
}

async function post(
  api: DiscordApi,
  { interaction, message, invoker, proof }: ProveRequest,
  { verifierUrl, logChannelId, now = Date.now, wait = sleep }: DeliverOptions,
  saved: Awaited<ReturnType<typeof saveAttachments>>,
  file: ProofFile,
): Promise<void> {
  const { application_id: appId, token } = interaction;
  const signedAt = Number(proof.timestamp);
  const fileAt = signedAt + TOKEN_LIFETIME_SECONDS;
  type Log = { invoker: User; delivered: boolean };
  const build = (state: "waiting" | "sent" | "failed", log?: Log) =>
    buildProofMessage(interaction, message, signedAt, verifierUrl, saved, { log, fileAt, fileState: state });

  const posted: { channel: string; id: string; log?: Log }[] = [];
  try {
    const channel = await api.openDm(invoker.id);
    posted.push({ channel, id: await api.send(channel, build("waiting")) });
  } catch (error) {
    logError(error);
  }
  const delivered = posted.length > 0;

  if (logChannelId) {
    const log = { invoker, delivered };
    try {
      posted.push({ channel: logChannelId, id: await api.send(logChannelId, build("waiting", log)), log });
    } catch (error) {
      logError(error);
    }
  }

  await (delivered
    ? api.deleteReply(appId, token)
    : api.editReply(appId, token, "Couldn't DM you. Allow DMs from this app and try again.")
  ).catch(logError);
  if (!posted.length) return;

  // Never trust the clock alone: the file goes out only once Discord itself rejects the token.
  await wait(Math.max(0, fileAt * 1000 - now()));
  let dead = false;
  for (let check = 0; check < MAX_CHECKS && !dead; check++) {
    if (check) await wait(CHECK_EVERY_MS);
    dead = await api.tokenRejected(appId, token).catch((error) => (logError(error), false));
  }
  if (!dead) console.error(`Interaction ${interaction.id}: token still accepted, file not sent`);

  for (const { channel, id, log } of posted) {
    const final = build(dead ? "sent" : "failed", log);
    const attached = dead ? file : undefined;
    // Edits don't notify. In the DM the finished proof is sent as a new message and the
    // waiting one deleted, so the user gets one notification and one message is left.
    if (!log) {
      try {
        await api.send(channel, final, attached);
        await api.delete(channel, id).catch(logError);
        continue;
      } catch (error) {
        logError(error);
      }
    }
    await api.edit(channel, id, final, attached).catch(logError);
  }
}

function logError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
}
