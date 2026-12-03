import { required } from "./config.ts";
import { discordApi, downloadFile, fetchApplication } from "./discord.ts";
import { deliverProof, PendingLimits } from "./prove.ts";
import { createInteractionServer } from "./server.ts";
import { publicKeyFromHex } from "./verify.ts";

const VERIFIER_URL = "https://ravineclaw.github.io/DiscordProverBot/";

const botToken = required("DISCORD_BOT_TOKEN");
const application = await fetchApplication(botToken);
if (application.id !== required("DISCORD_APPLICATION_ID")) {
  throw new Error("DISCORD_APPLICATION_ID does not match the bot token");
}

const api = discordApi(botToken);
const port = Number(process.env.PORT || 3000);
const limits = new PendingLimits();

createInteractionServer({
  publicKey: publicKeyFromHex(application.verify_key),
  publicKeyHex: application.verify_key,
  prove: (request) =>
    deliverProof(api, downloadFile, request, {
      verifierUrl: VERIFIER_URL,
      logChannelId: process.env.LOG_CHANNEL_ID || undefined,
      limits,
    }),
}).listen(port, "127.0.0.1", () => console.log(`Listening on 127.0.0.1:${port}`));
