import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { attachmentsOf } from "./attest.ts";
import type { AppEvent, Attachment, Interaction, Message, User } from "./types.ts";

// Usage stats. Who ran the command, when, where and what kind of message it was.
// No message text, file names, links, attachment contents or IDs of other people are kept.

/** How the proof reached the user. */
export type Delivery = "instant" | "delayed" | "no_dm" | "busy" | "recovered";

export interface Usage {
  interaction_id: string;
  /** Unix seconds, the time Discord signed the request. */
  at: number;
  user_id: string;
  username: string;
  /** 0 server, 1 DM with the bot, 2 other DM or group DM. Null when Discord didn't say. */
  context: number | null;
  attachments: number;
  images: number;
  videos: number;
  attachment_bytes: number;
  forwarded: number;
  edited: number;
  webhook: number;
  /** 1 when the user proved their own message. */
  own_message: number;
  /** Length of the message text, not the text. */
  content_length: number;
  delivery: Delivery;
}

const kind = (a: Attachment, prefix: "image/" | "video/", ext: RegExp) =>
  a.content_type ? a.content_type.startsWith(prefix) : ext.test(a.filename);
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;
const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi)$/i;

export function usageOf(interaction: Interaction, message: Message, invoker: User, at: number, delivery: Delivery): Usage {
  const files = attachmentsOf(message);
  const text = (message.content ?? "") + (message.message_snapshots ?? []).map((s) => s.message.content ?? "").join("");
  return {
    interaction_id: interaction.id,
    at,
    user_id: invoker.id,
    username: invoker.username,
    context: interaction.context ?? null,
    attachments: files.length,
    images: files.filter((a) => kind(a, "image/", IMAGE_EXT)).length,
    videos: files.filter((a) => kind(a, "video/", VIDEO_EXT)).length,
    attachment_bytes: files.reduce((sum, a) => sum + (a.size || 0), 0),
    forwarded: message.message_snapshots?.length ? 1 : 0,
    edited: message.edited_timestamp ? 1 : 0,
    webhook: message.webhook_id ? 1 : 0,
    own_message: message.author.id === invoker.id ? 1 : 0,
    content_length: [...text].length,
    delivery,
  };
}

const COLUMNS = [
  "interaction_id", "at", "user_id", "username", "context", "attachments", "images", "videos",
  "attachment_bytes", "forwarded", "edited", "webhook", "own_message", "content_length", "delivery",
] as const;

/** STATS_DB, or stats/stats.db next to the repo's bot folder. */
export const statsPath = () =>
  process.env.STATS_DB || fileURLToPath(new URL("../../stats/stats.db", import.meta.url));

export interface StatsDb {
  /** Adds a use. A use already stored, by interaction ID, is left as it is. Returns true if added. */
  record(usage: Usage): boolean;
  /** Stores the app being added to or removed from a user's account. Other events are ignored. */
  recordEvent(event: NonNullable<AppEvent["event"]>): void;
  db: DatabaseSync;
}

export function openStats(path: string): StatsDb {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS uses (
      interaction_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      context INTEGER,
      attachments INTEGER NOT NULL,
      images INTEGER NOT NULL,
      videos INTEGER NOT NULL,
      attachment_bytes INTEGER NOT NULL,
      forwarded INTEGER NOT NULL,
      edited INTEGER NOT NULL,
      webhook INTEGER NOT NULL,
      own_message INTEGER NOT NULL,
      content_length INTEGER NOT NULL,
      delivery TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS uses_user ON uses (user_id);
    CREATE INDEX IF NOT EXISTS uses_at ON uses (at);
    CREATE TABLE IF NOT EXISTS installs (
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      event TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (user_id, event, at)
    );
  `);
  const addInstall = db.prepare("INSERT OR IGNORE INTO installs (user_id, username, event, at) VALUES (?, ?, ?, ?)");
  const insert = db.prepare(
    `INSERT OR IGNORE INTO uses (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
  );
  return {
    db,
    record(usage) {
      return insert.run(...COLUMNS.map((c) => usage[c])).changes > 0;
    },
    recordEvent(event) {
      // Only installs to a user's account. Server installs are off for this app.
      const user = event.data?.user;
      const kind = event.type === "APPLICATION_AUTHORIZED" ? "added" : event.type === "APPLICATION_DEAUTHORIZED" ? "removed" : undefined;
      if (!user || !kind || (kind === "added" && event.data?.integration_type !== 1)) return;
      const at = Math.floor(Date.parse(event.timestamp) / 1000) || Math.floor(Date.now() / 1000);
      addInstall.run(user.id, user.username, kind, at);
    },
  };
}
