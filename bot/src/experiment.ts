import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Temporary. Looks for a follow-up that Discord counts toward the limit but never shows.
// Each proof tries one candidate 5 times, then counts how many normal follow-ups are still
// accepted. 6 is the usual number, so fewer means the candidate used up slots.
// On only when FOLLOW_UP_EXPERIMENT is set. Results go to the log; the token is never logged.

const API = "https://discord.com/api/v10";
const EPHEMERAL = 1 << 6;

interface Candidate {
  name: string;
  body: unknown;
  query?: string;
}

const CANDIDATES: Candidate[] = [
  { name: "empty body", body: {} },
  { name: "empty body, wait=false", body: {}, query: "wait=false" },
  { name: "content over 2000", body: { content: "x".repeat(2001), flags: EPHEMERAL } },
  { name: "unknown thread_id", body: { content: "x", flags: EPHEMERAL }, query: "wait=true&thread_id=1" },
  { name: "attachment without file", body: { content: "x", flags: EPHEMERAL, attachments: [{ id: 0, filename: "a.txt" }] } },
  { name: "unknown component type", body: { flags: EPHEMERAL | (1 << 15), components: [{ type: 99 }] } },
];

async function call(path: string, init: RequestInit): Promise<string> {
  const response = await fetch(API + path, {
    ...init,
    headers: { "Content-Type": "application/json", "User-Agent": "DiscordBot (https://prover.ravineclaw.dev, 0.1.0)" },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => ({}))) as { id?: string; code?: number; retry_after?: number };
  if (response.status === 429) {
    await new Promise((resolve) => setTimeout(resolve, (body.retry_after ?? 1) * 1000));
    return call(path, init);
  }
  return body.id ? `ok:${body.id}` : `${response.status}:${body.code ?? ""}`;
}

export function followUpExperiment(stateDir: string) {
  const file = join(stateDir, "experiment-index");
  return async (appId: string, token: string): Promise<void> => {
    const index = existsSync(file) ? Number(readFileSync(file, "utf8")) || 0 : 0;
    writeFileSync(file, String(index + 1));
    const candidate = CANDIDATES[index % CANDIDATES.length]!;
    const base = `/webhooks/${appId}/${token}`;

    const answers: string[] = [];
    for (let i = 0; i < 5; i++) {
      const answer = await call(`${base}?${candidate.query ?? "wait=true"}`, { method: "POST", body: JSON.stringify(candidate.body) });
      if (answer.startsWith("ok:")) await call(`${base}/messages/${answer.slice(3)}`, { method: "DELETE" });
      answers.push(answer.startsWith("ok:") ? "ok" : answer);
    }

    let accepted = 0;
    for (; accepted < 10; accepted++) {
      const answer = await call(`${base}?wait=true`, { method: "POST", body: JSON.stringify({ content: "Locking proof", flags: EPHEMERAL }) });
      if (!answer.startsWith("ok:")) break;
      await call(`${base}/messages/${answer.slice(3)}`, { method: "DELETE" });
    }
    const verdict = accepted < 6 ? "COUNTS" : "does not count";
    console.log(`Experiment "${candidate.name}": answers ${answers.join(" ")}, normal accepted ${accepted}, ${verdict}`);
  };
}
