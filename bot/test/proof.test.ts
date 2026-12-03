import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiscordApi } from "../src/discord.ts";
import { attachmentsOf, buildProof, isDiscordFile, proofFileText, saveAttachments, type Download } from "../src/proof.ts";
import { deliverProof } from "../src/prove.ts";
import type { Attachment, Message } from "../src/types.ts";

const cdn = (name: string) => `https://cdn.discordapp.com/attachments/1/2/${name}?ex=1`;
const file = (id: string, size: number, url = cdn(`${id}.bin`)): Attachment =>
  ({ id, filename: `${id}.bin`, size, url });

const newProof = () => buildProof("1800000000", "ab".repeat(64), Buffer.from("{}"), "cd".repeat(32));

// Returns the right number of bytes for each attachment, and records what was fetched.
function fakeDownload(files: Attachment[], fail: string[] = []) {
  const fetched: string[] = [];
  const download: Download = async (url, maxBytes) => {
    const a = files.find((f) => f.url === url)!;
    fetched.push(a.id);
    if (fail.includes(a.id)) throw new Error("network");
    assert.equal(maxBytes, a.size);
    return Buffer.alloc(a.size, a.id.charCodeAt(0));
  };
  return { download, fetched };
}

test("includes attachments of a forwarded message, once each", () => {
  const message = {
    attachments: [file("a", 1)],
    message_snapshots: [{ message: { attachments: [file("b", 2)] } }],
  } as Message;
  assert.deepEqual(attachmentsOf(message).map((a) => a.id), ["a", "b"]);
});

test("only fetches from Discord's file hosts over https", () => {
  assert.ok(isDiscordFile(cdn("x.png")));
  assert.ok(isDiscordFile("https://media.discordapp.net/attachments/1/2/x.png"));
  assert.ok(!isDiscordFile("http://cdn.discordapp.com/x"));
  assert.ok(!isDiscordFile("https://cdn.discordapp.com.evil.test/x"));
  assert.ok(!isDiscordFile("https://127.0.0.1/x"));
  assert.ok(!isDiscordFile("not a url"));
});

test("saves every attachment that fits, with its bytes", async () => {
  const files = [file("a", 30), file("b", 10)];
  const { download } = fakeDownload(files);
  const proof = newProof();
  const result = await saveAttachments(proof, files, download, 10_000);
  assert.deepEqual(result, { saved: ["b.bin", "a.bin"], skipped: [] });
  const a = proof.attachments!.find((s) => s.id === "a")!;
  assert.deepEqual(Buffer.from(a.data_b64, "base64"), Buffer.alloc(30, "a".charCodeAt(0)));
});

test("keeps the file under the limit, smallest first, and skips without downloading", async () => {
  const files = [file("big", 5000), file("s1", 100), file("s2", 100)];
  const { download, fetched } = fakeDownload(files);
  const proof = newProof();
  const limit = Buffer.byteLength(proofFileText(proof)) + 400;
  const result = await saveAttachments(proof, files, download, limit);
  assert.deepEqual(result.saved, ["s1.bin", "s2.bin"]);
  assert.deepEqual(result.skipped, [{ filename: "big.bin", reason: "too big" }]);
  assert.ok(!fetched.includes("big"));
  assert.ok(Buffer.byteLength(proofFileText(proof)) <= limit);
});

test("reports failed downloads and addresses outside Discord", async (t) => {
  t.mock.method(console, "error", () => {});
  const files = [file("a", 5), file("b", 5, "https://example.test/b.bin")];
  const { download, fetched } = fakeDownload(files, ["a"]);
  const proof = newProof();
  const result = await saveAttachments(proof, files, download, 10_000);
  assert.deepEqual(result.skipped.map((s) => s.reason), ["download failed", "download failed"]);
  assert.deepEqual(fetched, ["a"]);
  assert.equal(proof.attachments, undefined);
});

test("the DM file holds the saved attachments and the summary names skipped ones", async (t) => {
  t.mock.method(console, "error", () => {});
  const files = [file("a", 5), file("b", 5)];
  const { download } = fakeDownload(files, ["b"]);
  const sent: { text: string; data?: string }[] = [];
  const api: DiscordApi = {
    openDm: async () => "dm",
    send: async (_c, message, f) => {
      sent.push({ text: `${message.content}${JSON.stringify(message.embeds)}`, data: f?.data });
      return "id";
    },
    edit: async (_c, _id, message, f) => void sent.push({ text: `${message.content}${JSON.stringify(message.embeds)}`, data: f?.data }),
    editReply: async () => {},
    deleteReply: async () => {},
    delete: async () => {},
    tokenRejected: async () => true,
  };
  const message: Message = {
    id: "9", channel_id: "3", author: { id: "7", username: "x" }, timestamp: "2026-12-01T10:00:00Z", attachments: files,
  };
  const request = {
    interaction: { id: "1", application_id: "1", type: 2, token: "t", channel_id: "3" },
    message, invoker: { id: "5", username: "u" }, proof: newProof(),
  };
  await deliverProof(api, download, request, { verifierUrl: "https://example.test/", wait: async () => {} });
  const last = sent.at(-1)!;
  assert.match(last.text, /1 of 2 attachments saved. Not saved: b.bin/);
  // The text is inside JSON here, so each backslash is doubled.
  assert.ok(last.text.includes("Not saved: b.bin \\\\(download failed\\\\)"));
  assert.deepEqual(JSON.parse(last.data!).attachments.map((s: { id: string }) => s.id), ["a"]);
});
