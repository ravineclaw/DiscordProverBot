import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { attestationKey, hashAttachments } from "./attest.ts";
import { required } from "./config.ts";
import { discordApi, fetchApplication, retried } from "./discord.ts";
import { fileStore } from "./pending.ts";
import { openStats, statsPath } from "./stats.ts";
import { deliverProof, PendingLimits, resumePending, type DeliverOptions } from "./prove.ts";
import { createRefresher, discordRefresh } from "./refresh.ts";
import { createInteractionServer } from "./server.ts";
import { publicKeyFromHex } from "./verify.ts";

const VERIFIER_URL = "https://prover.ravineclaw.dev/";

const botToken = required("DISCORD_BOT_TOKEN");
// System updates restart the bot and DNS together, so the first call can fail for a moment.
const application = await retried(() => fetchApplication(botToken));
if (application.id !== required("DISCORD_APPLICATION_ID")) {
  throw new Error("DISCORD_APPLICATION_ID does not match the bot token");
}

const api = discordApi(botToken);
const port = Number(process.env.PORT || 3000);

// Optional. Without it, proofs hold only what Discord signed.
const attestation = process.env.ATTESTATION_KEY ? attestationKey(process.env.ATTESTATION_KEY) : undefined;
if (attestation) console.log(`Signing attachment hashes with key ${attestation.publicKeyHex}`);
else console.log("ATTESTATION_KEY is not set, attachment hashes are not signed");

// Copies of attachments live here only while their proof is sent. Any left by a stop are stale.
const copiesDir = process.env.COPIES_DIR || join(tmpdir(), "proverbot-copies");
rmSync(copiesDir, { recursive: true, force: true });

const stats = openStats(statsPath());
const options: DeliverOptions = {
  verifierUrl: VERIFIER_URL,
  limits: new PendingLimits(),
  store: fileStore(process.env.PENDING_DIR || fileURLToPath(new URL("../../pending/", import.meta.url))),
  record: (usage) => void stats.record(usage),
  copiesDir: attestation ? copiesDir : undefined,
  hashAttachments: attestation
    ? (message, proof, keep) =>
        hashAttachments(message, proof.timestamp, Buffer.from(proof.body_b64, "base64"), attestation.privateKey, { keep })
    : undefined,
};

const resumed = resumePending(api, options);
if (resumed) console.log(`Resumed ${resumed} waiting proofs`);

const publicKey = publicKeyFromHex(application.verify_key);
createInteractionServer({
  publicKey,
  refresher: createRefresher(publicKey, discordRefresh(botToken)),
  publicKeyHex: application.verify_key,
  prove: (request) => deliverProof(api, request, options),
  event: (event) => {
    try {
      stats.recordEvent(event);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
    }
  },
}).listen(port, "127.0.0.1", () => console.log(`Listening on 127.0.0.1:${port}`));
