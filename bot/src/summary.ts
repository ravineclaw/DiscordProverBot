import type { OutgoingMessage } from "./discord.ts";
import type { SaveResult } from "./proof.ts";
import type { Attachment, Interaction, Message, User } from "./types.ts";

export const TOKEN_LIFETIME_SECONDS = 15 * 60;
export const DESCRIPTION_LIMIT = 4096;
/** Discord refuses an embed whose text adds up to more than this. */
export const EMBED_LIMIT = 6000;
const NOT_SAVED_LIMIT = 300;
const FIELD_LIMIT = 1024;
const BLURPLE = 0x5865f2;

const escapeMarkdown = (text: string) => text.replace(/[\\`*_~|>\[\]()<#:-]/g, "\\$&");

// Do not leave half of a surrogate pair at a cut.
const cutAt = (text: string, length: number) => text.slice(0, length).replace(/[\ud800-\udbff]$/, "");
const clip = (text: string, length: number) => (text.length > length ? `${cutAt(text, length - 1)}…` : text);

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function avatarUrl(user: User): string {
  if (user.avatar && /^(a_)?[0-9a-f]{32}$/.test(user.avatar)) {
    return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`;
  }
  return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;
}

export function messageLink(interaction: Interaction, message: Message): string {
  const channelId = interaction.channel_id ?? message.channel_id;
  return `https://discord.com/channels/${interaction.guild_id ?? "@me"}/${channelId}/${message.id}`;
}

function description(message: Message, limit: number): string | undefined {
  const forwarded = message.message_snapshots?.[0]?.message;
  const parts = [];
  if (forwarded) parts.push(`-# ↪ Forwarded\n${forwarded.content || "-# No text"}`);
  if (message.content) parts.push(message.content);
  const text = parts.join("\n\n");
  if (!text) return undefined;
  if (text.length <= limit) return text;
  const note = "\n-# Cut off here. The full text is in the proof file.";
  return cutAt(text, limit - note.length) + note;
}

const isImage = (a: Attachment) => /^image\/(png|jpe?g|gif|webp)/.test(a.content_type ?? "");

/** The proven message, drawn like a quoted Discord message. */
function messageEmbed(
  message: Message,
  attachments: Attachment[],
  log: { invoker: User; delivered: boolean } | undefined,
  proof: { name: string; value: string; inline: boolean },
) {
  const { author } = message;
  // A display name could imitate someone else's handle, so it can't contain @. The real
  // @username follows it, and the name links to the profile by ID.
  // NFKC turns look-alikes such as ＠ and ﹫ into @, and hidden format characters (bidi overrides,
  // zero-width) are dropped so they can't reorder or hide text.
  const name = (author.global_name ?? author.username)
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Cc}@]/gu, "")
    .trim() || author.username;
  const embed: Record<string, unknown> = {
    color: BLURPLE,
    // Webhooks are not users, so they get no @username or profile link.
    author: message.webhook_id
      ? { name: `${author.username} (webhook)`, icon_url: avatarUrl(author) }
      : {
          name: name === author.username ? `@${author.username}` : `${name} (@${author.username})`,
          icon_url: avatarUrl(author),
          // Opens their profile in Discord, which has Copy User ID.
          url: `https://discord.com/users/${author.id}`,
        },
    footer: { text: "Sent" },
    timestamp: message.timestamp,
  };

  const image = attachments.find(isImage);
  const others = attachments.filter((a) => a !== image);
  if (image) embed.image = { url: image.url };

  const fields = [];
  if (message.edited_timestamp) fields.push({ name: "Edited", value: `<t:${seconds(message.edited_timestamp)}:f>`, inline: true });
  if (others.length) {
    const list = others.map((a) => `📎 ${escapeMarkdown(a.filename)} · ${size(a.size)}`).join("\n");
    fields.push({ name: "Attachments", value: clip(list, FIELD_LIMIT), inline: false });
  }
  if (log) {
    // Log channel only. A mention can't be faked and pings nobody; clicking it shows Copy User ID.
    const dm = log.delivered ? "" : "\n-# Their DM failed";
    fields.push({ name: "Proved by", value: `<@${log.invoker.id}> @${escapeMarkdown(log.invoker.username)}${dm}`, inline: true });
  }
  fields.push(proof);
  embed.fields = fields;

  // The message text gets whatever room the rest of the embed leaves.
  const authorName = (embed.author as { name: string }).name;
  const used = authorName.length + "Sent".length + fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  const text = description(message, Math.min(DESCRIPTION_LIMIT, EMBED_LIMIT - used));
  if (text) embed.description = text;
  else if (!attachments.length) embed.description = "-# No text";
  return embed;
}

/** The proof's own details, last in the embed so they stay apart from the message. */
function proofField(
  signedAt: number,
  { saved, skipped }: SaveResult,
  fileState: "waiting" | "sent" | "failed",
  fileAt: number | undefined,
) {
  const lines = [`Made <t:${signedAt}:f>`];
  if (fileState === "waiting" && fileAt) lines.push(`File arrives <t:${fileAt}:R>`);
  if (fileState === "failed") lines.push("File not sent. Discord still accepted the token inside it.");
  const total = saved.length + skipped.length;
  if (total && saved.length < total) {
    const list = skipped.map((s) => `${s.filename} (${s.reason})`).join(", ");
    lines.push(`${saved.length} of ${total} attachments saved. Not saved: ${clip(escapeMarkdown(list), NOT_SAVED_LIMIT)}`);
  }
  return { name: "Proof", value: clip(lines.join("\n"), FIELD_LIMIT), inline: false };
}

/**
 * The proof DM: the message as an embed with the proof's details at the bottom, and links.
 * The file is attached once its token is dead. The log copy adds who ran the command.
 */
export function buildProofMessage(
  interaction: Interaction,
  message: Message,
  signedAt: number,
  verifierUrl: string,
  attachments: SaveResult = { saved: [], skipped: [] },
  {
    log,
    fileAt,
    fileState = "sent",
  }: {
    log?: { invoker: User; delivered: boolean };
    fileAt?: number;
    fileState?: "waiting" | "sent" | "failed";
  } = {},
): OutgoingMessage {
  const forwarded = message.message_snapshots?.flatMap((s) => s.message.attachments ?? []) ?? [];
  const shown = [...(message.attachments ?? []), ...forwarded];
  const button = (label: string, url: string) => ({ type: 2, style: 5, label, url });
  return {
    embeds: [messageEmbed(message, shown, log, proofField(signedAt, attachments, fileState, fileAt))],
    components: [{ type: 1, components: [button("Verify", verifierUrl), button("Open message", messageLink(interaction, message))] }],
  };
}
