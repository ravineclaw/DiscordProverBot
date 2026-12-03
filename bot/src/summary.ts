import type { OutgoingMessage } from "./discord.ts";
import type { SaveResult } from "./proof.ts";
import type { Interaction, Message, User } from "./types.ts";

export const DESCRIPTION_LIMIT = 4096;
export const TOKEN_LIFETIME_SECONDS = 15 * 60;
const NOT_SAVED_LIMIT = 300;
const BLURPLE = 0x5865f2;

const escapeMarkdown = (text: string) => text.replace(/[\\`*_~|>\[\]()<#:-]/g, "\\$&");

// Do not leave half of a surrogate pair at a cut.
const cutAt = (text: string, length: number) => text.slice(0, length).replace(/[\ud800-\udbff]$/, "");

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function avatarUrl(user: User): string {
  if (user.avatar && /^(a_)?[0-9a-f]{32}$/.test(user.avatar)) {
    return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`;
  }
  return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;
}

function authorName(message: Message): string {
  const { author } = message;
  const shown = author.global_name ?? author.username;
  const handle = message.webhook_id || shown === author.username ? "" : ` (@${author.username})`;
  const kind = message.webhook_id ? " · webhook" : author.bot ? " · app" : "";
  return `${shown}${handle}${kind}`;
}

function description(message: Message): string {
  const forwarded = message.message_snapshots?.[0]?.message;
  const parts = [];
  if (forwarded) parts.push(`-# ↪ Forwarded\n${forwarded.content || "*No text*"}`);
  if (message.content) parts.push(message.content);
  const text = parts.join("\n\n") || "*No text*";
  if (text.length <= DESCRIPTION_LIMIT) return text;
  const note = "\n\n-# Cut off here. The full text is in the file.";
  return cutAt(text, DESCRIPTION_LIMIT - note.length) + note;
}

function attachmentField({ saved, skipped }: SaveResult) {
  const total = saved.length + skipped.length;
  if (!total) return [];
  let value = `${saved.length} of ${total} saved in the file`;
  if (skipped.length) {
    const list = skipped.map((s) => `${s.filename} (${s.reason})`).join(", ");
    const shown = list.length > NOT_SAVED_LIMIT ? `${cutAt(list, NOT_SAVED_LIMIT)}…` : list;
    value += `\nNot saved: ${escapeMarkdown(shown)}`;
  }
  return [{ name: "Attachments", value }];
}

export function messageLink(interaction: Interaction, message: Message): string {
  const channelId = interaction.channel_id ?? message.channel_id;
  return `https://discord.com/channels/${interaction.guild_id ?? "@me"}/${channelId}/${message.id}`;
}

/**
 * The proof DM, first without the file and then with it. The log copy adds who ran the command and
 * whether their DM went through.
 */
export function buildProofMessage(
  interaction: Interaction,
  message: Message,
  signedAt: number,
  verifierUrl: string,
  attachments: SaveResult = { saved: [], skipped: [] },
  { log, fileAt, fileState = "sent" }: {
    log?: { invoker: User; delivered: boolean };
    fileAt?: number;
    fileState?: "waiting" | "sent" | "failed";
  } = {},
): OutgoingMessage {
  const fields = [
    { name: "Sent", value: `<t:${seconds(message.timestamp)}:f>`, inline: true },
    ...(message.edited_timestamp
      ? [{ name: "Edited", value: `<t:${seconds(message.edited_timestamp)}:f>`, inline: true }]
      : []),
    ...attachmentField(attachments),
    ...(log
      ? [
          { name: "Run by", value: `<@${log.invoker.id}> \`${log.invoker.id}\``, inline: true },
          ...(log.delivered ? [] : [{ name: "DM", value: "Failed", inline: true }]),
        ]
      : []),
    ...(fileState === "waiting" && fileAt ? [{ name: "File", value: `Will be sent <t:${fileAt}:R>`, inline: false }] : []),
    ...(fileState === "failed"
      ? [{ name: "File", value: "Not sent. Discord still accepted the token inside it.", inline: false }]
      : []),
  ];

  const embed = {
    color: BLURPLE,
    author: { name: authorName(message), icon_url: avatarUrl(message.author) },
    description: description(message),
    fields,
    footer: { text: "Proven" },
    timestamp: new Date(signedAt * 1000).toISOString(),
  };

  const button = (label: string, url: string) => ({ type: 2, style: 5, label, url });
  return {
    embeds: [embed],
    components: [{
      type: 1,
      components: [button("Verify", verifierUrl), button("Open message", messageLink(interaction, message))],
    }],
  };
}
