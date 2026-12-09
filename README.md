# DiscordProverBot

Independently verifiable proofs of Discord messages.

## How it works

Discord signs every HTTP interaction request with Ed25519. When someone runs the "Prove message" command on a message, the signed request contains that message. The bot sends the raw signed request to that person as a file. Anyone can check the file later using Discord's public key, without trusting the bot, its server or the verifier page.

The bot DMs the proof to the person who ran the command. It keeps a proof on disk only while waiting to send its file, then deletes it.

The file holds the interaction token, which Discord can't revoke and which works for 15 minutes. Before sending the file, the bot uses up the token's follow-up messages, so the token can no longer post anything. If that can't be confirmed, the file is sent once Discord rejects the token.

Verifier: https://prover.ravineclaw.dev/

A GitHub Actions workflow publishes `site/` from `main` unchanged, so the live page is byte for byte the file in this repository. The about page shows how to check that.

## What is and isn't proven

Proven by Discord's signature:

- The message as Discord held it when the command was run, including content, author and timestamps
- Attachment details such as filename and size

Signed by the bot's own key, not Discord's:

- The SHA-256 hash of each attachment, up to 200 MB per message. The bot downloads each file when the command is run. The verifier accepts only the key built into `site/index.html` and ignores hashes signed by any other key

Not proven:

- That no other messages sit between the ones shown
- What a message said before an earlier edit
- The bytes of an attachment, by Discord. Only the bot's hash covers them, so it is as trustworthy as the bot and its key. The file itself is not in the proof. The verifier loads each attachment from the link in the proof while that link works, about a day, and you can drop a file on the page to compare it with the signed size, type, dimensions and hash. Proving the bytes with hardware is planned

## Stats

The bot keeps usage stats in a SQLite file. For each use it stores the time, the ID and username of the person who ran the command, where it was run (server, DM with the bot, other DM), how many files, images and videos the message had, their total size, the length of the text, whether it was forwarded, edited, sent by a webhook or the person's own message, and how the proof was delivered. It also stores when someone adds the app to their account or removes it.

It never stores message text, file names, links, file contents, the message author, server or channel IDs, or the token.

```sh
cd bot
npm run report   # stats in the terminal
```

The report also shows Discord's approximate install count.

For adds and removals, turn on Event Webhooks in the developer portal with the same URL as the Interactions Endpoint URL and the events Application Authorized and Application Deauthorized.

## Running the bot

Needs Node 22.18 or newer. Copy `.env.example` to `.env` and fill it in. `PENDING_DIR`, `STATS_DB` and `ATTESTATION_KEY` are optional. Without `ATTESTATION_KEY` no hashes are signed. If you set your own, put its public key, printed at start, in `BOT_HASH_KEY` in `site/index.html`. Then:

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
| `site/` | Verifier, guide and about pages, published to GitHub Pages on every push to `main` |
| `bot/` | Interactions endpoint, DM logic and stats |

## License

[MIT](LICENSE)
