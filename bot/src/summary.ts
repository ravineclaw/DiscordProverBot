import type { OutgoingMessage } from "./discord.ts";
import type { SaveResult } from "./proof.ts";
import type { Attachment, Interaction, Message, User } from "./types.ts";

export const TOKEN_LIFETIME_SECONDS = 15 * 60;
/** Room for the message text. Discord allows 4000 characters across all text in a message. */
export const CONTENT_LIMIT = 3000;
const NOT_SAVED_LIMIT = 300;
const BLURPLE = 0x5865f2;
const MAX_GALLERY = 10;

// Component types, from Discord's documentation.
const ROW = 1, BUTTON = 2, SECTION = 9, TEXT = 10, THUMBNAIL = 11, GALLERY = 12, FILE = 13, SEPARATOR = 14, CONTAINER = 17;
const LINK_STYLE = 5;

const escapeMarkdown = (text: string) => text.replace(/[\\`*_~|>\[\]()<#:-]/g, "\\$&");

// Do not leave half of a surrogate pair at a cut.
const cutAt = (text: string, length: number) => text.slice(0, length).replace(/[\ud800-\udbff]$/, "");

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const text = (content: string) => ({ type: TEXT, content });

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function avatarUrl(user: User): string {
  if (user.avatar && /^(a_)?[0-9a-f]{32}$/.test(user.avatar)) {
    return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`;
  }
  return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;
}

export function messageLink(interaction: Interaction, message: Message): string {
  const channelId = interaction.channel_id ?? message.channel_id;
  return `https://discord.com/channels/${interaction.guild_id ?? "@me"}/${channelId}/${message.id}`;
}

function body(message: Message): string {
  const forwarded = message.message_snapshots?.[0]?.message;
  const parts = [];
  if (forwarded) parts.push(`-# ↪ Forwarded\n${forwarded.content || "-# No text"}`);
  if (message.content) parts.push(message.content);
  const all = parts.join("\n\n");
  if (all.length <= CONTENT_LIMIT) return all;
  const note = "\n-# Cut off here. The full text is in the proof file.";
  return cutAt(all, CONTENT_LIMIT - note.length) + note;
}

const isImage = (a: Attachment) => /^image\/(png|jpe?g|gif|webp)/.test(a.content_type ?? "");

/** The proven message on its own card, drawn close to how Discord shows it. */
function messageCard(message: Message, attachments: Attachment[]) {
  const { author } = message;
  const times = [`<t:${seconds(message.timestamp)}:f>`];
  if (message.edited_timestamp) times.push(`edited <t:${seconds(message.edited_timestamp)}:R>`);
  // A mention shows the name and opens the profile, where the ID can be copied. It pings
  // nobody because allowed_mentions is empty. Webhooks are not users, so they get a plain name.
  const header = message.webhook_id
    ? `**${escapeMarkdown(author.username)}** · Webhook\n-# ${times.join(" · ")}`
    : `<@${author.id}>\n-# @${escapeMarkdown(author.username)} · ${times.join(" · ")}`;

  const parts: unknown[] = [
    {
      type: SECTION,
      components: [text(header)],
      accessory: { type: THUMBNAIL, media: { url: avatarUrl(author) } },
    },
    { type: SEPARATOR, divider: true, spacing: 1 },
  ];
  const content = body(message);
  if (content) parts.push(text(content));

  const images = attachments.filter(isImage).slice(0, MAX_GALLERY);
  if (images.length) {
    parts.push({ type: GALLERY, items: images.map((a) => ({ media: { url: a.url }, description: cutAt(a.filename, 256) })) });
  }
  const others = attachments.filter((a) => !images.includes(a));
  if (others.length) parts.push(text(others.map((a) => `📎 ${escapeMarkdown(a.filename)} · ${size(a.size)}`).join("\n")));
  if (!content && !attachments.length) parts.push(text("-# No text"));

  return { type: CONTAINER, accent_color: BLURPLE, components: parts };
}

function details(signedAt: number, { saved, skipped }: SaveResult, log?: { invoker: User; delivered: boolean }): string {
  const lines = [`Proven <t:${signedAt}:f>`];
  const total = saved.length + skipped.length;
  if (total) {
    let line = `${saved.length} of ${total} attachments saved in the proof`;
    if (skipped.length) {
      const list = skipped.map((s) => `${s.filename} (${s.reason})`).join(", ");
      line += `. Not saved: ${escapeMarkdown(list.length > NOT_SAVED_LIMIT ? `${cutAt(list, NOT_SAVED_LIMIT)}…` : list)}`;
    }
    lines.push(line);
  }
  if (log) {
    // Admins only see this channel. A mention cannot be faked, unlike a display name, and pings nobody.
    lines.push(`Run by <@${log.invoker.id}>${log.delivered ? "" : ". Their DM failed"}`);
  }
  return lines.map((line) => `-# ${line}`).join("\n");
}

/**
 * The proof DM: the message on its card, then the proof details, the file
 * once it can be shared, and links. The log copy adds who ran the command.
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
    fileName = `message-${message.id}.proof.json`,
  }: {
    log?: { invoker: User; delivered: boolean };
    fileAt?: number;
    fileState?: "waiting" | "sent" | "failed";
    fileName?: string;
  } = {},
): OutgoingMessage {
  const forwarded = message.message_snapshots?.flatMap((s) => s.message.attachments ?? []) ?? [];
  const shown = [...(message.attachments ?? []), ...forwarded];

  const file =
    fileState === "sent"
      ? { type: FILE, file: { url: `attachment://${fileName}` } }
      : text(fileState === "waiting" && fileAt
          ? `-# The proof file will be added here <t:${fileAt}:R>`
          : "-# The proof file was not sent. Discord still accepted the token inside it.");

  const button = (label: string, url: string) => ({ type: BUTTON, style: LINK_STYLE, label, url });
  return {
    v2: true,
    components: [
      messageCard(message, shown),
      text(details(signedAt, attachments, log)),
      file,
      { type: ROW, components: [button("Verify", verifierUrl), button("Open message", messageLink(interaction, message))] },
    ],
  };
}
