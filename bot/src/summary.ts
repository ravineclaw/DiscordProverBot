import type { Interaction, Message } from "./types.ts";

export const MESSAGE_LIMIT = 2000;
export const TOKEN_LIFETIME_SECONDS = 15 * 60;

// Stops text from the proven message closing the code block it is shown in.
const fenceSafe = (text: string) => text.replaceAll("```", "`​`​`");

const escapeMarkdown = (text: string) => text.replace(/[\\`*_~|>\[\]()<#:-]/g, "\\$&");

function discordTime(iso: string): string {
  return `<t:${Math.floor(Date.parse(iso) / 1000)}:F>`;
}

export function buildSummary(
  interaction: Interaction,
  message: Message,
  signedAt: number,
  verifierUrl: string,
): string {
  const { guild_id: guildId } = interaction;
  const channelId = interaction.channel_id ?? message.channel_id;
  const { author } = message;

  const head = [
    "**Proof created**",
    `Author: ${escapeMarkdown(author.global_name ?? author.username)} (${escapeMarkdown(author.username)}), ID \`${author.id}\`${author.bot ? ", bot" : ""}`,
    `Sent: ${discordTime(message.timestamp)}`,
    `Edited: ${message.edited_timestamp ? `yes, ${discordTime(message.edited_timestamp)}` : "no"}`,
    `Webhook: ${message.webhook_id ? "yes" : "no"}`,
    `Attachments: ${message.attachments?.length ?? 0}`,
    `Server ID: ${guildId ? `\`${guildId}\`` : "none (direct message)"}`,
    `Channel ID: \`${channelId}\``,
    `Link: https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${message.id}`,
  ].join("\n");

  const tail = [
    `Verify: upload the attached file at ${verifierUrl}`,
    `Don't share the file before <t:${signedAt + TOKEN_LIFETIME_SECONDS}:t>. Until then it holds a working interaction token.`,
  ].join("\n");

  const wrap = (content: string) => `${head}\n\`\`\`\n${content}\n\`\`\`\n${tail}`;

  if (!message.content) return wrap("(no text content)");

  const content = fenceSafe(message.content);
  const full = wrap(content);
  if (full.length <= MESSAGE_LIMIT) return full;

  const note = "\n[cut short, the proof file has everything]";
  const room = MESSAGE_LIMIT - wrap(note).length;
  // Do not leave half of a surrogate pair at the cut.
  const cut = content.slice(0, room).replace(/[\ud800-\udbff]$/, "");
  return wrap(cut + note);
}
