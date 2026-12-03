import type { DiscordApi, ProofFile } from "./discord.ts";
import { attachmentsOf, proofFileText, saveAttachments, type Download, type Proof, type SaveResult } from "./proof.ts";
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
  /** Users whose proofs are sent at once, without waiting for the token to expire. */
  instantUserIds?: Set<string>;
  store?: PendingStore;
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
 * A waiting proof is kept in the store, if one is given, so a restart can finish it.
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
    const size = Buffer.byteLength(proofFileText(proof));
    if (limits && !limits.addBytes(size)) return fail(BUSY);
    held = size;
    await post(api, { interaction, message, invoker, proof }, options, saved);
  } finally {
    limits?.release(invoker.id, held);
  }
}

type Log = { invoker: User; delivered: boolean };
type Posted = { channel: string; id: string; log?: Log };

/** Everything needed to finish a proof after a restart. */
export interface PendingProof {
  interaction: Interaction;
  message: Message;
  invoker: User;
  proof: Proof;
  saved: SaveResult;
  posted: Posted[];
}

/** Keeps waiting proofs somewhere that survives a restart. */
export interface PendingStore {
  save(proof: PendingProof): void;
  remove(interactionId: string): void;
  list(): PendingProof[];
}

const fileOf = (message: Message, proof: Proof): ProofFile =>
  ({ name: `message-${message.id}.proof.json`, data: proofFileText(proof) });

function builder(p: Omit<PendingProof, "posted">, verifierUrl: string) {
  const signedAt = Number(p.proof.timestamp);
  const fileAt = signedAt + TOKEN_LIFETIME_SECONDS;
  return (state: "waiting" | "sent" | "failed", log?: Log) =>
    buildProofMessage(p.interaction, p.message, signedAt, verifierUrl, p.saved, { log, fileAt, fileState: state });
}

async function post(
  api: DiscordApi,
  { interaction, message, invoker, proof }: ProveRequest,
  options: DeliverOptions,
  saved: SaveResult,
): Promise<void> {
  const { verifierUrl, logChannelId, store } = options;
  const { application_id: appId, token } = interaction;
  const build = builder({ interaction, message, invoker, proof, saved }, verifierUrl);
  // Listed users get the file at once, with a token inside that still works for 15 minutes.
  const instant = options.instantUserIds?.has(invoker.id) ?? false;
  // Only their own DM gets the file early. The log copy still waits for the token to die.
  const dmFile = instant ? fileOf(message, proof) : undefined;
  let delivered = false;

  const posted: Posted[] = [];
  try {
    const channel = await api.openDm(invoker.id);
    const id = await api.send(channel, build(instant ? "sent" : "waiting"), dmFile);
    delivered = true;
    if (!instant) posted.push({ channel, id });
  } catch (error) {
    logError(error);
  }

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

  const pending = { interaction, message, invoker, proof, saved, posted };
  try {
    store?.save(pending);
  } catch (error) {
    logError(error);
  }
  await finishProof(api, pending, options);
}

/**
 * Waits until Discord rejects the token in the proof, then posts the finished proof.
 * Also used after a restart for proofs that were still waiting.
 */
export async function finishProof(api: DiscordApi, pending: PendingProof, options: DeliverOptions): Promise<void> {
  const { now = Date.now, wait = sleep, store } = options;
  const { interaction, message, proof, posted } = pending;
  const { application_id: appId, token } = interaction;
  const build = builder(pending, options.verifierUrl);
  const fileAt = Number(proof.timestamp) + TOKEN_LIFETIME_SECONDS;

  // Never trust the clock alone: the file goes out only once Discord itself rejects the token.
  await wait(Math.max(0, fileAt * 1000 - now()));
  let dead = false;
  for (let check = 0; check < MAX_CHECKS && !dead; check++) {
    if (check) await wait(CHECK_EVERY_MS);
    dead = await api.tokenRejected(appId, token).catch((error) => (logError(error), false));
  }
  if (!dead) console.error(`Interaction ${interaction.id}: token still accepted, file not sent`);

  const file = dead ? fileOf(message, proof) : undefined;
  for (const { channel, id, log } of posted) {
    const final = build(dead ? "sent" : "failed", log);
    // Edits don't notify. In the DM the finished proof is sent as a new message and the
    // waiting one deleted, so the user gets one notification and one message is left.
    const replace = async () => {
      await api.send(channel, final, file);
      await api.delete(channel, id).catch(logError);
    };
    // The log copy is edited in place; if that fails (for example a message in an older
    // layout that can't be edited into this one), it is replaced instead.
    const [first, second] = log ? [() => api.edit(channel, id, final, file), replace] : [replace, () => api.edit(channel, id, final, file)];
    try {
      await first();
    } catch (error) {
      logError(error);
      await second().catch(logError);
    }
  }
  try {
    store?.remove(interaction.id);
  } catch (error) {
    logError(error);
  }
}

/** Picks up proofs that were waiting when the bot stopped. */
export function resumePending(api: DiscordApi, options: DeliverOptions): number {
  const waiting = options.store?.list() ?? [];
  for (const pending of waiting) finishProof(api, pending, options).catch(logError);
  return waiting.length;
}

function logError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
}
