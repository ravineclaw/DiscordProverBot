# DiscordProverBot

Independently verifiable proofs of Discord messages.

**Status: the bot works against Discord in testing but is not hosted yet, so it only runs while started by hand. The verifier is live and checks real proofs. Proving attachment contents with hardware is planned.**

## How it works

Discord signs every HTTP interaction request with Ed25519. When someone runs the "Prove message" command on a message, the signed request contains that message. The bot sends the raw signed request to that person as a file. Anyone can check the file later using Discord's public key, without trusting the bot, its server or the verifier page.

The bot stores nothing itself. It DMs the proof to the person who ran the command and, if `LOG_CHANNEL_ID` is set, posts a copy with who ran it to that channel.

Verifier: https://ravineclaw.github.io/DiscordProverBot/

A GitHub Actions workflow publishes `site/` from `main` unchanged, so the live page is byte for byte the file in this repository. The about page shows how to check that.

## What is and isn't proven

Proven by Discord's signature:

- The message as Discord held it when the command was run, including content, author and timestamps
- Attachment details such as filename and size

Not proven:

- That no other messages sit between the ones shown
- What a message said before an earlier edit
- The bytes of an attachment. The bot saves a copy of each attachment in the proof file, up to Discord's 10 MiB upload limit, but Discord does not sign those copies. The verifier checks them against the signed size and dimensions only. Proving the bytes with hardware is planned

## Running the bot

Needs Node 22.18 or newer. Copy `.env.example` to `.env` and fill it in. `LOG_CHANNEL_ID` is optional. Then:

```sh
cd bot
npm ci
npm test
npm run build
npm run register   # once, adds the "Prove message" command
npm start
```

The bot listens on `127.0.0.1` only, so put an HTTPS proxy in front of it. In the Discord developer portal, set the Interactions Endpoint URL to `https://<your host>/api/interactions`.

## Layout

| Path | Contents |
|---|---|
| `site/` | Verifier page and about page, published to GitHub Pages on every push to `main` |
| `bot/` | Interactions endpoint and DM logic |

## License

[MIT](LICENSE)
