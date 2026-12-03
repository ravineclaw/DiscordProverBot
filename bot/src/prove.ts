import type { AttachmentHashes } from "./attest.ts";
import type { DiscordApi, ProofFile } from "./discord.ts";
import { proofFileText, type Proof } from "./proof.ts";
import { buildProofMessage, TOKEN_LIFETIME_SECONDS } from "./summary.ts";
import type { Interaction, Message, User } from "./types.ts";

const CHECK_EVERY_MS = 30_000;
const MAX_CHECKS = 60;

export interface ProveRequest {
  interaction: Interaction;
  message: Message;
  invoker: User;
  proof: Proof;
}

/** Caps how many proofs wait at once while their tokens expire, in total and per person. */
export class PendingLimits {
  private total = 0;
  private readonly perUser = new Map<string, number>();
  private readonly maxTotal: number;
  private readonly maxPerUser: number;

  constructor(maxTotal = 100, maxPerUser = 5) {
    this.maxTotal = maxTotal;
    this.maxPerUser = maxPerUser;
  }

  reserve(userId: string): boolean {
    const mine = this.perUser.get(userId) ?? 0;
    if (this.total >= this.maxTotal || mine >= this.maxPerUser) return false;
    this.total++;
    this.perUser.set(userId, mine + 1);
    return true;
  }

  release(userId: string): void {
    this.total--;
    const mine = (this.perUser.get(userId) ?? 1) - 1;
    if (mine > 0) this.perUser.set(userId, mine);
    else this.perUser.delete(userId);
  }
}

export interface DeliverOptions {
  verifierUrl: string;
  limits?: PendingLimits;
  store?: PendingStore;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  /** Hashes the attachments and signs the hashes with the bot's key. Runs while the follow-ups are used up. */
  hashAttachments?: (message: Message, proof: Proof) => Promise<AttachmentHashes | undefined>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const BUSY = "Too many proofs are waiting. Try again in a few minutes.";

/**
 * The proof file holds an interaction token that works for 15 minutes, and Discord
 * can't revoke it. What it could do is post messages as the app, so the bot first
 * uses up the token's follow-up limit; after that the file is sent at once. If that
 * can't be confirmed, the DM waits until Discord rejects the token before adding the
 * file. A waiting proof is kept in the store, if one is given, so a restart can finish it.
 */
export async function deliverProof(
  api: DiscordApi,
  { interaction, message, invoker, proof }: ProveRequest,
  options: DeliverOptions,
): Promise<void> {
  const { application_id: appId, token } = interaction;
  const fail = (text: string) => api.editReply(appId, token, text).catch(logError);
  const { limits } = options;
  if (limits && !limits.reserve(invoker.id)) return fail(BUSY);
  try {
    await post(api, { interaction, message, invoker, proof }, options);
  } finally {
    limits?.release(invoker.id);
  }
}

type Posted = { channel: string; id: string };

/** Everything needed to finish a proof after a restart. */
export interface PendingProof {
  interaction: Interaction;
  message: Message;
  invoker: User;
  proof: Proof;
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
  return (state: "waiting" | "sent" | "failed") =>
    buildProofMessage(p.interaction, p.message, signedAt, verifierUrl, { fileAt, fileState: state });
}

async function post(
  api: DiscordApi,
  { interaction, message, invoker, proof }: ProveRequest,
  options: DeliverOptions,
): Promise<void> {
  const { verifierUrl, store } = options;
  const { application_id: appId, token } = interaction;
  const hashing = options.hashAttachments?.(message, proof).catch((error) => (logError(error), undefined));
  const build = builder({ interaction, message, invoker, proof }, verifierUrl);
  const instant = followUpsLimited(interaction) && (await useUpFollowUps(api, appId, token));
  const attachmentHashes = await hashing;
  if (attachmentHashes) proof = { ...proof, attachment_hashes: attachmentHashes };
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

  await (delivered
    ? api.deleteReply(appId, token)
    : api.editReply(appId, token, "Couldn't DM you. Allow DMs from this app and try again.")
  ).catch(logError);
  if (!posted.length) return;

  const pending = { interaction, message, invoker, proof, posted };
  try {
    store?.save(pending);
  } catch (error) {
    logError(error);
  }
  await finishProof(api, pending, options);
}

/**
 * Discord caps follow-ups at 5 only when the app is user installed and not installed in
 * the server. Where it is installed in the server there is no cap, so posting follow-ups
 * can't lock the token and the proof waits for it to expire instead.
 */
export function followUpsLimited(interaction: Interaction): boolean {
  const owners = interaction.authorizing_integration_owners;
  return !owners || !("0" in owners);
}

// The first follow-up after the deferred reply only edits that reply, then 5 more are allowed.
const BURST = 6;
// Safety cap if Discord ever allows more than expected.
const MAX_FOLLOW_UPS = 20;

/**
 * Posts the expected number of hidden follow-ups at once, deletes them, then posts one
 * more to see Discord refuse it. Deleting them does not give the token its follow-ups
 * back, so it can no longer post anything. True only once Discord has said the limit is reached.
 */
export async function useUpFollowUps(api: DiscordApi, appId: string, token: string): Promise<boolean> {
  const post = () => api.followUp(appId, token, "Locking proof");
  const remove = (ids: (string | "limit")[]) =>
    Promise.all(ids.filter((id) => id !== "limit").map((id) => api.deleteFollowUp(appId, token, id).catch(logError)));
  try {
    // allSettled, so every posted one is deleted even if another fails.
    const settled = await Promise.allSettled(Array.from({ length: BURST }, post));
    const burst = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    await remove(burst);
    if (burst.length < BURST) throw (settled.find((s) => s.status === "rejected") as PromiseRejectedResult).reason;
    if (burst.includes("limit")) return true;
    for (let i = BURST; i < MAX_FOLLOW_UPS; i++) {
      const id = await post();
      if (id === "limit") return true;
      await remove([id]);
    }
  } catch (error) {
    logError(error);
  }
  return false;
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
  const final = build(dead ? "sent" : "failed");
  for (const { channel, id } of posted) {
    // Edits don't notify, so the finished proof is sent as a new message and the waiting one
    // deleted: one notification, one message left. If sending fails, the waiting one is edited.
    try {
      await api.send(channel, final, file);
      await api.delete(channel, id).catch(logError);
    } catch (error) {
      logError(error);
      await api.edit(channel, id, final, file).catch(logError);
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
