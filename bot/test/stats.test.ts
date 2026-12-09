import assert from "node:assert/strict";
import { test } from "node:test";
import { openStats, usageOf } from "../src/stats.ts";
import type { Interaction, Message } from "../src/types.ts";

const interaction: Interaction = { id: "100", application_id: "1", type: 2, token: "secret-token", context: 2 };
const message: Message = {
  id: "9",
  channel_id: "3",
  author: { id: "7", username: "author" },
  content: "secret text",
  timestamp: "2026-12-01T10:00:00+00:00",
  attachments: [
    { id: "a", filename: "photo.png", size: 100, url: "https://cdn.discordapp.com/x/photo.png", content_type: "image/png" },
    { id: "b", filename: "clip.mp4", size: 50, url: "https://cdn.discordapp.com/x/clip.mp4" },
  ],
  message_snapshots: [{ message: { content: "more", attachments: [{ id: "c", filename: "x.jpg", size: 5, url: "u" }] } }],
};
const invoker = { id: "5", username: "runner" };

test("a use keeps counts but no text, file names, links or token", () => {
  const usage = usageOf(interaction, message, invoker, 1800000000, "instant");
  assert.deepEqual(
    { ...usage },
    {
      interaction_id: "100", at: 1800000000, user_id: "5", username: "runner", context: 2,
      attachments: 3, images: 2, videos: 1, attachment_bytes: 155, forwarded: 1, edited: 0,
      webhook: 0, own_message: 0, content_length: 15, delivery: "instant",
    },
  );
  const stored = JSON.stringify(usage);
  for (const secret of ["secret", "photo", "cdn.discordapp.com", "author", "\"7\""]) assert.ok(!stored.includes(secret), secret);
});

test("the same interaction is stored once", () => {
  const stats = openStats(":memory:");
  const usage = usageOf(interaction, message, invoker, 1800000000, "recovered");
  assert.equal(stats.record(usage), true);
  assert.equal(stats.record({ ...usage, delivery: "instant" }), false);
  assert.deepEqual({ ...stats.db.prepare("SELECT COUNT(*) n, delivery FROM uses").get() }, { n: 1, delivery: "recovered" });
});

test("stores adds and removals to a user's account, and nothing else", () => {
  const stats = openStats(":memory:");
  const user = { id: "5", username: "runner" };
  stats.recordEvent({ type: "APPLICATION_AUTHORIZED", timestamp: "2027-01-15T08:00:00Z", data: { integration_type: 1, user } });
  stats.recordEvent({ type: "APPLICATION_AUTHORIZED", timestamp: "2027-01-15T08:00:01Z", data: { integration_type: 0, user } });
  stats.recordEvent({ type: "APPLICATION_DEAUTHORIZED", timestamp: "2027-01-16T08:00:00Z", data: { user } });
  stats.recordEvent({ type: "ENTITLEMENT_CREATE", timestamp: "2027-01-16T08:00:00Z", data: { user } });
  assert.deepEqual(
    stats.db.prepare("SELECT user_id, username, event, at FROM installs ORDER BY at").all().map((r) => ({ ...r })),
    [
      { user_id: "5", username: "runner", event: "added", at: 1800000000 },
      { user_id: "5", username: "runner", event: "removed", at: 1800086400 },
    ],
  );
});
