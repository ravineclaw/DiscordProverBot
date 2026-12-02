import { required } from "./config.ts";
import { request } from "./discord.ts";

// Message command, for guild and user installs, in servers, bot DMs and other DMs.
const command = {
  name: "Prove message",
  type: 3,
  integration_types: [0, 1],
  contexts: [0, 1, 2],
};

await request(
  `/applications/${required("DISCORD_APPLICATION_ID")}/commands`,
  {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify([command]),
  },
  required("DISCORD_BOT_TOKEN"),
);
console.log(`Registered "${command.name}"`);
