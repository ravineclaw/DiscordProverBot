import type { OutgoingMessage } from "./discord.ts";
import type { Attachment, Interaction, Message, User } from "./types.ts";

export const TOKEN_LIFETIME_SECONDS = 15 * 60;
export const DESCRIPTION_LIMIT = 4096;
/** Discord refuses an embed whose text adds up to more than this. */
export const EMBED_LIMIT = 6000;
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

const shownAttachments = (message: Message) =>
  [...(message.attachments ?? []), ...(message.message_snapshots?.flatMap((s) => s.message.attachments ?? []) ?? [])];

/** The name of the bot's copy of an attachment in the DM: the attachment ID, then the original name. */
export function copyName(a: Attachment): string {
  const name = (a.filename ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(-80) || "file";
  return `${a.id}-${name}`;
}

/** The proven message, drawn like a quoted Discord message. */
function messageEmbed(
  message: Message,
  attachments: Attachment[],
  proof: { name: string; value: string; inline: boolean } | undefined,
  copied: ReadonlySet<string>,
  below: ReadonlySet<string>,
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
  };

  const image = attachments.find(isImage);
  const others = attachments.filter((a) => a !== image);
  // The bot's own copy, attached to the DM, still shows after the original message is deleted.
  if (image) embed.image = { url: copied.has(image.id) ? `attachment://${copyName(image)}` : image.url };

  const fields = [];
  if (message.edited_timestamp) fields.push({ name: "Edited", value: `<t:${seconds(message.edited_timestamp)}:f>`, inline: true });
  if (others.length) {
    // Copies attached to the DM show as files under the embed, bigger ones come in the messages after it.
    const note = (a: Attachment) => (below.has(a.id) ? ", sent below" : (copied.size || below.size) && !copied.has(a.id) ? ", not attached" : "");
    const list = others.map((a) => `📎 ${escapeMarkdown(a.filename)} (${size(a.size)}${note(a)})`).join("\n");
    fields.push({ name: "Attachments", value: clip(list, FIELD_LIMIT), inline: false });
  }
  if (proof) fields.push(proof);
  embed.fields = fields;

  // The message text gets whatever room the rest of the embed leaves.
  const authorName = (embed.author as { name: string }).name;
  const used = authorName.length + fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  const text = description(message, Math.min(DESCRIPTION_LIMIT, EMBED_LIMIT - used));
  if (text) embed.description = text;
  else if (!attachments.length) embed.description = "-# No text";
  return embed;
}

/** The proof's own details, last in the embed so they stay apart from the message. */
function proofField(
  fileState: "waiting" | "sent" | "failed",
  fileAt: number | undefined,
) {
  const lines: string[] = [];
  if (fileState === "waiting" && fileAt) lines.push(`Arrives <t:${fileAt}:R>`);
  if (fileState === "failed") lines.push("File not sent. Discord still accepted the token inside it.");
  if (!lines.length) return undefined;
  return { name: "Proof file", value: clip(lines.join("\n"), FIELD_LIMIT), inline: false };
}

/**
 * The proof DM: the message as an embed with the proof's details at the bottom, and links.
 * The file is attached once its token is dead.
 */
export function buildProofMessage(
  interaction: Interaction,
  message: Message,
  signedAt: number,
  verifierUrl: string,
  {
    fileAt,
    fileState = "sent",
    copied = [],
    below = [],
  }: {
    fileAt?: number;
    fileState?: "waiting" | "sent" | "failed";
    /** IDs of the attachments whose copies are attached to the DM, named by copyName. */
    copied?: string[];
    /** IDs of the attachments whose copies come in the messages after the proof. */
    below?: string[];
  } = {},
): OutgoingMessage {
  const shown = shownAttachments(message);
  const button = (label: string, url: string) => ({ type: 2, style: 5, label, url });
  return {
    embeds: [messageEmbed(message, shown, proofField(fileState, fileAt), new Set(copied), new Set(below))],
    components: [{ type: 1, components: [button("Verify", verifierUrl), button("Open message", messageLink(interaction, message))] }],
  };
}
