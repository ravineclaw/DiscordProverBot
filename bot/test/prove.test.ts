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
  await deliverProof(api, noDownload, request, "https://example.test/");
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
  await deliverProof(api, noDownload, request, "https://example.test/");
  assert.match(calls.at(-1)!, /^editReply Couldn't DM you/);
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
