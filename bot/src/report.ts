import { request } from "./discord.ts";
import { openStats, statsPath } from "./stats.ts";

// Shows the usage stats in the terminal. Run with: npm run report

type Row = Record<string, string | number | null>;
const { db } = openStats(statsPath());
// Names come from Discord, so control characters are removed before printing.
const clean = (r: Row): Row =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, "") : v]));
const rows = (sql: string): Row[] => (db.prepare(sql).all() as Row[]).map(clean);
const one = (sql: string): Row => rows(sql)[0] ?? {};
const num = (v: unknown) => Number(v ?? 0);

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string | number) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = paint("1");
const dim = paint("2");
const cyan = paint("36");
const green = paint("32");
const red = paint("31");
const yellow = paint("33");
const magenta = paint("35");

const WIDTH = Math.min(process.stdout.columns || 80, 100);
const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
const pad = (s: string | number, n: number) => String(s) + " ".repeat(Math.max(0, n - visible(String(s))));
const padStart = (s: string | number, n: number) => " ".repeat(Math.max(0, n - visible(String(s)))) + String(s);
const day = (s: unknown) => new Date(num(s) * 1000).toISOString().slice(0, 10);
const when = (s: unknown) => new Date(num(s) * 1000).toISOString().slice(0, 16).replace("T", " ");
const size = (b: number) =>
  b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`;

function section(title: string): void {
  console.log(`\n${bold(cyan(title))} ${dim("─".repeat(Math.max(0, WIDTH - title.length - 1)))}`);
}

function bar(value: number, max: number, width: number, paintBar = green): string {
  if (!max) return "";
  const cells = (value / max) * width;
  const full = Math.floor(cells);
  const part = " ▏▎▍▌▋▊▉"[Math.round((cells - full) * 7)]!;
  return paintBar("█".repeat(full) + (full < width && value ? part.trim() : ""));
}

function bars(items: { label: string; value: number; note?: string }[], paintBar = green): void {
  const max = Math.max(...items.map((i) => i.value), 0);
  const labelWidth = Math.max(...items.map((i) => visible(i.label)), 4);
  const noteWidth = Math.max(0, ...items.map((i) => (i.note ? i.note.length + 1 : 0)));
  const width = Math.max(8, WIDTH - labelWidth - noteWidth - 10);
  for (const i of items)
    console.log(`  ${pad(i.label, labelWidth)} ${padStart(i.value, 5)} ${bar(i.value, max, width, paintBar)}${i.note ? ` ${dim(i.note)}` : ""}`);
}

function tiles(items: [string, string | number][]): void {
  const w = 14;
  const perLine = Math.max(1, Math.floor(WIDTH / (w + 2)));
  for (let i = 0; i < items.length; i += perLine) {
    const group = items.slice(i, i + perLine);
    console.log("  " + group.map(([, v]) => pad(bold(yellow(v)), w)).join("  "));
    console.log("  " + group.map(([k]) => pad(dim(k), w)).join("  "));
  }
}

async function discordInstallCount(): Promise<number | undefined> {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return undefined;
  try {
    const app = (await (await request("/applications/@me", {}, token)).json()) as { approximate_user_install_count?: number };
    return app.approximate_user_install_count;
  } catch {
    return undefined;
  }
}

const t = one(`SELECT COUNT(*) uses, COUNT(DISTINCT user_id) users, SUM(attachments) files, SUM(images) images,
  SUM(videos) videos, SUM(attachment_bytes) bytes, SUM(forwarded) forwarded, SUM(own_message) own,
  SUM(edited) edited, SUM(webhook) webhook, MIN(at) first, MAX(at) last FROM uses`);
const ins = one(`SELECT SUM(event = 'added') added, SUM(event = 'removed') removed, COUNT(DISTINCT user_id) people FROM installs`);
const current = rows(`SELECT i.user_id, i.username, i.event, i.at FROM installs i
  WHERE i.at = (SELECT MAX(at) FROM installs j WHERE j.user_id = i.user_id) ORDER BY i.at DESC`);
const installed = current.filter((r) => r.event === "added").length;
const discordCount = await discordInstallCount();

console.log(`\n${bold("Message Prover stats")}  ${dim(`${statsPath()}  ${when(Date.now() / 1000)} UTC`)}`);

section("Overview");
tiles([
  ["uses", num(t.uses)],
  ["people", num(t.users)],
  ["files", num(t.files)],
  ["images", num(t.images)],
  ["videos", num(t.videos)],
  ["file size", size(num(t.bytes))],
  ["installed now", discordCount ?? installed],
  ["adds seen", num(ins.added)],
  ["removals seen", num(ins.removed)],
]);
if (num(t.uses)) console.log(dim(`\n  First use ${when(t.first)}, last use ${when(t.last)} UTC`));
if (discordCount !== undefined) console.log(dim(`  Installed now is Discord's approximate count; adds and removals are counted since tracking began`));

if (num(t.uses)) {
  section("Uses per day (UTC)");
  const days = rows("SELECT date(at, 'unixepoch') d, COUNT(*) n, COUNT(DISTINCT user_id) p FROM uses GROUP BY d ORDER BY d DESC LIMIT 30").reverse();
  bars(days.map((r) => ({ label: String(r.d), value: num(r.n), note: `${r.p} ${num(r.p) === 1 ? "person" : "people"}` })));

  section("Hour of day (UTC)");
  const hours = new Map(rows("SELECT CAST(strftime('%H', at, 'unixepoch') AS INTEGER) h, COUNT(*) n FROM uses GROUP BY h").map((r) => [num(r.h), num(r.n)]));
  const max = Math.max(...hours.values());
  const levels = " ▁▂▃▄▅▆▇█";
  console.log("  " + Array.from({ length: 24 }, (_, h) => magenta(levels[Math.round(((hours.get(h) ?? 0) / max) * 8)]!.repeat(2))).join(" "));
  console.log("  " + dim(Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0")).join(" ")));

  section("People");
  const people = rows(`SELECT user_id, (SELECT username FROM uses u2 WHERE u2.user_id = u.user_id ORDER BY at DESC LIMIT 1) name,
    COUNT(*) n, SUM(attachments) files, SUM(images) images, MIN(at) first, MAX(at) last FROM uses u GROUP BY user_id ORDER BY n DESC`);
  bars(people.map((r) => ({
    label: String(r.name),
    value: num(r.n),
    note: `${r.files} files, ${r.images} images, ${day(r.first)} to ${day(r.last)}, ${r.user_id}`,
  })), cyan);

  section("Where");
  const where = ["server", "DM with the bot", "other DM or group"];
  bars(rows("SELECT context, COUNT(*) n FROM uses GROUP BY context ORDER BY n DESC")
    .map((r) => ({ label: r.context === null ? "unknown" : where[num(r.context)] ?? String(r.context), value: num(r.n) })), yellow);

  section("Messages");
  const files = one("SELECT SUM(attachments > 0) withFiles, SUM(images > 0) withImages, SUM(attachments = 0) none, MAX(attachments) most, AVG(content_length) avgLen FROM uses");
  bars([
    { label: "with files", value: num(files.withFiles) },
    { label: "with images", value: num(files.withImages) },
    { label: "text only", value: num(files.none) },
    { label: "forwarded", value: num(t.forwarded) },
    { label: "edited", value: num(t.edited) },
    { label: "webhook", value: num(t.webhook) },
    { label: "own message", value: num(t.own) },
  ], magenta);
  console.log(dim(`  Most files on one message ${num(files.most)}, average text length ${Math.round(num(files.avgLen))} characters`));

  section("Delivery");
  const names: Record<string, string> = { instant: "file at once", delayed: "file after 15 min", no_dm: "DM failed", busy: "too busy", recovered: "recovered" };
  bars(rows("SELECT delivery, COUNT(*) n FROM uses GROUP BY delivery ORDER BY n DESC")
    .map((r) => ({ label: names[String(r.delivery)] ?? String(r.delivery), value: num(r.n) })),
    (s) => green(s));
}

section("Installs");
if (!current.length) console.log(dim("  None seen yet. Adds and removals are stored from now on."));
for (const r of current.slice(0, 25)) {
  const mark = r.event === "added" ? green("● installed") : red("○ removed  ");
  console.log(`  ${mark}  ${pad(String(r.username), 24)} ${dim(`${r.user_id}  ${when(r.at)}`)}`);
}
if (current.length > 25) console.log(dim(`  and ${current.length - 25} more`));
const recent = rows("SELECT username, event, at FROM installs ORDER BY at DESC LIMIT 10");
if (recent.length) {
  console.log(dim("\n  Latest events"));
  for (const r of recent) console.log(`  ${dim(when(r.at))}  ${r.event === "added" ? green("+") : red("−")} ${r.username}`);
}
console.log();
