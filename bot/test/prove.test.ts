import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiscordApi } from "../src/discord.ts";
import type { Download } from "../src/proof.ts";
import { deliverProof, PendingLimits, type ProveRequest } from "../src/prove.ts";
import type { OutgoingMessage } from "../src/discord.ts";
import { buildProofMessage, CONTENT_LIMIT } from "../src/summary.ts";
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

interface Part {
  type: number;
  content?: string;
  components?: Part[];
  accessory?: Part;
  media?: { url: string };
  file?: { url: string };
  items?: { media: { url: string } }[];
  label?: string;
  url?: string;
}
// Every component in the message, depth first.
function parts(m: OutgoingMessage): Part[] {
  const out: Part[] = [];
  const walk = (list: Part[]) => list.forEach((p) => {
    out.push(p);
    if (p.accessory) out.push(p.accessory);
    if (p.components) walk(p.components);
  });
  walk(m.components as Part[]);
  return out;
}
const allText = (m: OutgoingMessage) => parts(m).filter((p) => p.type === 10).map((p) => p.content).join("\n");
const card = (m: OutgoingMessage) => (m.components as Part[])[0]!;
const cardText = (m: OutgoingMessage) => card(m).components!.flatMap((p) => p.components ?? [p]).filter((p) => p.type === 10).map((p) => p.content).join("\n");
const fileOf = (m: OutgoingMessage) => parts(m).find((p) => p.type === 13)?.file?.url;
const buttons = (m: OutgoingMessage) => parts(m).filter((p) => p.type === 2).map((b) => `${b.label} ${b.url}`);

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
    delete: async (_channel, id) => void calls.push({ call: `delete ${id}` }),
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

test("DMs the card at once, then sends the finished proof as a new message so it notifies", async () => {
  const { api, calls, options } = recordingApi();
  await deliverProof(api, noDownload, request, options());
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "deleteReply", "wait 840000", "check dead", "send", "delete m0"]);
  const first = calls[1], last = calls[5];
  assert.equal(first!.file, undefined);
  assert.equal(fileOf(first!.message!), undefined);
  assert.match(allText(first!.message!), /will be added here <t:1800000900:R>/);
  assert.equal(last!.file, "message-9.proof.json");
  assert.equal(fileOf(last!.message!), "attachment://message-9.proof.json");
  assert.doesNotMatch(allText(last!.message!), /will be added/);
});

test("waits while Discord still accepts the token", async () => {
  const { api, calls, options } = recordingApi(false, [false, false]);
  await deliverProof(api, noDownload, request, options());
  assert.deepEqual(calls.slice(3).map((c) => c.call),
    ["wait 840000", "check alive", "wait 30000", "check alive", "wait 30000", "check dead", "send", "delete m0"]);
  assert.equal(calls.at(-2)!.file, "message-9.proof.json");
});

test("never sends the file if the token is never rejected", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(false, Array(60).fill(false));
  await deliverProof(api, noDownload, request, options());
  assert.equal(calls.filter((c) => c.call === "check alive").length, 60);
  const last = calls.at(-2)!;
  assert.deepEqual(calls.slice(-2).map((c) => c.call), ["send", "delete m0"]);
  assert.equal(last.file, undefined);
  assert.equal(fileOf(last.message!), undefined);
  assert.match(allText(last.message!), /was not sent/);
});

test("refuses when too many proofs are waiting, and frees the slot afterwards", async () => {
  const limits = new PendingLimits(1, 1, 1024 * 1024);
  assert.ok(limits.reserve("5"));
  const { api, calls, options } = recordingApi();
  await deliverProof(api, noDownload, request, options(undefined, limits));
  assert.deepEqual(calls.map((c) => c.call), ["editReply Too many proofs are waiting. Try again in a few minutes."]);
  limits.release("5");
  await deliverProof(api, noDownload, request, options(undefined, limits));
  assert.equal(calls.at(-1)!.call, "delete m0");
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
  assert.deepEqual(calls.map((c) => c.call), ["openDm", "send", "send", "deleteReply", "wait 840000", "check dead", "send", "delete m0", "edit m1"]);
  const dm = calls[6]!, log = calls[8]!;
  assert.equal(dm.channel, "dm");
  assert.equal(log.channel, "log");
  assert.equal(log.file, dm.file);
  assert.doesNotMatch(allText(dm.message!), /Run by/);
  assert.match(allText(log.message!), /-# Run by <@5>$/m);
  assert.doesNotMatch(allText(log.message!), /`5`|DM failed/);
  assert.equal(cardText(log.message!), cardText(dm.message!));
});

test("still logs the proof when the DM fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls, options } = recordingApi(true);
  await deliverProof(api, noDownload, request, options("log"));
  const sends = calls.filter((c) => c.call === "send" || c.call.startsWith("edit "));
  assert.deepEqual(sends.map((c) => c.channel), ["log", "log"]);
  assert.match(allText(sends[1]!.message!), /Run by <@5>. Their DM failed/);
  assert.equal(sends[1]!.file, "message-9.proof.json");
});


test("the message sits on its own card with avatar, name and times", () => {
  const m = buildProofMessage(interaction, { ...message, edited_timestamp: "2026-12-01T10:05:00+00:00" },
    1_800_000_000, "https://example.test/");
  assert.equal(m.v2, true);
  assert.equal(card(m).type, 17);
  const sent = Date.parse(message.timestamp) / 1000;
  assert.equal(cardText(m), `<@7>\n-# @some\\_one · <t:${sent}:f> · edited <t:${sent + 300}:R>\nhello`);
  assert.match(parts(m).find((p) => p.type === 11)!.media!.url, /embed\/avatars\/\d\.png$/);
  assert.match(allText(m), /Proven <t:1800000000:f>/);
  assert.equal(fileOf(m), "attachment://message-9.proof.json");
  assert.deepEqual(buttons(m), ["Verify https://example.test/", "Open message https://discord.com/channels/2/3/9"]);
});

test("the author is a mention with their @username, and webhooks and forwards are marked", () => {
  const named = { ...message, author: { id: "7", username: "bob", global_name: "Bob", avatar: "a".repeat(32), bot: true } };
  const text = cardText(buildProofMessage(interaction, named, 0, "x"));
  assert.match(text, /^<@7>\n-# @bob · /);
  assert.doesNotMatch(text, /`7`|app/i);
  assert.match(parts(buildProofMessage(interaction, named, 0, "x")).find((p) => p.type === 11)!.media!.url, /avatars\/7\/a{32}\.png/);
  assert.match(cardText(buildProofMessage(interaction, { ...named, webhook_id: "1" }, 0, "x")), /^\*\*bob\*\* · Webhook\n/);
  const forward = { ...message, content: "", message_snapshots: [{ message: { content: "original" } }] };
  assert.match(cardText(buildProofMessage(interaction, forward, 0, "x")), /-# ↪ Forwarded\noriginal$/);
  assert.match(buttons(buildProofMessage({ ...interaction, guild_id: undefined }, message, 0, "x"))[1]!, /channels\/@me\/3\/9$/);
});

test("images show in a gallery and other files are listed", () => {
  const a = (id: string, filename: string, type: string) =>
    ({ id, filename, size: 2048, url: `https://cdn.discordapp.com/attachments/3/${id}/${filename}`, content_type: type });
  const m = buildProofMessage(interaction,
    { ...message, attachments: [a("1", "pic.png", "image/png"), a("2", "notes.txt", "text/plain")] }, 0, "x",
    { saved: ["pic.png"], skipped: [{ filename: "notes.txt", reason: "too big" }] });
  assert.deepEqual(parts(m).find((p) => p.type === 12)!.items!.map((i) => i.media.url), ["https://cdn.discordapp.com/attachments/3/1/pic.png"]);
  assert.match(cardText(m), /📎 notes\.txt · 2\.0 KB/);
  assert.match(allText(m), /1 of 2 attachments saved in the proof\. Not saved: notes\.txt \\\(too big\\\)/);
});

test("long content is cut to fit Discord's limit", () => {
  const long = { ...message, content: "😀".repeat(3000) };
  const m = buildProofMessage(interaction, long, 1_800_000_000, "https://example.test/");
  const content = cardText(m);
  assert.ok(content.length <= CONTENT_LIMIT + 100);
  assert.match(content, /full text is in the proof file/);
  assert.ok(content.isWellFormed());
  assert.ok(allText(m).length < 4000);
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
  await deliverProof(api, noDownload, request, options());
  assert.equal(calls.at(-1)!.call, "edit m0");
  assert.equal(calls.at(-1)!.file, "message-9.proof.json");
});
