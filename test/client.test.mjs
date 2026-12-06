// REST transport: a panel that closes connections after serving them must not make the next
// request fail with "other side closed" (undici keep-alive reuse). Localhost only.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { FastPanelClient, FastPanelWriteDisabledError } from "../dist/client.js";

const config = (port, writeToken = "w") => ({
  baseUrl: `http://127.0.0.1:${port}`,
  readToken: "r",
  writeToken,
  insecureTls: false,
  caPem: null,
  caFile: null,
  timeoutMs: 5000,
  ssh: null,
  passwordStore: null,
  webBase: "/var/www",
  uploadRoots: [],
});

/**
 * A server that answers with `connection: keep-alive` but kills any connection that has
 * already served a request as soon as the next request arrives on it — what the panel
 * effectively does. A client that reuses connections fails on the 2nd request.
 */
async function closingServer() {
  const seen = { requests: 0, connectionHeaders: [], sockets: new Set() };
  const server = http.createServer((req, res) => {
    const sock = req.socket;
    seen.sockets.add(sock);
    if (sock.served) {
      sock.destroy();
      return;
    }
    sock.served = true;
    seen.requests++;
    seen.connectionHeaders.push(req.headers.connection);
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive", "keep-alive": "timeout=60" });
      res.end(JSON.stringify({ ok: true, method: req.method, n: seen.requests, body: body ? JSON.parse(body) : null }));
    });
  });
  server.keepAliveTimeout = 60_000;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port, seen };
}

test("sequential POSTs all succeed against a server that closes served connections", async () => {
  const { server, port, seen } = await closingServer();
  const client = new FastPanelClient(config(port));
  try {
    for (let i = 1; i <= 6; i++) {
      const r = await client.post("/api/x", { i });
      assert.equal(r.ok, true);
      assert.deepEqual(r.body, { i });
    }
    for (let i = 0; i < 3; i++) assert.equal((await client.get("/api/y")).ok, true);
    assert.equal(seen.requests, 9);
    assert.ok(seen.connectionHeaders.every((h) => h === "close"), seen.connectionHeaders.join(","));
  } finally {
    await client.close();
    for (const s of seen.sockets) s.destroy();
    await new Promise((r) => server.close(r));
  }
});

test("writes still fail closed without a write token (no request sent)", async () => {
  const { server, port, seen } = await closingServer();
  const client = new FastPanelClient(config(port, null));
  try {
    await assert.rejects(client.post("/api/x", {}), FastPanelWriteDisabledError);
    assert.equal(seen.requests, 0);
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
  }
});
