import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attestationKey, hashAttachment, hashAttachments, heldBytes, release, signedSha256, type Statement } from "../src/attest.ts";
import type { Attachment, Message } from "../src/types.ts";

const SEED = "11".repeat(32);
const { privateKey, publicKeyHex } = attestationKey(SEED);
const sha = (data: string) => createHash("sha256").update(data).digest("hex");

const file = (id: string, data: string, host = "cdn.discordapp.com"): Attachment =>
  ({ id, filename: `${id}.txt`, size: Buffer.byteLength(data), url: `https://${host}/attachments/1/${id}/f.txt` });

// Serves each attachment's bytes by the ID in its URL.
const server = (files: Record<string, string>): typeof fetch =>
  (async (url: URL) => {
    const id = url.pathname.split("/")[3]!;
    return id in files ? new Response(files[id]) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;

const decode = (b64: string) => JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as Statement;

test("the public key matches the seed", () => {
  // RFC 8032 test vector 1.
  const vector = attestationKey("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
  assert.equal(vector.publicKeyHex, "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  assert.throws(() => attestationKey("zz"));
});

test("hashes every attachment, forwarded ones too, and signs them with the bot key", async () => {
  const message: Message = {
    id: "9", channel_id: "3", author: { id: "7", username: "a" }, timestamp: "2026-12-01T10:00:00+00:00",
    attachments: [file("21", "hello")],
    message_snapshots: [{ message: { attachments: [file("22", "forwarded bytes")] } }],
  };
  const body = Buffer.from('{"type":2}');
  const result = await hashAttachments(message, "1800000000", body, privateKey, {
    fetcher: server({ "21": "hello", "22": "forwarded bytes" }),
    now: () => 1_800_000_005_000,
  });
  assert.ok(result);
  const bytes = Buffer.from(result.statement_b64, "base64");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKeyHex, "hex").toString("base64url") }, format: "jwk" });
  assert.ok(verify(null, bytes, key, Buffer.from(result.signature, "hex")));
  assert.deepEqual(decode(result.statement_b64), {
    type: "attachment-hashes",
    v: 1,
    signed_sha256: createHash("sha256").update("1800000000").update(body).digest("hex"),
    hashed_at: 1_800_000_005,
    files: [
      { id: "21", size: 5, sha256: sha("hello") },
      { id: "22", size: 15, sha256: sha("forwarded bytes") },
    ],
  });
  assert.equal(signedSha256("1800000000", body), decode(result.statement_b64).signed_sha256);
});

test("leaves out files that are the wrong size, missing or not on Discord's CDN", async () => {
  const fetcher = server({ "1": "right", "2": "longer than signed", "4": "elsewhere" });
  const short = { ...file("2", "x") };
  assert.deepEqual(await hashAttachment(file("1", "right"), fetcher), { sha256: sha("right"), bytes: 5 });
  assert.equal(await hashAttachment(short, fetcher), undefined);
  assert.equal(await hashAttachment(file("3", "gone"), fetcher), undefined);
  assert.equal(await hashAttachment(file("4", "elsewhere", "example.com"), fetcher), undefined);
  assert.equal(await hashAttachment({ ...file("1", "right"), url: "http://cdn.discordapp.com/attachments/1/1/f" }, fetcher), undefined);
});

test("a converted image is hashed as the link serves it, with its real size", async () => {
  // Seen 2026-12-12: Discord signed a PNG as image/webp with the WebP size, but the link served the PNG.
  const png = { ...file("5", "x"), content_type: "image/webp", original_content_type: "image/png" };
  const fetcher = server({ "5": "the original png bytes" });
  assert.deepEqual(await hashAttachment(png, fetcher), { sha256: sha("the original png bytes"), bytes: 22 });
  const message: Message = { id: "9", channel_id: "3", author: { id: "7", username: "a" }, timestamp: "2026-12-01T10:00:00+00:00", attachments: [png] };
  const result = await hashAttachments(message, "1", Buffer.from("{}"), privateKey, { fetcher });
  assert.deepEqual(decode(result!.statement_b64).files, [{ id: "5", size: 1, bytes: 22, sha256: sha("the original png bytes") }]);
  // Room is taken by the bytes received, not by a converted file's largest possible size, and all of it is given back.
  const before = heldBytes();
  const many = Array.from({ length: 10 }, (_, i) => ({ ...png, id: `10${i}`, url: `https://cdn.discordapp.com/attachments/1/10${i}/f` }));
  const served = Object.fromEntries(many.map((a) => [a.id, "png"]));
  const all = await hashAttachments({ ...message, attachments: many }, "1", Buffer.from("{}"), privateKey, { fetcher: server(served) });
  assert.equal(decode(all!.statement_b64).files.length, 10);
  assert.equal(heldBytes(), before);
  // Not converted: the signed size must match.
  assert.equal(await hashAttachment({ ...png, original_content_type: "image/webp" }, fetcher), undefined);
});

test("keeps a copy on disk of exactly the hashed bytes, and none of a file that failed", async () => {
  const message: Message = {
    id: "9", channel_id: "3", author: { id: "7", username: "a" }, timestamp: "2026-12-01T10:00:00+00:00",
    attachments: [file("31", "small"), file("32", "signed size"), file("33", "gone")],
  };
  const dir = mkdtempSync(join(tmpdir(), "keep-"));
  const copies: string[] = [];
  const before = heldBytes();
  const result = await hashAttachments(message, "1", Buffer.from("{}"), privateKey, {
    fetcher: server({ "31": "small", "32": "a different size" }),
    keep: { dir, copy: (a, f) => void copies.push(`${a.id} ${readFileSync(f.path, "utf8")} ${f.bytes}`) },
  });
  assert.deepEqual(copies, ["31 small 5"]);
  assert.deepEqual(readdirSync(dir), ["31"]);
  assert.equal(decode(result!.statement_b64).files.length, 1);
  // The copy keeps its room until released; everything else was given back.
  assert.equal(heldBytes() - before, 5);
  release(5);
});

test("nothing to sign when no attachment could be hashed", async () => {
  const message: Message = {
    id: "9", channel_id: "3", author: { id: "7", username: "a" }, timestamp: "2026-12-01T10:00:00+00:00",
    attachments: [file("3", "gone")],
  };
  assert.equal(await hashAttachments(message, "1", Buffer.from("{}"), privateKey, { fetcher: server({}) }), undefined);
  assert.equal(await hashAttachments({ ...message, attachments: [] }, "1", Buffer.from("{}"), privateKey), undefined);
});
