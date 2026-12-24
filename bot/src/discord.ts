const API = "https://discord.com/api/v10";

// Message flag that stops links from turning into previews.
const SUPPRESS_EMBEDS = 1 << 2;
// Message flag for layouts built only from components, with no content or embeds.
const COMPONENTS_V2 = 1 << 15;
// Message flag for replies only the person who ran the command can see.
const EPHEMERAL = 1 << 6;

/**
 * A message to send. Plain text gets no link previews; embeds are sent as given.
 * v2 marks a layout made only of components, with no content or embeds.
 */
export interface OutgoingMessage {
  content?: string;
  embeds?: unknown[];
  components?: unknown[];
  v2?: boolean;
  /** Sent without a notification. */
  silent?: boolean;
  /** Sent as a reply to this message in the same channel, so it shows which message it belongs to. */
  replyTo?: string;
}

// Message flag that sends without a push or desktop notification.
const SUPPRESS_NOTIFICATIONS = 1 << 12;

export interface ProofFile {
  name: string;
  data: string | Uint8Array | Blob;
}

export interface DiscordApi {
  openDm(userId: string): Promise<string>;
  /** images are sent before the proof file, for the embed to show by attachment:// name. */
  send(channelId: string, message: OutgoingMessage, file?: ProofFile, images?: ProofFile[]): Promise<string>;
  edit(channelId: string, messageId: string, message: OutgoingMessage, file?: ProofFile, images?: ProofFile[]): Promise<void>;
  editReply(applicationId: string, token: string, content: string): Promise<void>;
  deleteReply(applicationId: string, token: string): Promise<void>;
  delete(channelId: string, messageId: string): Promise<void>;
  /** True only when Discord rejects the interaction token, so it can no longer be used. */
  tokenRejected(applicationId: string, token: string): Promise<boolean>;
  /** Posts a hidden follow-up and returns its ID, or "limit" once Discord refuses any more. */
  followUp(applicationId: string, token: string, content: string): Promise<string | "limit">;
  editFollowUp(applicationId: string, token: string, messageId: string, content: string): Promise<void>;
  deleteFollowUp(applicationId: string, token: string, messageId: string): Promise<void>;
}

// "This interaction has hit the maximum number of follow up messages".
const FOLLOW_UP_LIMIT_CODE = 40094;

// Invalid Webhook Token and Unknown Webhook. Anything else, including a 404 for a deleted reply, means the token may still work.
const DEAD_TOKEN_CODES = new Set([50027, 10015]);

export async function request(
  path: string,
  init: RequestInit,
  botToken?: string,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("User-Agent", "DiscordBot (https://prover.ravineclaw.dev, 0.1.0)");
  if (botToken) headers.set("Authorization", `Bot ${botToken}`);

  for (let attempt = 0; ; attempt++) {
    const response = await fetch(API + path, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 429 && attempt < 3) {
      const { retry_after } = (await response.json()) as { retry_after?: number };
      await new Promise((resolve) => setTimeout(resolve, (retry_after ?? 1) * 1000));
      continue;
    }
    if (!response.ok) {
      // The path can hold an interaction token, so it stays out of the error.
      throw new Error(`Discord ${init.method ?? "GET"} failed: ${response.status} ${await response.text()}`);
    }
    return response;
  }
}

// A call that fails for a passing reason (Discord down, network, timeout) is tried again before
// giving up. A refusal (4xx other than 429, which request() already waits out) is final.
const RETRIES = 4;
export async function retried<T>(
  call: () => Promise<T>,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const status = Number(/ failed: (\d{3}) /.exec(error instanceof Error ? error.message : "")?.[1]);
      if ((status >= 400 && status < 500) || attempt >= RETRIES) throw error;
      console.error(error instanceof Error ? error.message : error);
      await pause(2000 * 2 ** attempt);
    }
  }
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function messageInit(method: string, message: OutgoingMessage, file?: ProofFile, images: ProofFile[] = []): RequestInit {
  const { v2, silent, replyTo, ...rest } = message;
  const flags = (v2 ? COMPONENTS_V2 : message.embeds?.length ? 0 : SUPPRESS_EMBEDS) | (silent ? SUPPRESS_NOTIFICATIONS : 0);
  const files = [...images.map((f) => ({ f, type: "application/octet-stream" })), ...(file ? [{ f: file, type: "application/json" }] : [])];
  const payload = {
    ...rest,
    flags,
    // If the message it replies to is gone, it is sent as a plain message instead of failing.
    ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
    allowed_mentions: { parse: [] },
    ...(files.length ? { attachments: files.map(({ f }, id) => ({ id, filename: f.name })) } : {}),
  };
  if (!files.length) return json(method, payload);
  const form = new FormData();
  form.set("payload_json", JSON.stringify(payload));
  files.forEach(({ f, type }, i) => form.set(`files[${i}]`, f.data instanceof Blob ? f.data : new Blob([f.data as BlobPart], { type }), f.name));
  return { method, body: form };
}

export function discordApi(botToken: string): DiscordApi {
  return {
    async openDm(userId) {
      const response = await request("/users/@me/channels", json("POST", { recipient_id: userId }), botToken);
      return ((await response.json()) as { id: string }).id;
    },

    async send(channelId, message, file, images) {
      const response = await request(`/channels/${channelId}/messages`, messageInit("POST", message, file, images), botToken);
      return ((await response.json()) as { id: string }).id;
    },

    async edit(channelId, messageId, message, file, images) {
      await request(`/channels/${channelId}/messages/${messageId}`, messageInit("PATCH", message, file, images), botToken);
    },

    async editReply(applicationId, token, content) {
      await request(`/webhooks/${applicationId}/${token}/messages/@original`, json("PATCH", { content }));
    },

    async delete(channelId, messageId) {
      await request(`/channels/${channelId}/messages/${messageId}`, { method: "DELETE" }, botToken);
    },

    async deleteReply(applicationId, token) {
      await request(`/webhooks/${applicationId}/${token}/messages/@original`, { method: "DELETE" });
    },

    async followUp(applicationId, token, content) {
      const path = `/webhooks/${applicationId}/${token}?wait=true`;
      // Discord answers the refused one with a 400, which request() would throw, so this checks the code itself.
      for (let attempt = 0; attempt < 5; attempt++) {
        const response = await fetch(API + path, {
          ...json("POST", { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } }),
          signal: AbortSignal.timeout(15_000),
        });
        const body = (await response.json().catch(() => ({}))) as { id?: string; code?: number; retry_after?: number };
        if (response.status === 429) {
          await new Promise((resolve) => setTimeout(resolve, (body.retry_after ?? 1) * 1000));
          continue;
        }
        if (response.ok && body.id) return body.id;
        if (body.code === FOLLOW_UP_LIMIT_CODE) return "limit";
        throw new Error(`Follow-up failed: ${response.status} ${body.code ?? ""}`);
      }
      throw new Error("Follow-up rate limited");
    },

    async editFollowUp(applicationId, token, messageId, content) {
      await request(`/webhooks/${applicationId}/${token}/messages/${messageId}`, json("PATCH", { content }));
    },

    async deleteFollowUp(applicationId, token, messageId) {
      await request(`/webhooks/${applicationId}/${token}/messages/${messageId}`, { method: "DELETE" });
    },

    async tokenRejected(applicationId, token) {
      const response = await fetch(`${API}/webhooks/${applicationId}/${token}/messages/@original`, {
        headers: { "User-Agent": "DiscordBot (https://prover.ravineclaw.dev, 0.1.0)" },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 401 && response.status !== 404) return false;
      const { code } = (await response.json().catch(() => ({}))) as { code?: number };
      return code !== undefined && DEAD_TOKEN_CODES.has(code);
    },
  };
}

export async function fetchApplication(botToken: string): Promise<{ id: string; verify_key: string }> {
  const response = await request("/applications/@me", {}, botToken);
  return (await response.json()) as { id: string; verify_key: string };
}
