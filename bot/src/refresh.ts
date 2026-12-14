import type { KeyObject } from "node:crypto";
import { attachmentsOf } from "./attest.ts";
import { request } from "./discord.ts";
import type { Interaction } from "./types.ts";
import { verifySignature } from "./verify.ts";

/**
 * Discord attachment links stop working about a day after they are handed out, but the same link
 * works again once Discord signs it anew. This gives fresh links for the attachments in a proof,
 * and only for those: the proof must carry Discord's signature for this app. The page checks each
 * link is the same file on Discord's CDN, so it never has to trust the bot for the bytes.
 */
export interface Refresher {
  /** Attachment ID to fresh link, or null when the proof isn't valid for this app. */
  refresh(proof: unknown): Promise<Record<string, string> | null>;
}

const CDN = "cdn.discordapp.com";
// A link is reused until this long before it expires.
const REUSE_MARGIN_SECONDS = 60 * 60;
// Discord calls allowed per minute, for everyone together.
const CALLS_PER_MINUTE = 20;

/** The link without its expiry and signature, on Discord's CDN. Undefined for any other link. */
export function bareLink(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || (u.hostname !== CDN && u.hostname !== "media.discordapp.net")) return undefined;
    if (!u.pathname.startsWith("/attachments/")) return undefined;
    return `https://${CDN}${u.pathname}`;
  } catch {
    return undefined;
  }
}

/** Expiry of a signed link, Unix seconds, from its ex parameter in hex. */
export const expiryOf = (url: string) => parseInt(new URL(url).searchParams.get("ex") ?? "", 16) || 0;

export type RefreshUrls = (bare: string[]) => Promise<{ original: string; refreshed: string }[]>;

export function discordRefresh(botToken: string): RefreshUrls {
  return async (bare) => {
    const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attachment_urls: bare }) };
    const response = await request("/attachments/refresh-urls", init, botToken);
    return ((await response.json()) as { refreshed_urls?: { original: string; refreshed: string }[] }).refreshed_urls ?? [];
  };
}

export function createRefresher(
  key: KeyObject,
  refreshUrls: RefreshUrls,
  { now = Date.now }: { now?: () => number } = {},
): Refresher {
  const cache = new Map<string, string>(); // bare link -> fresh link
  let windowStart = 0;
  let calls = 0;

  return {
    async refresh(proof) {
      const p = proof as { timestamp?: unknown; signature?: unknown; body_b64?: unknown } | null;
      if (typeof p?.timestamp !== "string" || typeof p.signature !== "string" || typeof p.body_b64 !== "string") return null;
      const body = Buffer.from(p.body_b64, "base64");
      if (!verifySignature(key, p.timestamp, p.signature, body)) return null;
      let interaction: Interaction;
      try {
        interaction = JSON.parse(body.toString("utf8")) as Interaction;
      } catch {
        return null;
      }
      const data = interaction.data;
      const message = data?.type === 3 ? data.resolved?.messages?.[data.target_id] : undefined;
      if (!message) return null;

      const time = now() / 1000;
      for (const [bare, link] of cache) if (expiryOf(link) - REUSE_MARGIN_SECONDS < time) cache.delete(bare);
      const wanted = new Map<string, string>(); // attachment ID -> bare link
      for (const a of attachmentsOf(message)) {
        const bare = typeof a.url === "string" ? bareLink(a.url) : undefined;
        if (bare && typeof a.id === "string") wanted.set(a.id, bare);
      }
      const missing = [...new Set([...wanted.values()].filter((bare) => !cache.has(bare)))];
      if (missing.length) {
        if (time - windowStart >= 60) [windowStart, calls] = [time, 0];
        if (calls >= CALLS_PER_MINUTE) throw new Error("busy");
        calls++;
        for (const { original, refreshed } of await refreshUrls(missing)) {
          // Only a link to the same file on the CDN is kept.
          if (missing.includes(original) && bareLink(refreshed) === original && new URL(refreshed).hostname === CDN) cache.set(original, refreshed);
        }
      }
      const links: Record<string, string> = {};
      for (const [id, bare] of wanted) {
        const link = cache.get(bare);
        if (link) links[id] = link;
      }
      return links;
    },
  };
}
