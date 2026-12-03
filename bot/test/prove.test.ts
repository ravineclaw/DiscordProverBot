import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiscordApi } from "../src/discord.ts";
import type { Download } from "../src/proof.ts";
import { deliverProof, type ProveRequest } from "../src/prove.ts";
import { buildSummary, MESSAGE_LIMIT } from "../src/summary.ts";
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

function fakeApi(failOn?: keyof DiscordApi) {
  const calls: string[] = [];
  const step = async (name: keyof DiscordApi, detail = "") => {
    calls.push(`${name} ${detail}`.trim());
    if (name === failOn) throw new Error(`${name} failed`);
    return "id";
  };
  const api: DiscordApi = {
    openDm: () => step("openDm"),
    send: (_channel, _content, file) => step("send", file?.name),
    delete: async () => void (await step("delete")),
    editReply: async (_app, _token, content) => void (await step("editReply", content)),
  };
  return { api, calls };
}

test("sends the placeholder, deletes it, then sends the proof", async () => {
  const { api, calls } = fakeApi();
  await deliverProof(api, noDownload, request, { verifierUrl: "https://example.test/" });
  assert.deepEqual(calls, [
    "openDm",
    "send",
    "delete",
    "send message-9.proof.json",
    "editReply Sent to your DMs.",
  ]);
});

test("says so in the ephemeral reply when the DM fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, calls } = fakeApi("send");
  await deliverProof(api, noDownload, request, { verifierUrl: "https://example.test/" });
  assert.match(calls.at(-1)!, /^editReply Couldn't DM you/);
});

function recordingApi(failDm = false) {
  const sent: { channel: string; content: string; file?: string }[] = [];
  const api: DiscordApi = {
    openDm: async () => {
      if (failDm) throw new Error("no DMs");
      return "dm";
    },
    send: async (channel, content, file) => {
      sent.push({ channel, content, file: file?.name });
      return "id";
    },
    delete: async () => {},
    editReply: async () => {},
  };
  return { api, sent };
}

test("posts a copy of the proof to the log channel, with who ran it", async () => {
  const { api, sent } = recordingApi();
  await deliverProof(api, noDownload, request, { verifierUrl: "https://example.test/", logChannelId: "log" });
  const [dm, log] = sent.filter((s) => s.file);
  assert.equal(dm!.channel, "dm");
  assert.equal(log!.channel, "log");
  assert.equal(log!.file, dm!.file);
  assert.doesNotMatch(dm!.content, /Run by/);
  assert.match(log!.content, /Run by: u \(u\), ID `5`\nDM: sent/);
  assert.ok(log!.content.includes(dm!.content.split("\n").at(-2)!));
});

test("still logs the proof when the DM fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { api, sent } = recordingApi(true);
  await deliverProof(api, noDownload, request, { verifierUrl: "https://example.test/", logChannelId: "log" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.channel, "log");
  assert.match(sent[0]!.content, /DM: failed/);
});

test("the log copy stays within Discord's message limit", () => {
  const long = { ...message, content: "x".repeat(5000) };
  const summary = buildSummary(interaction, long, 1_800_000_000, "https://example.test/", undefined,
    { invoker: { id: "5", username: "u".repeat(32), global_name: "g".repeat(32) }, delivered: true });
  assert.ok(summary.length <= MESSAGE_LIMIT);
});

test("summary names the message and links to it", () => {
  const summary = buildSummary(interaction, message, 1_800_000_000, "https://example.test/");
  assert.match(summary, /some\\_one/);
  assert.match(summary, /https:\/\/discord\.com\/channels\/2\/3\/9/);
  assert.match(summary, /Edited: no/);
  assert.match(summary, /<t:1800000900:t>/);
});

test("summary cuts long content and keeps it inside its code block", () => {
  const long = { ...message, content: "```\n" + "😀".repeat(3000) };
  const summary = buildSummary(interaction, long, 1_800_000_000, "https://example.test/");
  assert.ok(summary.length <= MESSAGE_LIMIT);
  assert.match(summary, /cut off/);
  assert.equal(summary.split("```").length, 3);
  assert.ok(summary.isWellFormed());
});
