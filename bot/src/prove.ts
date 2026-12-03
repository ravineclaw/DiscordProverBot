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

/** DMs the proof to the person who ran the command. Nothing is kept. */
export async function deliverProof(
  api: DiscordApi,
  download: Download,
  { interaction, message, invoker, proof }: ProveRequest,
  verifierUrl: string,
  maxFileBytes = MAX_FILE_BYTES,
): Promise<void> {
  const reply = (content: string) =>
    api.editReply(interaction.application_id, interaction.token, content);

  try {
    const channel = await api.openDm(invoker.id);
    const placeholder = await api.send(channel, "Creating proof…");
    const saved = await saveAttachments(proof, attachmentsOf(message), download, maxFileBytes);
    const summary = buildSummary(interaction, message, Number(proof.timestamp), verifierUrl, saved);
    const file = { name: `message-${message.id}.proof.json`, data: proofFileText(proof) };
    // A placeholder that cannot be deleted must not stop the proof.
    await api.delete(channel, placeholder).catch(logError);
    await api.send(channel, summary, file);
  } catch (error) {
    logError(error);
    await reply(
      "Couldn't DM you. Allow DMs from this app and try again.",
    ).catch(logError);
    return;
  }
  await reply("Sent to your DMs.").catch(logError);
}

function logError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
}
