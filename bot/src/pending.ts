import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PendingProof, PendingStore } from "./prove.ts";

/**
 * Keeps each waiting proof as a JSON file until it is finished, so a restart
 * doesn't lose it. The files hold live interaction tokens for up to 15 minutes,
 * so the folder is only readable by the bot's user.
 */
export function fileStore(dir: string): PendingStore {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Interaction IDs are digits only, so they can't escape the folder.
  const path = (id: string) => {
    if (!/^[0-9]+$/.test(id)) throw new Error("Bad interaction ID");
    return join(dir, `${id}.json`);
  };
  return {
    save(pending) {
      writeFileSync(path(pending.interaction.id), JSON.stringify(pending), { mode: 0o600 });
    },
    remove(id) {
      rmSync(path(id), { force: true });
    },
    list() {
      const found: PendingProof[] = [];
      for (const name of readdirSync(dir)) {
        if (!/^[0-9]+\.json$/.test(name)) continue;
        try {
          found.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as PendingProof);
        } catch (error) {
          console.error(`Skipping ${name}: ${error instanceof Error ? error.message : error}`);
        }
      }
      return found;
    },
  };
}
