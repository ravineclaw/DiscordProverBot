# DiscordProverBot

Independently verifiable proofs of Discord messages.

**Status: planning. Nothing is implemented yet.**

## How it works

Discord signs every HTTP interaction request with Ed25519. When someone runs the "Prove message" command on a message, the signed request contains that message. The bot sends the raw signed request to that person as a file. Anyone can check the file later using Discord's public key, without trusting the bot, its server or the verifier page.

The bot keeps nothing. The person who ran the command holds the only copy it makes.

## What is and isn't proven

Proven by Discord's signature:

- The message as Discord held it when the command was run, including content, author and timestamps
- Attachment details such as filename and size

Not proven:

- That no other messages sit between the ones shown
- What a message said before an earlier edit
- The bytes of an attachment. Any file hash is added by the bot and is not signed by Discord

## Layout

| Path | Contents |
|---|---|
| `site/` | Verifier page and limitations page |
| `bot/` | Interactions endpoint and DM logic |

## License

[MIT](LICENSE)
