import { openAsBlob } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { heldBytes, type AttachmentHashes, type KeptFile } from "./attest.ts";
import { retried, type DiscordApi, type ProofFile } from "./discord.ts";
import { proofFileText, type Proof } from "./proof.ts";
import { buildProofMessage, copyName, TOKEN_LIFETIME_SECONDS } from "./summary.ts";
import { usageOf, type Delivery, type Usage } from "./stats.ts";
import type { Attachment, Interaction, Message, User } from "./types.ts";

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
  /** Pause between the locking follow-ups, so each count can be read. */
  pause?: (ms: number) => Promise<void>;
  /**
   * Hashes the attachments and signs the hashes with the bot's key. Runs while the follow-ups are used up.
   * With keep, each file is also written into keep.dir, exactly as hashed, and handed to keep.copy.
   */
  hashAttachments?: (
    message: Message,
    proof: Proof,
    keep?: { dir: string; copy: (a: Attachment, file: KeptFile) => void },
  ) => Promise<AttachmentHashes | undefined>;
  /** Folder for the copies of the attachments sent with the proof. Without it, none are sent. */
  copiesDir?: string;
  /** Stores one use for the stats. Errors are logged, never shown to the user. */
  record?: (usage: Usage) => void;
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
  if (limits && !limits.reserve(invoker.id)) {
    note(options, { interaction, message, invoker, proof }, "busy");
    return fail(BUSY);
  }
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
  /** The copies attached to the proof message. Only in memory, so gone after a restart. */
  copies?: Copy[];
  /** IDs of the attachments copied into the proof message. Kept, so a restart knows the waiting message holds them. */
  copied?: string[];
  /** IDs of the attachments to send in the messages after the proof. */
  below?: string[];
  /** Their copies, sent after the finished proof. Only in memory, so gone after a restart. */
  afterCopies?: Copy[];
}

/** The bot's copy of an attachment: exactly the bytes it hashed, on disk until the proof is done. */
export type Copy = { id: string; name: string; path: string; bytes: number; release: () => void };

// Largest file a bot can upload, measured 2026-12-14: 20 MiB passed at 19.8 and failed at 20.1. A little under, to be safe.
export const PART_BYTES = 20 * 1024 * 1024 - 512 * 1024;
// Files per message. On the proof message one of them is the proof file.
const FILES_PER_MESSAGE = 10;

/** Which copies go on the proof message: the smallest whole files, up to nine. The rest are sent after it. */
export function splitCopies(copies: Copy[]): { attached: Copy[]; after: Copy[] } {
  const sorted = [...copies].sort((x, y) => x.bytes - y.bytes);
  const attached = sorted.filter((c) => c.bytes <= PART_BYTES).slice(0, FILES_PER_MESSAGE - 1);
  return { attached, after: sorted.filter((c) => !attached.includes(c)) };
}

const blobOf = async (c: Copy) => (await openAsBlob(c.path)) as Blob;

// Everything the bot sends to one DM goes through that DM's queue, one message at a time, so two
// proofs never mix and parts always arrive in order after their proof.
const queues = new Map<string, Promise<unknown>>();
export function inOrder<T>(channel: string, run: () => Promise<T>): Promise<T> {
  const result = (queues.get(channel) ?? Promise.resolve()).then(run, run);
  const tail = result.catch(() => {});
  queues.set(channel, tail);
  void tail.then(() => { if (queues.get(channel) === tail) queues.delete(channel); });
  return result;
}

/** Sends with the copies, or without them if Discord refuses the upload, so the proof still arrives. */
async function sendProof(
  api: DiscordApi,
  channel: string,
  build: (state: State, copied: string[], after: string[]) => ReturnType<typeof buildProofMessage>,
  state: State,
  file: ProofFile | undefined,
  copies: Copy[],
  after: string[],
  pause: (ms: number) => Promise<void>,
): Promise<{ id: string; copied: string[] }> {
  if (copies.length) {
    try {
      const images = await Promise.all(copies.map(async (c) => ({ name: c.name, data: await blobOf(c) })));
      const copied = copies.map((c) => c.id);
      return { id: await retried(() => api.send(channel, build(state, copied, after), file, images), pause), copied };
    } catch (error) {
      logError(error);
    }
  }
  return { id: await retried(() => api.send(channel, build(state, [], after), file), pause), copied: [] };
}

type Piece = { id: string; file: () => Promise<ProofFile> };

/** A file over PART_BYTES cut into numbered parts, which the verifier joins back together. */
export function partsOf(c: Copy): { name: string; start: number; end: number }[] {
  const count = Math.ceil(c.bytes / PART_BYTES);
  const width = String(count).length;
  return Array.from({ length: count }, (_, i) => ({
    name: `${c.name}.part${String(i + 1).padStart(width, "0")}of${count}`,
    start: i * PART_BYTES,
    end: Math.min(c.bytes, (i + 1) * PART_BYTES),
  }));
}

/**
 * Sends the copies that didn't fit on the proof message, in messages that don't notify, ten files each.
 * Whole files share messages; each split file gets messages of its own. Returns the IDs fully sent.
 */
async function sendAfter(api: DiscordApi, channel: string, copies: Copy[], pause: (ms: number) => Promise<void>, replyTo?: string): Promise<string[]> {
  const groups: { label: string; pieces: Piece[] }[] = [];
  const whole = copies.filter((c) => c.bytes <= PART_BYTES);
  if (whole.length) {
    groups.push({ label: "Attachments from the proof above", pieces: whole.map((c) => ({ id: c.id, file: async () => ({ name: c.name, data: await blobOf(c) }) })) });
  }
  for (const c of copies.filter((c) => c.bytes > PART_BYTES)) {
    const pieces = partsOf(c).map((p) => ({ id: c.id, file: async () => ({ name: p.name, data: (await blobOf(c)).slice(p.start, p.end) }) }));
    groups.push({ label: `${c.name} in ${pieces.length} parts. Drop them all on the verifier to join them`, pieces });
  }
  const failed = new Set<string>();
  for (const { label, pieces } of groups) {
    const count = Math.ceil(pieces.length / FILES_PER_MESSAGE);
    for (let b = 0; b < count; b++) {
      const batch = pieces.slice(b * FILES_PER_MESSAGE, (b + 1) * FILES_PER_MESSAGE);
      try {
        const files = await Promise.all(batch.map((p) => p.file()));
        const content = count > 1 ? `${label}, ${b + 1}/${count}` : label;
        await retried(() => api.send(channel, { content: content.slice(0, 2000), silent: true, replyTo }, undefined, files), pause);
      } catch (error) {
        logError(error);
        for (const p of batch) failed.add(p.id);
      }
    }
  }
  return [...new Set(copies.map((c) => c.id))].filter((id) => !failed.has(id));
}

const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

/**
 * One line per proof in the journal, for finding slow or heavy proofs later: sizes and times only,
 * never names, text or authors. Read with journalctl -u proverbot | grep Proof.
 */
function logTimes(id: string, all: Copy[], attached: Copy[], after: Copy[], started: number, hashedAt: number, instant: boolean) {
  const now = Date.now();
  const bytes = all.reduce((sum, c) => sum + c.bytes, 0);
  const whole = after.filter((c) => c.bytes <= PART_BYTES).length;
  const messages = Math.ceil(whole / FILES_PER_MESSAGE) +
    after.filter((c) => c.bytes > PART_BYTES).reduce((sum, c) => sum + Math.ceil(Math.ceil(c.bytes / PART_BYTES) / FILES_PER_MESSAGE), 0);
  console.log(
    `Proof ${id}: ${all.length} files, ${mib(bytes)} MiB, hashed in ${((hashedAt - started) / 1000).toFixed(1)}s, ` +
      `${attached.length} on the proof message, ${after.length} in ${messages} messages after it, ` +
      `${instant ? "sent" : "first message sent"} in ${((now - started) / 1000).toFixed(1)}s, ${mib(heldBytes())} MiB held by all proofs`,
  );
}

async function deleteCopies(copies: Copy[], dir: string | undefined): Promise<void> {
  for (const c of copies) c.release();
  if (dir) await rm(dir, { recursive: true, force: true }).catch(logError);
}

/** Keeps waiting proofs somewhere that survives a restart. */
export interface PendingStore {
  save(proof: PendingProof): void;
  remove(interactionId: string): void;
  list(): PendingProof[];
}

const fileOf = (message: Message, proof: Proof): ProofFile =>
  ({ name: `message-${message.id}.proof.json`, data: proofFileText(proof) });

type State = "waiting" | "sent" | "failed";

function builder(p: Omit<PendingProof, "posted">, verifierUrl: string) {
  const signedAt = Number(p.proof.timestamp);
  const fileAt = signedAt + TOKEN_LIFETIME_SECONDS;
  return (state: State, copied: string[] = [], below: string[] = []) =>
    buildProofMessage(p.interaction, p.message, signedAt, verifierUrl, { fileAt, fileState: state, copied, below });
}

async function post(
  api: DiscordApi,
  { interaction, message, invoker, proof }: ProveRequest,
  options: DeliverOptions,
): Promise<void> {
  const { verifierUrl, store } = options;
  const { application_id: appId, token } = interaction;
  const all: Copy[] = [];
  const dir = options.copiesDir && /^[0-9]+$/.test(interaction.id) ? join(options.copiesDir, interaction.id) : undefined;
  const madeDir = dir ? await mkdir(dir, { recursive: true }).then(() => true, (error) => (logError(error), false)) : false;
  const keep = madeDir
    ? { dir: dir!, copy: (a: Attachment, f: KeptFile) => void all.push({ id: a.id, name: copyName(a), ...f }) }
    : undefined;
  const started = Date.now();
  let hashedAt = started;
  const hashing = options.hashAttachments?.(message, proof, keep)
    .catch((error) => (logError(error), undefined))
    .finally(() => void (hashedAt = Date.now()));
  const build = builder({ interaction, message, invoker, proof }, verifierUrl);
  const { locked: instant, last } = await useUpFollowUps(api, appId, token, options.pause ?? sleep);
  const attachmentHashes = await hashing;
  if (attachmentHashes) proof = { ...proof, attachment_hashes: attachmentHashes };
  // Copies only go with a signed hash, so each one can be checked against it on the verifier.
  const { attached, after } = attachmentHashes ? splitCopies(all) : { attached: [], after: [] };
  const dmFile = instant ? fileOf(message, proof) : undefined;
  let delivered = false;
  let copied: string[] = [];

  const pause = options.pause ?? sleep;
  const below = after.map((c) => c.id);
  const posted: Posted[] = [];
  try {
    const channel = await retried(() => api.openDm(invoker.id), pause);
    // The proof first, then the files that didn't fit on it, as one turn of the DM's queue.
    // A proof that has to wait sends those files after its finished message instead.
    await inOrder(channel, async () => {
      const sent = await sendProof(api, channel, build, instant ? "sent" : "waiting", dmFile, attached, below, pause);
      delivered = true;
      copied = sent.copied;
      if (!instant) posted.push({ channel, id: sent.id });
      else if (after.length) await sendAfter(api, channel, after, pause, sent.id);
    });
  } catch (error) {
    logError(error);
  }
  logTimes(interaction.id, all, attached, after, started, hashedAt, instant);
  // A waiting proof keeps the copies on its message and those still to send; otherwise all are done with.
  const kept = posted.length ? all.filter((c) => copied.includes(c.id) || after.includes(c)) : [];
  if (!kept.length) await deleteCopies(all, madeDir ? dir : undefined);
  else for (const c of all) if (!kept.includes(c)) c.release();

  // Discord turns the first follow-up into the hidden reply, so that reply is gone once the first
  // is deleted. The last follow-up, still on screen, takes its place.
  const noDm = "Couldn't DM you. Allow DMs from this app and try again.";
  await (delivered
    ? last ? api.deleteFollowUp(appId, token, last) : api.deleteReply(appId, token)
    : last ? api.editFollowUp(appId, token, last, noDm) : api.editReply(appId, token, noDm)
  ).catch(logError);
  note(options, { interaction, message, invoker, proof }, !delivered ? "no_dm" : instant ? "instant" : "delayed");
  if (!posted.length) return;

  const saved: PendingProof = { interaction, message, invoker, proof, posted, copied, below };
  try {
    // The copies stay out of the store: too big, and the waiting message already holds its own.
    store?.save(saved);
  } catch (error) {
    logError(error);
  }
  try {
    await finishProof(api, { ...saved, copies: kept.filter((c) => copied.includes(c.id)), afterCopies: after }, options);
  } finally {
    await deleteCopies(kept, dir);
  }
}

const MAX_FOLLOW_UPS = 20;
// How many follow-ups Discord allowed per interaction when tested on 2026-12-03. Used for the count
// shown and to tell which one is the last.
const EXPECTED_FOLLOW_UPS = 6;
// How long each count stays on screen before the next one.
const SHOW_EACH_MS = 500;

/**
 * Posts hidden follow-ups until Discord refuses any more, deleting all but the last. Deleting
 * them does not give the token its follow-ups back, so it can no longer post anything.
 * locked is true only once Discord has said the limit is reached. last is the follow-up left
 * on screen, for the caller to delete or turn into an error.
 */
export async function useUpFollowUps(
  api: DiscordApi,
  appId: string,
  token: string,
  pause: (ms: number) => Promise<void> = sleep,
): Promise<{ locked: boolean; last?: string }> {
  let last: string | undefined;
  try {
    for (let i = 0; i < MAX_FOLLOW_UPS; i++) {
      const id = await api.followUp(appId, token, `Securing proof ${Math.min(i + 1, EXPECTED_FOLLOW_UPS)}/${EXPECTED_FOLLOW_UPS}`);
      if (id === "limit") return { locked: true, last };
      if (last) await api.deleteFollowUp(appId, token, last).catch(logError);
      last = undefined;
      // Deleted at once, so at most one hidden message shows at a time, in place of "thinking".
      await pause(SHOW_EACH_MS);
      if (i + 1 >= EXPECTED_FOLLOW_UPS) last = id;
      else await api.deleteFollowUp(appId, token, id).catch(logError);
    }
  } catch (error) {
    logError(error);
  }
  return { locked: false, last };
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
  const state = dead ? "sent" : "failed";
  const copied = pending.copied ?? [];
  // After a restart the copies are gone from disk. The waiting message still holds its own;
  // the ones meant for after it can't be sent, and the finished proof says so.
  const afterCopies = pending.afterCopies ?? [];
  const below = afterCopies.length ? (pending.below ?? []) : [];
  const final = build(state, copied, below);
  const lostCopies = copied.length > 0 && !pending.copies?.length;
  const pause = options.pause ?? sleep;
  for (const { channel, id } of posted) {
    await inOrder(channel, async () => {
      if (lostCopies) {
        // An edit without files keeps the message's attachments, so the copies stay; the proof file comes on its own.
        await api.edit(channel, id, final).catch(logError);
        if (file) await retried(() => api.send(channel, { content: "Proof file for this message", replyTo: id }, file), pause).catch(logError);
        return;
      }
      // Edits don't notify, so the finished proof is sent as a new message and the waiting one
      // deleted: one notification, one message left. If sending fails, the waiting one is edited.
      let proofId = id;
      try {
        proofId = (await sendProof(api, channel, build, state, file, pending.copies ?? [], below, pause)).id;
        await api.delete(channel, id).catch(logError);
      } catch (error) {
        logError(error);
        await api.edit(channel, id, build(state, [], below), file).catch(logError);
      }
      if (afterCopies.length) await sendAfter(api, channel, afterCopies, pause, proofId);
    });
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

function note(options: DeliverOptions, r: ProveRequest, delivery: Delivery): void {
  try {
    options.record?.(usageOf(r.interaction, r.message, r.invoker, Number(r.proof.timestamp), delivery));
  } catch (error) {
    logError(error);
  }
}

function logError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
}
