import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiscordApi } from "../src/discord.ts";
import type { Download } from "../src/proof.ts";
import { deliverProof, PendingLimits, type ProveRequest } from "../src/prove.ts";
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

const noDownload: Download = async () => {
  throw new Error("no downloads in this test");
};

interface Embed {
  author: { name: string; icon_url: string };
  description: string;
  fields: { name: string; value: string }[];
  timestamp: string;
}
const embedOf = (m: OutgoingMessage) => (m.embeds as Embed[])[0]!;
const field = (m: OutgoingMessage, name: string) => embedOf(m).fields.find((f) => f.name === name)?.value;
const buttons = (m: OutgoingMessage) =>
  (m.components as { components: { label: string; url: string }[] }[])[0]!.components.map((b) => `${b.label} ${b.url}`);

// Records every call in order. Waiting is recorded instead of done.
// tokenAnswers lists what each token check returns; once it runs out, the token is rejected.
function recordingApi(failDm = false, tokenAnswers: boolean[] = []) {
  const calls: { call: string; channel?: string; message?: OutgoingMessage; file?: string }[] = [];
  let next = 0;
  const api: DiscordApi = {
    openDm: async () => {
      calls.push({ call: "openDm" });
      if (failDm) throw new Error("no DMs");
      return "dm";
    },
    send: async (channel, message, file) => {
      calls.push({ call: "send", channel, message, file: file?.name });
      return `m${next++}`;
    },
    edit: async (channel, id, message, file) => {
      calls.push({ call: `edit ${id}`, channel, message, file: file?.name });
    },
    editReply: async (_app, _token, content) => void calls.push({ call: `editReply ${content}` }),
    deleteReply: async () => void calls.push({ call: "deleteReply" }),
    tokenRejected: async () => {
      const rejected = tokenAnswers.length ? tokenAnswers.shift()! : true;
      calls.push({ call: `check ${rejected ? "dead" : "alive"}` });
      return rejected;
    },
  };
  const options = (logChannelId?: string, limits?: PendingLimits) => ({
    verifierUrl: "https://example.test/",
    logChannelId,
    limits,
    now: () => 1_800_000_060_000,
    wait: async (ms: number) => void calls.push({ call: `wait ${ms}` }),
  });
  return { api, calls, options };
}

test("DMs the embed at once and adds the file when the token expires", async () => {
  const { api, calls, options } = recordingApi();
  await deliverProof(api, noDownload, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply", "wait 840000", "check dead", "edit m0"]);
  const first = calls[1], last = calls.at(-1);
  assert.equal(first!.file, undefined);
  assert.equal(field(first!.message!, "File"), "Will be sent <t:1800000900:R>");
  assert.equal(last!.file, "message-9.proof.json");
  assert.equal(field(last!.message!, "File"), undefined);
});

test("waits while Discord still accepts the token", async () => {
  const { api, calls, options } = recordingApi(false, [false, false]);
  await deliverProof(api, noDownload, request, options());
  assert.deepEqual(calls.slice(3).map((c) => c.call),
    ["wait 840000", "check alive", "wait 30000", "check alive", "wait 30000", "check dead", "edit m0"]);
  assert.equal(calls.at(-1)!.file, "message-9.proof.json");
});

test("never sends the file if the token is never rejected", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, Array(60).fill(false));
  await deliverProof(api, noDownload, request, options());
  assert.equal(calls.filter((c) => c.call === "check alive").length, 60);
  const last = calls.at(-1)!;
  assert.equal(last.call, "edit m0");
  assert.equal(last.file, undefined);
  assert.match(field(last.message!, "File")!, /^Not sent/);
});

test("refuses when too many proofs are waiting, and frees the slot afterwards", async () => {
  const limits = new PendingLimits(1, 1, 1024 * 1024);
  assert.ok(limits.reserve("5"));
  const { api, calls, options } = recordingApi();
  await deliverProof(api, noDownload, request, options(undefined, limits));
  assert.deepEqual(calls.map((c) => c.call), ["editReply Too many proofs are waiting. Try again in a few minutes."]);
  limits.release("5");
  await deliverProof(api, noDownload, request, options(undefined, limits));
  assert.equal(calls.at(-1)!.call, "edit m0");
  assert.ok(limits.reserve("6"), "slot and bytes were released");
});

test("refuses when the waiting proofs would hold too many bytes", async () => {
  const limits = new PendingLimits(10, 10, 10);
  const { api, calls, options } = recordingApi();
  await deliverProof(api, noDownload, request, options(undefined, limits));
  assert.deepEqual(calls.map((c) => c.call), ["editReply Too many proofs are waiting. Try again in a few minutes."]);
  assert.ok(limits.addBytes(10), "nothing is left reserved");
});

test("leaves an error in the hidden reply when the DM fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(true);
  await deliverProof(api, noDownload, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "editReply Couldn't DM you. Allow DMs from this app and try again."]);
});

test("posts the same to the log channel, with who ran it", async () => {
  const { api, calls, options } = recordingApi();
  await deliverProof(api, noDownload, request, options("log"));
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "send", "deleteReply", "wait 840000", "check dead", "edit m0", "edit m1"]);
  const dm = calls[6]!, log = calls[7]!;
  assert.equal(dm.channel, "dm");
  assert.equal(log.channel, "log");
  assert.equal(log.file, dm.file);
  assert.equal(field(dm.message!, "Run by"), undefined);
  assert.equal(field(log.message!, "Run by"), "<@5> `5`");
  assert.equal(field(log.message!, "DM"), undefined);
  assert.equal(embedOf(log.message!).description, embedOf(dm.message!).description);
});

test("still logs the proof when the DM fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(true);
  await deliverProof(api, noDownload, request, options("log"));
  const sends = calls.filter((c) => c.call === "send" || c.call.startsWith("edit "));
  assert.deepEqual(sends.map((c) => c.channel), ["log", "log"]);
  assert.equal(field(sends[1]!.message!, "DM"), "Failed");
  assert.equal(sends[1]!.file, "message-9.proof.json");
});

test("the embed shows the message, its times and links", () => {
  const m = buildProofMessage(interaction, { ...message, edited_timestamp: "2026-12-01T10:05:00+00:00" },
    1_800_000_000, "https://example.test/");
  const embed = embedOf(m);
  assert.equal(embed.author.name, "some_one");
  assert.match(embed.author.icon_url, /embed\/avatars\/\d\.png$/);
  assert.equal(embed.description, "hello");
  assert.equal(field(m, "Sent"), `<t:${Date.parse(message.timestamp) / 1000}:f>`);
  assert.ok(field(m, "Edited"));
  assert.equal(field(m, "File"), undefined);
  assert.equal(embed.timestamp, new Date(1_800_000_000_000).toISOString());
  assert.deepEqual(buttons(m), ["Verify https://example.test/", "Open message https://discord.com/channels/2/3/9"]);
});

test("the embed leaves out what does not apply and marks webhooks and forwards", () => {
  const plain = buildProofMessage({ ...interaction, guild_id: undefined }, message, 1_800_000_000, "https://example.test/");
  assert.equal(field(plain, "Edited"), undefined);
  assert.equal(field(plain, "Attachments"), undefined);
  assert.match(buttons(plain)[1]!, /channels\/@me\/3\/9$/);

  const named = { ...message, author: { id: "7", username: "bob", global_name: "Bob", avatar: "a".repeat(32) } };
  assert.equal(embedOf(buildProofMessage(interaction, named, 0, "x")).author.name, "Bob (@bob)");
  assert.match(embedOf(buildProofMessage(interaction, named, 0, "x")).author.icon_url, /avatars\/7\/a{32}\.png/);
  const hook = { ...named, webhook_id: "1" };
  assert.equal(embedOf(buildProofMessage(interaction, hook, 0, "x")).author.name, "Bob · webhook");

  const forward = { ...message, content: "", message_snapshots: [{ message: { content: "original" } }] };
  assert.equal(embedOf(buildProofMessage(interaction, forward, 0, "x")).description, "-# ↪ Forwarded\noriginal");
});

test("long content is cut to fit the embed", () => {
  const long = { ...message, content: "😀".repeat(3000) };
  const { description } = embedOf(buildProofMessage(interaction, long, 1_800_000_000, "https://example.test/"));
  assert.ok(description.length <= DESCRIPTION_LIMIT);
  assert.match(description, /full text is in the file/);
  assert.ok(description.isWellFormed());
});
