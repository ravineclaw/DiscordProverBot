const API = "https://discord.com/api/v10";

// Message flag that stops links from turning into previews.
const SUPPRESS_EMBEDS = 1 << 2;
// Message flag for layouts built only from components, with no content or embeds.
const COMPONENTS_V2 = 1 << 15;

/**
 * A message to send. Plain text gets no link previews; embeds are sent as given.
 * v2 marks a layout made only of components, with no content or embeds.
 */
export interface OutgoingMessage {
  content?: string;
  embeds?: unknown[];
  components?: unknown[];
  v2?: boolean;
}

export interface ProofFile {
  name: string;
  data: string;
}

export interface DiscordApi {
  openDm(userId: string): Promise<string>;
  send(channelId: string, message: OutgoingMessage, file?: ProofFile): Promise<string>;
  edit(channelId: string, messageId: string, message: OutgoingMessage, file?: ProofFile): Promise<void>;
  editReply(applicationId: string, token: string, content: string): Promise<void>;
  deleteReply(applicationId: string, token: string): Promise<void>;
  delete(channelId: string, messageId: string): Promise<void>;
  /** True only when Discord rejects the interaction token, so it can no longer be used. */
  tokenRejected(applicationId: string, token: string): Promise<boolean>;
}

// Invalid Webhook Token and Unknown Webhook. Anything else, including a 404 for a deleted reply, means the token may still work.
const DEAD_TOKEN_CODES = new Set([50027, 10015]);

export async function request(
  path: string,
  init: RequestInit,
  botToken?: string,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("User-Agent", "DiscordBot (https://github.com/ravineclaw/DiscordProverBot, 0.1.0)");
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

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function messageInit(method: string, message: OutgoingMessage, file?: ProofFile): RequestInit {
  const { v2, ...rest } = message;
  const flags = v2 ? COMPONENTS_V2 : message.embeds?.length ? 0 : SUPPRESS_EMBEDS;
  const payload = {
    ...rest,
    flags,
    allowed_mentions: { parse: [] },
    ...(file ? { attachments: [{ id: 0, filename: file.name }] } : {}),
  };
  if (!file) return json(method, payload);
  const form = new FormData();
  form.set("payload_json", JSON.stringify(payload));
  form.set("files[0]", new Blob([file.data], { type: "application/json" }), file.name);
  return { method, body: form };
}

export function discordApi(botToken: string): DiscordApi {
  return {
    async openDm(userId) {
      const response = await request("/users/@me/channels", json("POST", { recipient_id: userId }), botToken);
      return ((await response.json()) as { id: string }).id;
    },

    async send(channelId, message, file) {
      const response = await request(`/channels/${channelId}/messages`, messageInit("POST", message, file), botToken);
      return ((await response.json()) as { id: string }).id;
    },

    async edit(channelId, messageId, message, file) {
      await request(`/channels/${channelId}/messages/${messageId}`, messageInit("PATCH", message, file), botToken);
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

    async tokenRejected(applicationId, token) {
      const response = await fetch(`${API}/webhooks/${applicationId}/${token}/messages/@original`, {
        headers: { "User-Agent": "DiscordBot (https://github.com/ravineclaw/DiscordProverBot, 0.1.0)" },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 401 && response.status !== 404) return false;
      const { code } = (await response.json().catch(() => ({}))) as { code?: number };
      return code !== undefined && DEAD_TOKEN_CODES.has(code);
    },
  };
}

/** Downloads a file, refusing anything larger than maxBytes. */
export async function downloadFile(url: string, maxBytes: number): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { "User-Agent": "DiscordBot (https://github.com/ravineclaw/DiscordProverBot, 0.1.0)" },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok || !response.body) throw new Error(`Download failed: ${response.status}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    // Leaving the loop by throwing cancels the rest of the download.
    if (size > maxBytes) throw new Error(`Download is larger than ${maxBytes} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function fetchApplication(botToken: string): Promise<{ id: string; verify_key: string }> {
  const response = await request("/applications/@me", {}, botToken);
  return (await response.json()) as { id: string; verify_key: string };
}
