import type { KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { buildProof } from "./proof.ts";
import type { ProveRequest } from "./prove.ts";
import type { Refresher } from "./refresh.ts";
import type { AppEvent, Interaction } from "./types.ts";
import { verifySignature } from "./verify.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_AGE_SECONDS = 5 * 60;

export interface ServerOptions {
  publicKey: KeyObject;
  publicKeyHex: string;
  prove: (request: ProveRequest) => Promise<void>;
  /** Called for each app event Discord sends, such as the app being added or removed. */
  event?: (event: NonNullable<AppEvent["event"]>) => void;
  /** Gives fresh links for the attachments in a proof posted to /api/refresh-links. */
  refresher?: Refresher;
  now?: () => number;
}

export function createInteractionServer(options: ServerOptions): Server {
  const now = options.now ?? Date.now;
  // Interaction IDs already handled, with the time each can be forgotten.
  const seen = new Map<string, number>();

  /**
   * Every proof file is a validly signed request, so anyone holding one could
   * post it back here. Old and repeated requests are refused.
   */
  function isReplay(id: string, signedAt: number): boolean {
    const time = now() / 1000;
    if (Math.abs(time - signedAt) > MAX_AGE_SECONDS) return true;
    for (const [key, expires] of seen) if (expires < time) seen.delete(key);
    if (seen.has(id)) return true;
    seen.set(id, signedAt + MAX_AGE_SECONDS);
    return false;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url === "/api/refresh-links" && options.refresher) return refreshLinks(req, res, options.refresher);
    if (req.url !== "/api/interactions") return end(res, 404);
    if (req.method !== "POST") return end(res, 405);

    const body = await readBody(req);
    if (!body) return end(res, 413);

    const timestamp = header(req, "x-signature-timestamp");
    const signature = header(req, "x-signature-ed25519");
    if (!verifySignature(options.publicKey, timestamp, signature, body)) return end(res, 401);

    const parsed = JSON.parse(body.toString("utf8")) as Interaction | AppEvent;
    // App events (added, removed) come to the same URL. They are type 0 (ping) or carry "event".
    if (parsed.type === 0 || "event" in parsed) {
      if (Math.abs(now() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return end(res, 401);
      end(res, 204);
      if ("event" in parsed && parsed.event) options.event?.(parsed.event);
      return;
    }
    const interaction = parsed as Interaction;
    if (interaction.type === 1) return respond(res, { type: 1 });

    const { data } = interaction;
    const message = data?.type === 3 ? data.resolved?.messages?.[data.target_id] : undefined;
    const invoker = interaction.member?.user ?? interaction.user;
    if (interaction.type !== 2 || !message || !invoker) return end(res, 400);
    if (isReplay(interaction.id, Number(timestamp))) return end(res, 401);

    // Discord needs an answer within 3 seconds. This hidden one is deleted once the DM is sent.
    respond(res, DEFERRED_EPHEMERAL);
    const proof = buildProof(timestamp, signature, body, options.publicKeyHex);
    await options.prove({ interaction, message, invoker, proof });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      if (!res.headersSent) end(res, 500);
    });
  });
}

// The verifier page calls this from another origin. The body is sent as text/plain, so there is no preflight.
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type" };

async function refreshLinks(req: IncomingMessage, res: ServerResponse, refresher: Refresher): Promise<void> {
  if (req.method === "OPTIONS") return void res.writeHead(204, CORS).end();
  if (req.method !== "POST") return void res.writeHead(405, CORS).end();
  const body = await readBody(req);
  if (!body) return void res.writeHead(413, CORS).end();
  let proof: unknown;
  try {
    proof = JSON.parse(body.toString("utf8"));
  } catch {
    return void res.writeHead(400, CORS).end();
  }
  let links: Record<string, string> | null;
  try {
    links = await refresher.refresh(proof);
  } catch (error) {
    if (!(error instanceof Error && error.message === "busy")) console.error(error instanceof Error ? error.message : error);
    return void res.writeHead(503, CORS).end();
  }
  if (!links) return void res.writeHead(401, CORS).end();
  res.writeHead(200, { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ links }));
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    // Keep reading past the limit so the 413 can still be delivered.
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size <= MAX_BODY_BYTES ? Buffer.concat(chunks) : null;
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
}

const DEFERRED_EPHEMERAL = { type: 5, data: { flags: 64 } };

function respond(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function end(res: ServerResponse, status: number): void {
  res.writeHead(status);
  res.end();
}
