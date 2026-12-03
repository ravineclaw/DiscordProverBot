const API = "https://discord.com/api/v10";

// Message flag that stops links from turning into previews.
const SUPPRESS_EMBEDS = 1 << 2;

export interface DiscordApi {
  openDm(userId: string): Promise<string>;
  send(channelId: string, content: string, file?: { name: string; data: string }): Promise<string>;
  delete(channelId: string, messageId: string): Promise<void>;
  editReply(applicationId: string, token: string, content: string): Promise<void>;
}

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

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export function discordApi(botToken: string): DiscordApi {
  return {
    async openDm(userId) {
      const response = await request("/users/@me/channels", json("POST", { recipient_id: userId }), botToken);
      return ((await response.json()) as { id: string }).id;
    },

    async send(channelId, content, file) {
      const payload = { content, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [] } };
      let init = json("POST", payload);
      if (file) {
        const form = new FormData();
        form.set("payload_json", JSON.stringify(payload));
        form.set("files[0]", new Blob([file.data], { type: "application/json" }), file.name);
        init = { method: "POST", body: form };
      }
      const response = await request(`/channels/${channelId}/messages`, init, botToken);
      return ((await response.json()) as { id: string }).id;
    },

    async delete(channelId, messageId) {
      await request(`/channels/${channelId}/messages/${messageId}`, { method: "DELETE" }, botToken);
    },

    async editReply(applicationId, token, content) {
      await request(`/webhooks/${applicationId}/${token}/messages/@original`, json("PATCH", { content }));
    },
  };
}

/** Downloads a file, refusing anything larger than maxBytes. */
export async function downloadFile(url: string, maxBytes: number): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { "User-Agent": "DiscordBot (https://prover.ravineclaw.dev, 0.1.0)" },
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
