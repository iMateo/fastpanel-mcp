// Tool handlers driven with fake server/client/ssh objects (no network, no real ssh).
// Covers: SSH-backed write tools fail closed without FASTPANEL_WRITE_TOKEN; site_update /
// site_ssl_update preserve manual_changes; site_update confines index_dir to the owner's home.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { registerTools } from "../dist/tools.js";

const ROOT = "/var/www/u1/data/www/site.test";

function harness({ writeToken = true, site = {} } = {}) {
  const handlers = {};
  const schemas = {};
  const server = {
    tool(name, ...rest) {
      handlers[name] = rest.at(-1);
      schemas[name] = rest.find((x) => x && typeof x === "object" && Object.values(x).some((v) => v instanceof z.ZodType));
    },
  };
  const calls = { ssh: [], put: [] };
  const siteData = {
    index_dir: ROOT,
    owner: { username: "u1" },
    manual_changes: true,
    index_page: "index.php index.html",
    certificate: { id: 5 },
    https_redirect: true,
    ...site,
  };
  const client = {
    hasWriteToken: writeToken,
    async get(p) {
      if (p === "/api/databases") return { data: [{ id: 7, name: "db1", server: { local: true, type: "mysql" } }] };
      return { data: siteData };
    },
    async put(p, body) {
      calls.put.push([p, body]);
      return { ok: true };
    },
  };
  const ok = async (...a) => {
    calls.ssh.push(a);
    return { code: 0, stdout: "", stderr: "" };
  };
  const ssh = { enabled: true, exec: ok, upload: ok, execWithInput: ok };
  registerTools(server, client, ssh, {}, { webBase: "/var/www", uploadRoots: [] });
  // Apply the zod schema like the MCP SDK does (defaults for confirm/dry_run etc.).
  const call = async (name, args) => handlers[name](z.object(schemas[name]).parse(args));
  return { call, calls };
}

const text = (r) => r.content[0].text;

let tmp, localDir;
before(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "fpmcp-tools-")));
  localDir = path.join(tmp, "build");
  mkdirSync(localDir);
  writeFileSync(path.join(localDir, "index.html"), "hi");
});
after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

const sshWrites = () => [
  ["database_dump", { database_id: 7 }],
  ["database_import", { database_id: 7, source_path: "/root/fastpanel-mcp-dumps/db1.sql" }],
  ["site_files_upload", { site_id: 1, local_path: localDir + "/" }],
  ["site_files_deploy", { site_id: 1, source: "https://example.invalid/repo.git" }],
  ["site_file_put", { site_id: 1, rel_path: "robots.txt", content: "User-agent: *" }],
];

test("SSH-backed write tools fail closed without FASTPANEL_WRITE_TOKEN (no ssh call)", async () => {
  for (const [name, args] of sshWrites()) {
    const { call, calls } = harness({ writeToken: false });
    const r = await call(name, { ...args, confirm: true });
    assert.equal(r.isError, true, `${name} executed without a write token`);
    assert.match(text(r), /FASTPANEL_WRITE_TOKEN is not set/, name);
    assert.deepEqual(calls.ssh, [], `${name} reached ssh`);
  }
});

test("SSH-backed write tools: dry_run preview still works without the token; executes with it", async () => {
  for (const [name, args] of sshWrites()) {
    const dry = harness({ writeToken: false });
    const r = await dry.call(name, { ...args, dry_run: true });
    assert.notEqual(r.isError, true, `${name} dry_run: ${text(r)}`);
    assert.equal(JSON.parse(text(r)).dry_run, true);
    assert.deepEqual(dry.calls.ssh, []);

    const live = harness({ writeToken: true });
    await live.call(name, { ...args, confirm: true });
    assert.ok(live.calls.ssh.length > 0, `${name} did not reach ssh with a write token`);
  }
});

test("site_ssl_update keeps the site's current manual_changes unless passed explicitly", async () => {
  const h = harness({ site: { manual_changes: true } });
  const dry = JSON.parse(text(await h.call("site_ssl_update", { site_id: 1, certificate_id: 9, dry_run: true })));
  assert.equal(dry.payload.manual_changes, true, "manual_changes not shown/preserved in the preview");
  await h.call("site_ssl_update", { site_id: 1, certificate_id: 9, confirm: true });
  assert.equal(h.calls.put[0][1].manual_changes, true);
  await h.call("site_ssl_update", { site_id: 1, certificate_id: 9, manual_changes: false, confirm: true });
  assert.equal(h.calls.put[1][1].manual_changes, false, "explicit value ignored");

  const h2 = harness({ site: { manual_changes: false } });
  await h2.call("site_ssl_update", { site_id: 1, certificate_id: null, confirm: true });
  assert.equal(h2.calls.put[0][1].manual_changes, false);

  // Panel does not report the field: refuse rather than guess false.
  const h3 = harness({ site: { manual_changes: undefined } });
  const r = await h3.call("site_ssl_update", { site_id: 1, certificate_id: 9, confirm: true });
  assert.equal(r.isError, true);
  assert.match(text(r), /did not report manual_changes/);
  assert.deepEqual(h3.calls.put, []);
});

test("site_update keeps manual_changes and shows it in the preview", async () => {
  const h = harness({ site: { manual_changes: true } });
  const dry = JSON.parse(text(await h.call("site_update", { site_id: 1, framework: "laravel", dry_run: true })));
  assert.equal(dry.payload.manual_changes, true);
  await h.call("site_update", { site_id: 1, framework: "laravel", confirm: true });
  assert.equal(h.calls.put[0][1].manual_changes, true, "site_update flipped a manual-mode site to manual_changes:false");
  assert.equal(h.calls.put[0][1].index_dir, `${ROOT}/public`);
  await h.call("site_update", { site_id: 1, index_page: "index.html", framework: "laravel", manual_changes: false, confirm: true });
  assert.equal(h.calls.put[1][1].manual_changes, false);
});

test("site_backend_update resolves manual_changes: explicit > main_backend > site > false", async () => {
  const be = (extra) => ({ id: 42, type: "php", handler: "php_fpm", handler_version: "83", ...extra });
  const preview = async (site, args = {}) => {
    const h = harness({ site });
    const r = await h.call("site_backend_update", { site_id: 1, dry_run: true, ...args });
    assert.notEqual(r.isError, true, text(r));
    const p = JSON.parse(text(r)).payload;
    await h.call("site_backend_update", { site_id: 1, confirm: true, ...args });
    assert.equal(h.calls.put[0][0], "/api/sites/backend/42");
    assert.equal(h.calls.put[0][1].manual_changes, p.manual_changes, "preview and sent value differ");
    assert.ok(!("manual_changes_source" in h.calls.put[0][1]), "source leaked into the payload");
    return p;
  };
  let p = await preview({ manual_changes: false, main_backend: be({ manual_changes: true }) });
  assert.equal(p.manual_changes, true);
  assert.match(p.manual_changes_source, /main_backend/);
  p = await preview({ manual_changes: true, main_backend: be({}) });
  assert.equal(p.manual_changes, true);
  assert.match(p.manual_changes_source, /current site manual_changes/);
  p = await preview({ manual_changes: undefined, main_backend: be({}) });
  assert.equal(p.manual_changes, false);
  assert.match(p.manual_changes_source, /default false/);
  p = await preview({ manual_changes: true, main_backend: be({ manual_changes: true }) }, { manual_changes: false });
  assert.equal(p.manual_changes, false);
  assert.match(p.manual_changes_source, /explicit/);
});

test("site_update refuses an index_dir in another tenant's home", async () => {
  const h = harness();
  for (const dir of ["/var/www/u2/data/www/other.test", "/var/www/u10/data/www/x", "/var/www/u1"]) {
    const r = await h.call("site_update", { site_id: 1, index_dir: dir, dry_run: true });
    assert.equal(r.isError, true, dir);
    assert.match(text(r), /site owner's home \/var\/www\/u1\//, dir);
  }
  const ok = await h.call("site_update", { site_id: 1, index_dir: "/var/www/u1/data/www/site.test/web", dry_run: true });
  assert.notEqual(ok.isError, true, text(ok));
  // An invalid owner name from the panel fails closed.
  const bad = harness({ site: { owner: { username: ".." } } });
  const r = await bad.call("site_update", { site_id: 1, index_dir: "/var/www/u1/data/www/x", dry_run: true });
  assert.equal(r.isError, true);
});
