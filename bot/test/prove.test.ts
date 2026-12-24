import assert from "node:assert/strict";
import { test } from "node:test";
import { retried, type DiscordApi } from "../src/discord.ts";
import type { KeptFile } from "../src/attest.ts";
import { deliverProof, PendingLimits, PART_BYTES, partsOf, resumePending, type PendingProof, type ProveRequest } from "../src/prove.ts";
import { fileStore } from "../src/pending.ts";
import { mkdtempSync, readdirSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutgoingMessage } from "../src/discord.ts";
import { buildProofMessage, DESCRIPTION_LIMIT } from "../src/summary.ts";
import type { Attachment, Interaction, Message } from "../src/types.ts";

const interaction: Interaction = {
  id: "100",
  application_id: "1",
  type: 2,
  token: "token",
  guild_id: "2",
  channel_id: "3",
};
const message: Message = {
  id: "9",
  channel_id: "3",
  author: { id: "7", username: "some_one" },
  content: "hello",
  timestamp: "2026-12-01T10:00:00+00:00",
};
const request: ProveRequest = {
  interaction,
  message,
  invoker: { id: "5", username: "u" },
  proof: { v: 1, timestamp: "1800000000", signature: "s", body_b64: "b" },
};

interface Embed {
  author: { name: string; icon_url: string; url?: string };
  description?: string;
  image?: { url: string };
  fields?: { name: string; value: string }[];
  footer: { text: string };
  timestamp: string;
}
const embedOf = (m: OutgoingMessage) => (m.embeds as Embed[])[0]!;
const allText = (m: OutgoingMessage) => `${m.content ?? ""}\n${JSON.stringify(m.embeds)}`;
const field = (m: OutgoingMessage, name: string) => embedOf(m).fields?.find((f) => f.name === name)?.value;
const buttons = (m: OutgoingMessage) =>
  (m.components as { components: { label: string; url: string }[] }[])[0]!.components.map((b) => `${b.label} ${b.url}`);

// Records every call in order. Waiting is recorded instead of done.
// tokenAnswers lists what each token check returns; once it runs out, the token is rejected.
// followUpLimit is how many follow-ups Discord accepts before refusing; by default it never
// refuses, so the token can't be used up and the proof waits. Follow-ups are kept apart in
// followUps so the other call lists stay short. Like Discord, the first follow-up is the hidden
// reply itself, so deleting it deletes the reply.
function recordingApi(failDm = false, tokenAnswers: boolean[] = [], followUpLimit = Infinity) {
  const calls: { call: string; channel?: string; message?: OutgoingMessage; file?: string; data?: string; images?: string[] }[] = [];
  const followUps: string[] = [];
  const shown: string[] = [];
  let next = 0;
  const replyGone = () => followUps.includes("delete f0");
  const api: DiscordApi = {
    openDm: async () => {
      calls.push({ call: "openDm" });
      if (failDm) throw new Error("Discord POST failed: 403 no DMs");
      return "dm";
    },
    send: async (channel, message, file, images) => {
      if (images?.some((f) => f.name.includes("refused"))) throw new Error("Request entity too large");
      calls.push({ call: "send", channel, message, file: file?.name, data: file?.data as string | undefined, images: images?.map((f) => f.name) });
      return `m${next++}`;
    },
    edit: async (channel, id, message, file) => {
      calls.push({ call: `edit ${id}`, channel, message, file: file?.name });
    },
    editReply: async (_app, _token, content) => {
      if (replyGone()) throw new Error("Discord PATCH failed: 404 Unknown Message");
      calls.push({ call: `editReply ${content}` });
    },
    deleteReply: async () => {
      if (replyGone()) throw new Error("Discord DELETE failed: 404 Unknown Message");
      calls.push({ call: "deleteReply" });
    },
    delete: async (_channel, id) => void calls.push({ call: `delete ${id}` }),
    tokenRejected: async () => {
      const rejected = tokenAnswers.length ? tokenAnswers.shift()! : true;
      calls.push({ call: `check ${rejected ? "dead" : "alive"}` });
      return rejected;
    },
    followUp: async (_app, _token, content) => {
      shown.push(content);
      const sent = followUps.filter((f) => f.startsWith("post")).length;
      if (sent >= followUpLimit) return followUps.push("limit"), "limit";
      followUps.push(`post f${sent}`);
      return `f${sent}`;
    },
    editFollowUp: async (_app, _token, id, content) => void followUps.push(`edit ${id} ${content}`),
    deleteFollowUp: async (_app, _token, id) => void followUps.push(`delete ${id}`),
  };
  const options = (limits?: PendingLimits) => ({
    verifierUrl: "https://example.test/",
    limits,
    now: () => 1_800_000_060_000,
    wait: async (ms: number) => void calls.push({ call: `wait ${ms}` }),
    pause: async () => {},
  });
  return { api, calls, options, followUps, shown };
}

test("DMs the card at once, then sends the finished proof as a new message so it notifies", async () => {
  const { api, calls, options } = recordingApi();
  await deliverProof(api, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "wait 840000", "check dead", "send", "delete m0"]);
  const first = calls[1], last = calls[4];
  assert.equal(first!.file, undefined);
  assert.match(field(first!.message!, "Proof file")!, /Arrives <t:1800000900:R>/);
  assert.equal(last!.file, "message-9.proof.json");
  assert.equal(field(last!.message!, "Proof file"), undefined);
});

test("waits while Discord still accepts the token", async () => {
  const { api, calls, options } = recordingApi(false, [false, false]);
  await deliverProof(api, request, options());
  assert.deepEqual(calls.slice(2).map((c) => c.call),
    ["wait 840000", "check alive", "wait 30000", "check alive", "wait 30000", "check dead", "send", "delete m0"]);
  assert.equal(calls.at(-2)!.file, "message-9.proof.json");
});

test("never sends the file if the token is never rejected", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, Array(60).fill(false));
  await deliverProof(api, request, options());
  assert.equal(calls.filter((c) => c.call === "check alive").length, 60);
  const last = calls.at(-2)!;
  assert.deepEqual(calls.slice(-2).map((c) => c.call), ["send", "delete m0"]);
  assert.equal(last.file, undefined);
  assert.match(field(last.message!, "Proof file")!, /File not sent/);
});

test("refuses when too many proofs are waiting, and frees the slot afterwards", async () => {
  const limits = new PendingLimits(1, 1);
  assert.ok(limits.reserve("5"));
  const { api, calls, options } = recordingApi();
  await deliverProof(api, request, options(limits));
  assert.deepEqual(calls.map((c) => c.call), ["editReply Too many proofs are waiting. Try again in a few minutes."]);
  limits.release("5");
  await deliverProof(api, request, options(limits));
  assert.equal(calls.at(-1)!.call, "delete m0");
  assert.ok(limits.reserve("6"), "the slot was released");
});

test("turns the last follow-up into an error when the DM fails, since the hidden reply is gone", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options, followUps } = recordingApi(true, [], 6);
  await deliverProof(api, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm"]);
  assert.deepEqual(followUps.slice(-2), ["limit", "edit f5 Couldn't DM you. Allow DMs from this app and try again."]);
});

test("the hidden reply shows the error if no follow-up could be posted", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(true);
  api.followUp = async () => { throw new Error("Follow-up failed: 500 "); };
  await deliverProof(api, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "editReply Couldn't DM you. Allow DMs from this app and try again."]);
});

test("opening the DM is tried again after a network error", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, [], 6);
  const openDm = api.openDm;
  let tries = 0;
  api.openDm = async (id) => {
    if (++tries === 1) throw new TypeError("fetch failed");
    return openDm(id);
  };
  await deliverProof(api, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send"]);
});

test("a network error at startup is tried again, a bad token is not", async (t) => {
  t.mock.method(console, "error", () => {});
  let tries = 0;
  const offlineTwice = async () => { if (++tries <= 2) throw new TypeError("fetch failed"); return "app"; };
  assert.equal(await retried(offlineTwice, async () => {}), "app");
  assert.equal(tries, 3);
  tries = 0;
  const badToken = async () => { tries++; throw new Error("Discord GET failed: 401 Unauthorized"); };
  await assert.rejects(retried(badToken, async () => {}), /401/);
  assert.equal(tries, 1);
});

test("the message is an embed with avatar, name and @username", () => {
  const m = buildProofMessage(interaction, { ...message, edited_timestamp: "2026-12-01T10:05:00+00:00" },
    1_800_000_000, "https://example.test/");
  const embed = embedOf(m);
  assert.equal(embed.author.name, "@some_one");
  assert.equal(embed.author.url, "https://discord.com/users/7");
  assert.match(embed.author.icon_url, /embed\/avatars\/\d\.png$/);
  assert.equal(embed.description, "hello");
  assert.equal(field(m, "Edited"), `<t:${Date.parse("2026-12-01T10:05:00+00:00") / 1000}:f>`);
  assert.equal(field(m, "Proof file"), undefined);
  assert.equal(m.content, undefined);
  assert.deepEqual(buttons(m), ["Verify https://example.test/", "Open message https://discord.com/channels/2/3/9"]);
});

test("display names come with the @username, webhooks and forwards are marked", () => {
  const named = { ...message, author: { id: "7", username: "bob", global_name: "Bob", avatar: "a".repeat(32), bot: true } };
  const embed = embedOf(buildProofMessage(interaction, named, 0, "x"));
  assert.equal(embed.author.name, "Bob (@bob)");
  assert.match(embed.author.icon_url, /avatars\/7\/a{32}\.png/);
  assert.doesNotMatch(embed.author.name, /app/i);
  const hook = embedOf(buildProofMessage(interaction, { ...named, webhook_id: "1" }, 0, "x"));
  assert.equal(hook.author.name, "bob (webhook)");
  assert.equal(hook.author.url, undefined);
  const forward = { ...message, content: "", message_snapshots: [{ message: { content: "original" } }] };
  assert.equal(embedOf(buildProofMessage(interaction, forward, 0, "x")).description, "-# ↪ Forwarded\noriginal");
  assert.match(buttons(buildProofMessage({ ...interaction, guild_id: undefined }, message, 0, "x"))[1]!, /channels\/@me\/3\/9$/);
});

test("the first image is shown and other files are listed", () => {
  const a = (id: string, filename: string, type: string) =>
    ({ id, filename, size: 2048, url: `https://cdn.discordapp.com/attachments/3/${id}/${filename}`, content_type: type });
  const m = buildProofMessage(interaction,
    { ...message, attachments: [a("1", "pic.png", "image/png"), a("2", "notes.txt", "text/plain")] }, 0, "x");
  assert.equal(embedOf(m).image!.url, "https://cdn.discordapp.com/attachments/3/1/pic.png");
  assert.equal(field(m, "Attachments"), "📎 notes.txt (2.0 KB)");
});

test("long content is cut to fit the embed", () => {
  const long = { ...message, content: "😀".repeat(3000) };
  const { description } = embedOf(buildProofMessage(interaction, long, 1_800_000_000, "https://example.test/"));
  assert.ok(description!.length <= DESCRIPTION_LIMIT);
  assert.match(description!, /full text is in the proof file/);
  assert.ok(description!.isWellFormed());
});

test("edits the waiting DM if the finished proof can't be sent as a new message", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi();
  const send = api.send;
  let sends = 0;
  api.send = async (...args) => {
    if (++sends === 2) throw new Error("Discord POST failed: 403 {}");
    return send(...args);
  };
  await deliverProof(api, request, options());
  assert.equal(calls.at(-1)!.call, "edit m0");
  assert.equal(calls.at(-1)!.file, "message-9.proof.json");
});

test("a send that fails for a passing reason is tried again, a refusal is not", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, [], 6);
  const send = api.send;
  let tries = 0;
  api.send = async (...args) => {
    if (++tries <= 2) throw new Error("Discord POST failed: 502 bad gateway");
    return send(...args);
  };
  await deliverProof(api, request, options());
  assert.equal(tries, 3);
  assert.equal(calls.filter((c) => c.call === "send").length, 1);
});

test("two proofs to the same DM never mix: each one's messages come together, in order", async () => {
  const { api, calls, options } = recordingApi(false, [], 6);
  const send = api.send;
  // The first proof's sends are slow, so without the queue the second would get in between.
  api.send = async (channel, message, file, images) => {
    if (message.content?.includes("first")) await new Promise((r) => setTimeout(r, 20));
    return send(channel, message, file, images);
  };
  const big = (id: string, name: string) => ({ id, filename: name, size: 45 * 1024 * 1024, url: `https://cdn.discordapp.com/attachments/3/${id}/${name}` });
  const run = (id: string, name: string) => {
    const a = big(id, name);
    const copiesDir = mkdtempSync(join(tmpdir(), "copies-"));
    return deliverProof(api, { ...request, interaction: { ...interaction, id: `10${id}` }, message: { ...message, id, attachments: [a] } }, {
      ...options(),
      copiesDir,
      hashAttachments: async (_m, _p, keep) => (keepFile(keep!, a, "", a.size), { statement_b64: "c3RhdGVtZW50", signature: "ab" }),
    });
  };
  await Promise.all([run("51", "first.mp4"), run("52", "second.mp4")]);
  const order = calls.filter((c) => c.call === "send").map((c) => c.file ?? c.message!.content!.split(" ")[0]);
  assert.deepEqual(order, ["message-51.proof.json", "51-first.mp4", "message-52.proof.json", "52-second.mp4"]);
});

test("a display name can't pretend to be another @username", () => {
  const fake = { ...message, author: { id: "7", username: "realuser", global_name: "Admin (@admin)" } };
  assert.equal(embedOf(buildProofMessage(interaction, fake, 0, "x")).author.name, "Admin (admin) (@realuser)");
});

test("look-alike @ signs and hidden characters are removed from display names", () => {
  const name = (global_name: string) =>
    embedOf(buildProofMessage(interaction, { ...message, author: { id: "7", username: "real", global_name } }, 0, "x")).author.name;
  assert.equal(name("Admin (＠admin)"), "Admin (admin) (@real)");
  assert.equal(name("Admin (﹫admin)"), "Admin (admin) (@real)");
  assert.equal(name("A‮dmin​"), "Admin (@real)");
  assert.equal(name("​@"), "@real");
});

test("the whole embed stays within Discord's 6000 character limit", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    id: String(i), filename: `${"long-name-".repeat(5)}${i}.zip`, size: 9, url: `https://cdn.discordapp.com/a/${i}`, content_type: "application/zip",
  }));
  const big = { ...message, content: "x".repeat(4096), edited_timestamp: "2026-12-01T10:05:00+00:00", attachments: many };
  const m = buildProofMessage(interaction, big, 0, "x", { fileAt: 900, fileState: "waiting" });
  const e = embedOf(m);
  const total = e.author.name.length + (e.description?.length ?? 0)
    + e.fields!.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  assert.ok(total <= 6000, `embed is ${total} characters`);
});

test("once the token's follow-ups are used up, the file is sent at once", async () => {
  const { api, calls, options, followUps, shown } = recordingApi(false, [], 6);
  await deliverProof(api, request, options());
  // Each one is deleted before the next, so only one shows at a time.
  // The last one stays until the proof has arrived.
  assert.deepEqual(followUps, [
    "post f0", "delete f0", "post f1", "delete f1", "post f2", "delete f2",
    "post f3", "delete f3", "post f4", "delete f4", "post f5", "limit", "delete f5",
  ]);
  assert.deepEqual(shown, [1, 2, 3, 4, 5, 6, 6].map((n) => `Securing proof ${n}/6`));
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send"]);
  assert.equal(calls[1]!.file, "message-9.proof.json");
  assert.equal(field(calls[1]!.message!, "Proof file"), undefined);
});

test("attachment hashes signed by the bot go into the proof file", async () => {
  const { api, calls, options } = recordingApi(false, [], 6);
  const hashes = { statement_b64: "c3RhdGVtZW50", signature: "ab" };
  const seen: string[] = [];
  await deliverProof(api, request, {
    ...options(),
    hashAttachments: async (m, p) => (seen.push(`${m.id} ${p.timestamp}`), hashes),
  });
  assert.deepEqual(seen, ["9 1800000000"]);
  assert.deepEqual(JSON.parse(calls[1]!.data!), { ...request.proof, attachment_hashes: hashes });
});

// Writes a copy the way hashing does. A size larger than the data makes a sparse file of that size.
function keepFile(keep: { dir: string; copy: (a: Attachment, f: KeptFile) => void }, a: Attachment, data: string, size = data.length) {
  const path = join(keep.dir, a.id);
  writeFileSync(path, data);
  if (size > data.length) truncateSync(path, size);
  keep.copy(a, { path, bytes: size, release: () => {} });
}

test("the bot's copies of the attachments go with the proof, and the embed shows the copy", async () => {
  const { api, calls, options } = recordingApi(false, [], 6);
  const withFiles: ProveRequest = {
    ...request,
    message: {
      ...message,
      attachments: [
        { id: "41", filename: "shot.png", size: 3, url: "https://cdn.discordapp.com/attachments/3/41/shot.png", content_type: "image/png" },
        { id: "42", filename: "notes.txt", size: 2, url: "https://cdn.discordapp.com/attachments/3/42/notes.txt" },
        { id: "43", filename: "big.zip", size: 1, url: "https://cdn.discordapp.com/attachments/3/43/big.zip" },
      ],
    },
  };
  const copiesDir = mkdtempSync(join(tmpdir(), "copies-"));
  await deliverProof(api, withFiles, {
    ...options(),
    copiesDir,
    hashAttachments: async (m, _p, keep) => {
      keepFile(keep!, m.attachments![0]!, "png");
      keepFile(keep!, m.attachments![1]!, "hi");
      return { statement_b64: "c3RhdGVtZW50", signature: "ab" };
    },
  });
  const sent = calls[1]!;
  assert.deepEqual(sent.images, ["42-notes.txt", "41-shot.png"]);
  assert.equal(embedOf(sent.message!).image!.url, "attachment://41-shot.png");
  assert.match(field(sent.message!, "Attachments")!, /notes\.txt \(2 B\)\n.*big\.zip \(1 B, not attached\)/);
  assert.deepEqual(readdirSync(copiesDir), []);
});

test("a file too big for one upload comes after the proof in parts, in messages of its own", async () => {
  const { api, calls, options } = recordingApi(false, [], 6);
  const small = { id: "41", filename: "a.png", size: 3, url: "https://cdn.discordapp.com/attachments/3/41/a.png", content_type: "image/png" };
  const big = { id: "44", filename: "film.mp4", size: 45 * 1024 * 1024, url: "https://cdn.discordapp.com/attachments/3/44/film.mp4" };
  const copiesDir = mkdtempSync(join(tmpdir(), "copies-"));
  await deliverProof(api, { ...request, message: { ...message, attachments: [small, big] } }, {
    ...options(),
    copiesDir,
    hashAttachments: async (_m, _p, keep) => {
      keepFile(keep!, small, "png");
      keepFile(keep!, big, "", big.size);
      return { statement_b64: "c3RhdGVtZW50", signature: "ab" };
    },
  });
  const sends = calls.filter((c) => c.call === "send");
  assert.deepEqual(sends[0]!.images, ["41-a.png"]);
  assert.match(field(sends[0]!.message!, "Attachments")!, /film\.mp4 \(45\.0 MB, sent below\)/);
  assert.deepEqual(sends[1]!.images, ["44-film.mp4.part1of3", "44-film.mp4.part2of3", "44-film.mp4.part3of3"]);
  assert.match(sends[1]!.message!.content!, /^44-film\.mp4 in 3 parts/);
  // The parts reply to the proof message, which was the first one sent.
  assert.equal(sends[1]!.message!.replyTo, "m0");
  assert.deepEqual(partsOf({ id: "44", name: "x", path: "", bytes: big.size, release: () => {} }).map((p) => p.end - p.start),
    [PART_BYTES, PART_BYTES, big.size - 2 * PART_BYTES]);
  assert.deepEqual(readdirSync(copiesDir), []);
});

test("if Discord refuses the copies, the proof goes without them", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, [], 6);
  const a = { id: "41", filename: "refused.png", size: 3, url: "https://cdn.discordapp.com/attachments/3/41/refused.png", content_type: "image/png" };
  await deliverProof(api, { ...request, message: { ...message, attachments: [a] } }, {
    ...options(),
    copiesDir: mkdtempSync(join(tmpdir(), "copies-")),
    hashAttachments: async (_m, _p, keep) => (keepFile(keep!, a, "png"), { statement_b64: "c3RhdGVtZW50", signature: "ab" }),
  });
  assert.equal(calls[1]!.images, undefined);
  assert.equal(calls[1]!.file, "message-9.proof.json");
  assert.equal(embedOf(calls[1]!.message!).image!.url, a.url);
});

test("the proof is still sent if hashing fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, [], 6);
  await deliverProof(api, request, { ...options(), hashAttachments: async () => { throw new Error("down"); } });
  assert.deepEqual(JSON.parse(calls[1]!.data!), request.proof);
});

test("a waiting proof is kept on disk and removed once finished", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pending-"));
  const store = fileStore(dir);
  const { api, calls, options } = recordingApi();
  let seenWhileWaiting: string[] = [];
  const opts = { ...options(), store, wait: async (ms: number) => {
    seenWhileWaiting = readdirSync(dir);
    calls.push({ call: `wait ${ms}` });
  } };
  await deliverProof(api, request, opts);
  assert.deepEqual(seenWhileWaiting, ["100.json"]);
  assert.deepEqual(readdirSync(dir), []);
});

test("proofs left on disk by a restart are finished", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pending-"));
  const store = fileStore(dir);
  const pending: PendingProof = { ...request, posted: [{ channel: "dm", id: "old" }] };
  store.save(pending);
  const { api, calls, options } = recordingApi();
  assert.equal(resumePending(api, { ...options(), store }), 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls.map((c) => c.call), ["wait 840000", "check dead", "send", "delete old"]);
  assert.equal(calls[2]!.file, "message-9.proof.json");
  assert.deepEqual(readdirSync(dir), []);
});

test("the store refuses names that are not interaction IDs", () => {
  const store = fileStore(mkdtempSync(join(tmpdir(), "pending-")));
  assert.throws(() => store.remove("../x"), /Bad interaction ID/);
});

test("if the follow-ups can't be used up, the proof waits for the token to die", async () => {
  const { api, calls, options, followUps } = recordingApi();
  await deliverProof(api, request, options());
  assert.equal(followUps.filter((f) => f.startsWith("post")).length, 20);
  assert.equal(followUps.filter((f) => f.startsWith("delete")).length, 20);
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "wait 840000", "check dead", "send", "delete m0"]);
});

test("each use is recorded with how the proof was delivered", async () => {
  const delivered: string[] = [];
  const instant = recordingApi(false, [], 6);
  await deliverProof(instant.api, request, { ...instant.options(), record: (u) => void delivered.push(u.delivery) });
  const waiting = recordingApi();
  await deliverProof(waiting.api, request, { ...waiting.options(), record: (u) => void delivered.push(u.delivery) });
  const noDm = recordingApi(true);
  await deliverProof(noDm.api, request, { ...noDm.options(), record: (u) => void delivered.push(u.delivery) });
  assert.deepEqual(delivered, ["instant", "delayed", "no_dm"]);
});
