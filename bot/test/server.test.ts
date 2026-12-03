import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { ProveRequest } from "../src/prove.ts";
import { createInteractionServer } from "../src/server.ts";
import { publicKeyFromHex, verifySignature } from "../src/verify.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keyHex = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
const NOW = 1_800_000_000;
const proved: ProveRequest[] = [];

const server = createInteractionServer({
  publicKey: publicKeyFromHex(keyHex),
  publicKeyHex: keyHex,
  now: () => NOW * 1000,
  prove: async (request) => void proved.push(request),
});
let url = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/interactions`;
});
after(() => void server.close());

const signature = (timestamp: string, body: string) =>
  sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");

function post(body: string, timestamp = String(NOW), sig = signature(timestamp, body)) {
  return fetch(url, {
    method: "POST",
    headers: { "X-Signature-Timestamp": timestamp, "X-Signature-Ed25519": sig },
    body,
  });
}

// Odd spacing and an escape, to show the bytes are kept and not re-serialised.
const command = (id: string) =>
  `{ "id":"${id}", "application_id":"1", "type":2, "token":"t", "user":{"id":"5","username":"u"},` +
  ` "data":{"type":3,"target_id":"9","resolved":{"messages":{"9":{"id":"9","content":"caf\\u00e9"}}}}}`;

test("answers PING", async () => {
  const response = await post('{"type":1}');
  assert.deepEqual(await response.json(), { type: 1 });
});

test("rejects bad signatures and timestamps that are not digits", async () => {
  assert.equal((await post('{"type":1}', String(NOW), "0".repeat(128))).status, 401);
  assert.equal((await post('{"type":1}', "12a")).status, 401);
  assert.equal((await post('{"type":1}', "")).status, 401);
});

test("answers the File link button with the proof file's link", async () => {
  const link = "https://cdn.discordapp.com/attachments/1/2/message-9.proof.json?ex=6b13e080&is=6b128f00&hm=ab";
  const body = JSON.stringify({
    id: "200", application_id: "1", type: 3, token: "t", user: { id: "5", username: "u" },
    data: { custom_id: "file-link", component_type: 2 },
    message: { id: "3", attachments: [{ id: "4", filename: "message-9.proof.json", size: 1, url: link }] },
  });
  const reply = (await (await post(body)).json()) as { type: number; data: { content: string; flags: number } };
  assert.equal(reply.type, 4);
  assert.equal(reply.data.flags, 64 | 4);
  assert.equal(reply.data.content, `${link}\nExpires <t:${0x6b13e080}:R>`);
});

test("defers a hidden reply and produces a proof over the exact bytes", async () => {
  const body = command("100");
  const response = await post(body);
  const reply = (await response.json()) as { type: number; data: { flags: number } };
  assert.equal(reply.type, 5);
  assert.equal(reply.data.flags, 64);

  const { proof, invoker } = proved.at(-1)!;
  assert.equal(invoker.id, "5");
  const raw = Buffer.from(proof.body_b64, "base64");
  assert.equal(raw.toString("utf8"), body);
  assert.ok(verifySignature(publicKey, proof.timestamp, proof.signature, raw));
});

test("refuses repeated and old requests", async () => {
  const count = proved.length;
  assert.equal((await post(command("200"))).status, 200);
  assert.equal((await post(command("200"))).status, 401);
  assert.equal((await post(command("201"), String(NOW - 301))).status, 401);
  assert.equal(proved.length, count + 1);
});

test("rejects oversized bodies and unknown paths", async () => {
  assert.equal((await post("x".repeat(1024 * 1024 + 1))).status, 413);
  assert.equal((await fetch(url.replace("/api/interactions", "/other"))).status, 404);
});
