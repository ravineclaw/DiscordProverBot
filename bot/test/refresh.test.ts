import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { bareLink, createRefresher, type RefreshUrls } from "../src/refresh.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const NOW = 1_800_000_000;
const ex = (seconds: number) => seconds.toString(16);
const link = (id: string, query = `?ex=${ex(NOW - 10)}&is=1&hm=2&`) => `https://cdn.discordapp.com/attachments/5/${id}/image.png${query}`;

function proofOf(ids: string[], key = privateKey) {
  const message = { id: "9", channel_id: "5", attachments: ids.map((id) => ({ id, url: link(id), size: 1, filename: "image.png" })) };
  const body = JSON.stringify({ type: 2, data: { type: 3, target_id: "9", resolved: { messages: { "9": message } } } });
  const timestamp = "1797042313";
  return { v: 1, timestamp, signature: sign(null, Buffer.from(timestamp + body), key).toString("hex"), body_b64: Buffer.from(body).toString("base64") };
}

function discord(calls: string[][], answer = (bare: string) => `${bare}?ex=${ex(NOW + 86_400)}&is=3&hm=4&`): RefreshUrls {
  return async (bare) => {
    calls.push(bare);
    return bare.map((original) => ({ original, refreshed: answer(original) }));
  };
}

test("bare links keep only Discord attachment paths", () => {
  assert.equal(bareLink(link("1")), "https://cdn.discordapp.com/attachments/5/1/image.png");
  assert.equal(bareLink("https://media.discordapp.net/attachments/5/1/image.png?width=10"), "https://cdn.discordapp.com/attachments/5/1/image.png");
  assert.equal(bareLink("https://example.com/attachments/5/1/image.png"), undefined);
  assert.equal(bareLink("https://cdn.discordapp.com/avatars/1/2.png"), undefined);
});

test("refreshes the attachments of a signed proof, once while the links last", async () => {
  const calls: string[][] = [];
  const refresher = createRefresher(publicKey, discord(calls), { now: () => NOW * 1000 });
  const links = await refresher.refresh(proofOf(["1", "2"]));
  assert.deepEqual(Object.keys(links!), ["1", "2"]);
  assert.match(links!["1"]!, /^https:\/\/cdn\.discordapp\.com\/attachments\/5\/1\/image\.png\?ex=/);
  await refresher.refresh(proofOf(["1", "2"]));
  assert.equal(calls.length, 1);
});

test("refuses a proof not signed for this app, and drops a link to another file", async () => {
  const calls: string[][] = [];
  const other = generateKeyPairSync("ed25519").privateKey;
  assert.equal(await createRefresher(publicKey, discord(calls)).refresh(proofOf(["1"], other)), null);
  assert.equal(await createRefresher(publicKey, discord(calls)).refresh({ timestamp: "1" }), null);
  assert.equal(calls.length, 0);
  const swapped = createRefresher(publicKey, discord(calls, () => link("666", "?ex=1&is=1&hm=1&")));
  assert.deepEqual(await swapped.refresh(proofOf(["1"])), {});
});
