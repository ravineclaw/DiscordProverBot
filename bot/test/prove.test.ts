import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiscordApi } from "../src/discord.ts";
import { deliverProof, PendingLimits, resumePending, type PendingProof, type ProveRequest } from "../src/prove.ts";
import { fileStore } from "../src/pending.ts";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutgoingMessage } from "../src/discord.ts";
import { buildProofMessage, DESCRIPTION_LIMIT } from "../src/summary.ts";
import type { Interaction, Message } from "../src/types.ts";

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
// followUps so the other call lists stay short.
function recordingApi(failDm = false, tokenAnswers: boolean[] = [], followUpLimit = Infinity) {
  const calls: { call: string; channel?: string; message?: OutgoingMessage; file?: string; data?: string }[] = [];
  const followUps: string[] = [];
  const shown: string[] = [];
  let next = 0;
  const api: DiscordApi = {
    openDm: async () => {
      calls.push({ call: "openDm" });
      if (failDm) throw new Error("no DMs");
      return "dm";
    },
    send: async (channel, message, file) => {
      calls.push({ call: "send", channel, message, file: file?.name, data: file?.data });
      return `m${next++}`;
    },
    edit: async (channel, id, message, file) => {
      calls.push({ call: `edit ${id}`, channel, message, file: file?.name });
    },
    editReply: async (_app, _token, content) => void calls.push({ call: `editReply ${content}` }),
    deleteReply: async () => void calls.push({ call: "deleteReply" }),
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
    deleteFollowUp: async (_app, _token, id) => void followUps.push(`delete ${id}`),
  };
  const options = (limits?: PendingLimits) => ({
    verifierUrl: "https://example.test/",
    limits,
    now: () => 1_800_000_060_000,
    wait: async (ms: number) => void calls.push({ call: `wait ${ms}` }),
  });
  return { api, calls, options, followUps, shown };
}

test("DMs the card at once, then sends the finished proof as a new message so it notifies", async () => {
  const { api, calls, options } = recordingApi();
  await deliverProof(api, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply", "wait 840000", "check dead", "send", "delete m0"]);
  const first = calls[1], last = calls[5];
  assert.equal(first!.file, undefined);
  assert.match(field(first!.message!, "Proof file")!, /Arrives <t:1800000900:R>/);
  assert.equal(last!.file, "message-9.proof.json");
  assert.equal(field(last!.message!, "Proof file"), undefined);
});

test("waits while Discord still accepts the token", async () => {
  const { api, calls, options } = recordingApi(false, [false, false]);
  await deliverProof(api, request, options());
  assert.deepEqual(calls.slice(3).map((c) => c.call),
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

test("leaves an error in the hidden reply when the DM fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(true);
  await deliverProof(api, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "editReply Couldn't DM you. Allow DMs from this app and try again."]);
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
    if (++sends === 2) throw new Error("send failed");
    return send(...args);
  };
  await deliverProof(api, request, options());
  assert.equal(calls.at(-1)!.call, "edit m0");
  assert.equal(calls.at(-1)!.file, "message-9.proof.json");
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
  // Six go out at once and are deleted together, then a seventh is refused.
  const posts = ["f0", "f1", "f2", "f3", "f4", "f5"];
  assert.deepEqual(followUps, [...posts.map((f) => `post ${f}`), ...posts.map((f) => `delete ${f}`), "limit"]);
  assert.deepEqual(new Set(shown), new Set(["Locking proof"]));
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply"]);
  assert.equal(calls[1]!.file, "message-9.proof.json");
  assert.equal(field(calls[1]!.message!, "Proof file"), undefined);
});

test("attachment hashes signed by the bot go into the proof file", async () => {
  const { api, calls, options } = recordingApi(false, [], 2);
  const hashes = { statement_b64: "c3RhdGVtZW50", signature: "ab" };
  const seen: string[] = [];
  await deliverProof(api, request, {
    ...options(),
    hashAttachments: async (m, p) => (seen.push(`${m.id} ${p.timestamp}`), hashes),
  });
  assert.deepEqual(seen, ["9 1800000000"]);
  assert.deepEqual(JSON.parse(calls[1]!.data!), { ...request.proof, attachment_hashes: hashes });
});

test("the proof is still sent if hashing fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, [], 2);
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

test("a lower limit than expected is seen inside the burst", async () => {
  const { api, calls, options, followUps } = recordingApi(false, [], 2);
  await deliverProof(api, request, options());
  assert.equal(followUps.filter((f) => f === "limit").length, 4);
  assert.deepEqual(followUps.filter((f) => f.startsWith("delete")), ["delete f0", "delete f1"]);
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply"]);
});

test("where the app is installed in the server there is no follow-up cap, so none are posted", async () => {
  const { api, calls, options, followUps } = recordingApi(false, [], 6);
  const inServer = { ...request, interaction: { ...interaction, authorizing_integration_owners: { "0": "2", "1": "5" } } };
  await deliverProof(api, inServer, options());
  assert.deepEqual(followUps, []);
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply", "wait 840000", "check dead", "send", "delete m0"]);
});

test("a user install alone still locks the token", async () => {
  const { api, calls, options } = recordingApi(false, [], 6);
  const userOnly = { ...request, interaction: { ...interaction, authorizing_integration_owners: { "1": "5" } } };
  await deliverProof(api, userOnly, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply"]);
});

test("if the follow-ups can't be used up, the proof waits for the token to die", async () => {
  const { api, calls, options, followUps } = recordingApi();
  await deliverProof(api, request, options());
  assert.equal(followUps.filter((f) => f.startsWith("post")).length, 20);
  assert.equal(followUps.filter((f) => f.startsWith("delete")).length, 20);
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply", "wait 840000", "check dead", "send", "delete m0"]);
});
