import type { DiscordApi } from "./discord.ts";
import { attachmentsOf, proofFileText, saveAttachments, type Download, type Proof } from "./proof.ts";
import { buildSummary } from "./summary.ts";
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
}

/** DMs the proof to the person who ran the command, and posts a copy to the log channel if one is set. */
export async function deliverProof(
  api: DiscordApi,
  download: Download,
  { interaction, message, invoker, proof }: ProveRequest,
  { verifierUrl, logChannelId, maxFileBytes = MAX_FILE_BYTES }: DeliverOptions,
): Promise<void> {
  const reply = (content: string) =>
    api.editReply(interaction.application_id, interaction.token, content);
  const signedAt = Number(proof.timestamp);
  let file: { name: string; data: string } | undefined;
  let saved: Awaited<ReturnType<typeof saveAttachments>> | undefined;

  let delivered = false;
  try {
    const channel = await api.openDm(invoker.id);
    const placeholder = await api.send(channel, "Creating proof…");
    saved = await saveAttachments(proof, attachmentsOf(message), download, maxFileBytes);
    file = { name: `message-${message.id}.proof.json`, data: proofFileText(proof) };
    // A placeholder that cannot be deleted must not stop the proof.
    await api.delete(channel, placeholder).catch(logError);
    await api.send(channel, buildSummary(interaction, message, signedAt, verifierUrl, saved), file);
    delivered = true;
  } catch (error) {
    logError(error);
  }

  if (logChannelId) {
    try {
      if (!saved) saved = await saveAttachments(proof, attachmentsOf(message), download, maxFileBytes);
      file ??= { name: `message-${message.id}.proof.json`, data: proofFileText(proof) };
      const summary = buildSummary(interaction, message, signedAt, verifierUrl, saved, { invoker, delivered });
      await api.send(logChannelId, summary, file);
    } catch (error) {
      logError(error);
    }
  }

  await reply(delivered ? "Sent to your DMs." : "Couldn't DM you. Allow DMs from this app and try again.")
    .catch(logError);
}

function logError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
}
