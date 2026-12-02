import type { DiscordApi } from "./discord.ts";
import type { Proof } from "./proof.ts";
import { buildSummary } from "./summary.ts";
import type { Interaction, Message, User } from "./types.ts";

export interface ProveRequest {
  interaction: Interaction;
  message: Message;
  invoker: User;
  proof: Proof;
}

/** DMs the proof to the person who ran the command. Nothing is kept. */
export async function deliverProof(
  api: DiscordApi,
  { interaction, message, invoker, proof }: ProveRequest,
  verifierUrl: string,
): Promise<void> {
  const reply = (content: string) =>
    api.editReply(interaction.application_id, interaction.token, content);

  try {
    const channel = await api.openDm(invoker.id);
    const placeholder = await api.send(channel, "Creating proof…");
    const summary = buildSummary(interaction, message, Number(proof.timestamp), verifierUrl);
    const file = { name: `message-${message.id}.proof.json`, data: JSON.stringify(proof, null, 2) };
    // A placeholder that cannot be deleted must not stop the proof.
    await api.delete(channel, placeholder).catch(logError);
    await api.send(channel, summary, file);
  } catch (error) {
    logError(error);
    await reply(
      "I couldn't DM you the proof. Check that your privacy settings allow DMs from this app, then run the command again.",
    ).catch(logError);
    return;
  }
  await reply("Proof sent to your DMs.").catch(logError);
}

function logError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
}
