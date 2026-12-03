import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { downloadFile } from "../src/discord.ts";

const server = createServer((req, res) => {
  if (req.url === "/missing") return void res.writeHead(404).end();
  res.end(Buffer.alloc(100_000, 7));
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => void server.close());

test("downloads a file up to the size limit", async () => {
  const data = await downloadFile(`${base}/file`, 100_000);
  assert.equal(data.length, 100_000);
  assert.equal(data[99_999], 7);
});

test("refuses a file larger than the limit", async () => {
  await assert.rejects(downloadFile(`${base}/file`, 99_999), /larger than 99999 bytes/);
});

test("refuses an error response", async () => {
  await assert.rejects(downloadFile(`${base}/missing`, 10), /404/);
});
