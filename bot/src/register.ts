import { required } from "./config.ts";
import { request } from "./discord.ts";

// Message command for user installs only, in servers, bot DMs and other DMs. A server install
// has no follow-up limit, so the token in a proof couldn't be locked there.
const command = {
  name: "Prove message",
  type: 3,
  integration_types: [1],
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
