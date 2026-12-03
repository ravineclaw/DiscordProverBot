import type { DiscordApi, ProofFile } from "./discord.ts";
import { attachmentsOf, proofFileText, saveAttachments, type Download, type Proof } from "./proof.ts";
import { buildProofMessage, TOKEN_LIFETIME_SECONDS } from "./summary.ts";
import type { Interaction, Message, User } from "./types.ts";

/** Discord's upload limit for a bot message without boosts. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface ProveRequest {
  interaction: Interaction;
  message: Message;
  invoker: User;
  proof: Proof;
}

export interface DeliverOptions {
  verifierUrl: string;
  /** Channel that gets a copy of every proof, with who ran it. */
  logChannelId?: string;
  maxFileBytes?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * DMs the proof's embed at once, and adds the file once the interaction token
 * inside it has expired, so a shared file can't be used to act as the bot.
 * The log channel, if set, gets the same with who ran the command.
 * The proof is only held in memory while waiting.
 */
export async function deliverProof(
  api: DiscordApi,
  download: Download,
  { interaction, message, invoker, proof }: ProveRequest,
  { verifierUrl, logChannelId, maxFileBytes = MAX_FILE_BYTES, now = Date.now, wait = sleep }: DeliverOptions,
): Promise<void> {
  const signedAt = Number(proof.timestamp);
  const fileAt = signedAt + TOKEN_LIFETIME_SECONDS;
  const saved = await saveAttachments(proof, attachmentsOf(message), download, maxFileBytes);
  const file: ProofFile = { name: `message-${message.id}.proof.json`, data: proofFileText(proof) };
  const build = (pending: boolean, log?: { invoker: User; delivered: boolean }) =>
    buildProofMessage(interaction, message, signedAt, verifierUrl, saved, { log, fileAt: pending ? fileAt : undefined });

  const posted: { channel: string; id: string; log?: { invoker: User; delivered: boolean } }[] = [];
  try {
    const channel = await api.openDm(invoker.id);
    posted.push({ channel, id: await api.send(channel, build(true)) });
  } catch (error) {
    logError(error);
  }
  const delivered = posted.length > 0;

  if (logChannelId) {
    const log = { invoker, delivered };
    try {
      posted.push({ channel: logChannelId, id: await api.send(logChannelId, build(true, log)), log });
    } catch (error) {
      logError(error);
    }
  }

  const { application_id: appId, token } = interaction;
  await (delivered
    ? api.deleteReply(appId, token)
    : api.editReply(appId, token, "Couldn't DM you. Allow DMs from this app and try again.")
  ).catch(logError);

  if (!posted.length) return;
  await wait(Math.max(0, fileAt * 1000 - now()));
  for (const { channel, id, log } of posted) {
    await api.edit(channel, id, build(false, log), file).catch(logError);
  }
}

function logError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
}
