import type { SaveResult } from "./proof.ts";
import type { Interaction, Message, User } from "./types.ts";

export const MESSAGE_LIMIT = 2000;
export const TOKEN_LIFETIME_SECONDS = 15 * 60;
const NOT_SAVED_LIMIT = 300;

// Stops text from the proven message closing the code block it is shown in.
const fenceSafe = (text: string) => text.replaceAll("```", "`​`​`");

const escapeMarkdown = (text: string) => text.replace(/[\\`*_~|>\[\]()<#:-]/g, "\\$&");

// Do not leave half of a surrogate pair at a cut.
const cutAt = (text: string, length: number) => text.slice(0, length).replace(/[\ud800-\udbff]$/, "");

function discordTime(iso: string): string {
  return `<t:${Math.floor(Date.parse(iso) / 1000)}:F>`;
}

function attachmentLines({ saved, skipped }: SaveResult): string[] {
  const total = saved.length + skipped.length;
  if (!total) return ["Attachments: none"];
  const lines = [`Attachments: ${total}, ${saved.length} saved in the file`];
  if (skipped.length) {
    const list = skipped.map((s) => `${s.filename} (${s.reason})`).join(", ");
    const shown = list.length > NOT_SAVED_LIMIT ? `${cutAt(list, NOT_SAVED_LIMIT)}…` : list;
    lines.push(`Not saved: ${escapeMarkdown(shown)}`);
  }
  return lines;
}

export function buildSummary(
  interaction: Interaction,
  message: Message,
  signedAt: number,
  verifierUrl: string,
  attachments: SaveResult = { saved: [], skipped: [] },
  log?: { invoker: User; delivered: boolean },
): string {
  const { guild_id: guildId } = interaction;
  const channelId = interaction.channel_id ?? message.channel_id;
  const { author } = message;

  const head = [
    "**Proof created**",
    ...(log
      ? [
          `Run by: ${escapeMarkdown(log.invoker.global_name ?? log.invoker.username)} (${escapeMarkdown(log.invoker.username)}), ID \`${log.invoker.id}\``,
          `DM: ${log.delivered ? "sent" : "failed"}`,
        ]
      : []),
    `Author: ${escapeMarkdown(author.global_name ?? author.username)} (${escapeMarkdown(author.username)}), ID \`${author.id}\`${author.bot ? ", bot" : ""}`,
    `Sent: ${discordTime(message.timestamp)}`,
    `Edited: ${message.edited_timestamp ? `yes, ${discordTime(message.edited_timestamp)}` : "no"}`,
    `Webhook: ${message.webhook_id ? "yes" : "no"}`,
    ...attachmentLines(attachments),
    `Server ID: ${guildId ? `\`${guildId}\`` : "none (direct message)"}`,
    `Channel ID: \`${channelId}\``,
    `Link: https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${message.id}`,
  ].join("\n");

  const tail = [
    `Verify at ${verifierUrl}`,
    `Don't share the file before <t:${signedAt + TOKEN_LIFETIME_SECONDS}:t>.`,
  ].join("\n");

  const wrap = (content: string) => `${head}\n\`\`\`\n${content}\n\`\`\`\n${tail}`;

  if (!message.content) return wrap("(no text)");

  const content = fenceSafe(message.content);
  const full = wrap(content);
  if (full.length <= MESSAGE_LIMIT) return full;

  const note = "\n[cut off, full text is in the file]";
  const room = MESSAGE_LIMIT - wrap(note).length;
  return wrap(cutAt(content, room) + note);
}
