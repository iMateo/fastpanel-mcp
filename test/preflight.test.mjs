// F4: the remote symlink preflight scripts, executed locally with /bin/sh against a temp tree
// that mimics /var/www/<user>/data/www/<site> with tenant-planted symlinks.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync, readFileSync,
  existsSync, statSync, lstatSync, readdirSync, chmodSync, linkSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import {
  buildDeployInstallScript,
  buildDirPrepScript,
  buildFilePutScript,
  buildOwnershipFixScript,
  PREFLIGHT_EXIT,
} from "../dist/guards.js";

const owner = userInfo().username; // chown to ourselves is permitted without root
let tmp, base, root, outside, victim, other;

const run = (script, input) => spawnSync("sh", ["-c", script], { input: input ?? "", encoding: "utf8" });

beforeEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "fpmcp-pf-")));
  base = path.join(tmp, "www");
  root = path.join(base, "u1", "data", "www", "site.test");
  other = path.join(base, "u2", "data", "www", "other.test");
  outside = path.join(tmp, "outside");
  victim = path.join(outside, "victim");
  mkdirSync(root, { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(victim, "ORIGINAL");
  chmodSync(victim, 0o600);
});
after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

const filePut = (rel, extra = {}) => {
  const full = path.join(root, rel);
  const parent = path.dirname(full);
  const slash = rel.indexOf("/");
  return buildFilePutScript({
    base, root, dest: parent, owner, name: path.basename(full), tmpName: ".fastpanel-mcp-test.tmp",
    chownTarget: slash >= 0 ? path.join(root, rel.slice(0, slash)) : null, ...extra,
  });
};

test("dir prep: normal destination is created (755) and passes", () => {
  const r = run(buildDirPrepScript({ base, root, dest: path.join(root, "public", "assets") }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(statSync(path.join(root, "public", "assets")).mode & 0o777, 0o755);
});

test("dir prep: refuses a destination that goes through uploads -> outside", () => {
  symlinkSync(outside, path.join(root, "uploads"));
  const r = run(buildDirPrepScript({ base, root, dest: path.join(root, "uploads", "x") }));
  assert.equal(r.status, PREFLIGHT_EXIT, r.stderr);
  assert.match(r.stderr, /outside the web root/);
  assert.ok(!existsSync(path.join(outside, "x")), "mkdir happened through the symlink");
});

test("dir prep: refuses a web root that is itself a symlink to another tenant's site", () => {
  rmSync(root, { recursive: true });
  symlinkSync(other, root);
  const r = run(buildDirPrepScript({ base, root, dest: root }));
  assert.equal(r.status, PREFLIGHT_EXIT, r.stderr);
  assert.match(r.stderr, /symlink between the web base and the web root/);
});

test("dir prep: refuses when the web root is missing", () => {
  rmSync(root, { recursive: true });
  const r = run(buildDirPrepScript({ base, root, dest: root }));
  assert.equal(r.status, PREFLIGHT_EXIT);
  assert.match(r.stderr, /does not exist/);
});

test("file put: writes content 0644, leaves no temp file", () => {
  const r = run(filePut("assets/robots.txt"), "User-agent: *\n");
  assert.equal(r.status, 0, r.stderr);
  const f = path.join(root, "assets", "robots.txt");
  assert.equal(readFileSync(f, "utf8"), "User-agent: *\n");
  assert.equal(statSync(f).mode & 0o777, 0o644);
  assert.equal(statSync(path.join(root, "assets")).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(path.join(root, "assets")), ["robots.txt"]);
});

test("file put: refuses index.html -> outside/victim; victim untouched", () => {
  symlinkSync(victim, path.join(root, "index.html"));
  const r = run(filePut("index.html"), "PWNED");
  assert.equal(r.status, PREFLIGHT_EXIT, r.stderr);
  assert.match(r.stderr, /is a symlink/);
  assert.equal(readFileSync(victim, "utf8"), "ORIGINAL");
  assert.equal(statSync(victim).mode & 0o777, 0o600);
  assert.ok(lstatSync(path.join(root, "index.html")).isSymbolicLink());
});

test("file put: refuses uploads -> outside; nothing written outside", () => {
  symlinkSync(outside, path.join(root, "uploads"));
  const r = run(filePut("uploads/shell.php"), "<?php");
  assert.equal(r.status, PREFLIGHT_EXIT, r.stderr);
  assert.deepEqual(readdirSync(outside), ["victim"]);
});

test("file put: refuses a dangling symlink at the target name", () => {
  symlinkSync(path.join(outside, "new-file"), path.join(root, "x.html"));
  const r = run(filePut("x.html"), "data");
  assert.equal(r.status, PREFLIGHT_EXIT, r.stderr);
  assert.ok(!existsSync(path.join(outside, "new-file")));
});

test("file put: refuses a directory at the target name", () => {
  mkdirSync(path.join(root, "dir.html"));
  const r = run(filePut("dir.html"), "data");
  assert.equal(r.status, PREFLIGHT_EXIT);
  assert.match(r.stderr, /not a regular file/);
});

test("file put: overwriting a hardlink replaces the entry instead of writing through it", () => {
  linkSync(victim, path.join(root, "hl.txt"));
  const r = run(filePut("hl.txt"), "NEW");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(path.join(root, "hl.txt"), "utf8"), "NEW");
  assert.equal(readFileSync(victim, "utf8"), "ORIGINAL");
});

test("file put: refuses if the temp name already exists (O_EXCL) and does not delete it", () => {
  symlinkSync(victim, path.join(root, ".fastpanel-mcp-test.tmp"));
  const r = run(filePut("a.txt"), "data");
  assert.equal(r.status, PREFLIGHT_EXIT, r.stderr);
  assert.equal(readFileSync(victim, "utf8"), "ORIGINAL");
  assert.ok(lstatSync(path.join(root, ".fastpanel-mcp-test.tmp")).isSymbolicLink());
});

test("ownership fix: does not chmod/chown through a planted symlink", () => {
  const dest = path.join(root, "public");
  mkdirSync(dest);
  writeFileSync(path.join(dest, "a.html"), "x");
  chmodSync(path.join(dest, "a.html"), 0o600);
  symlinkSync(victim, path.join(dest, "link"));
  const r = run(buildOwnershipFixScript({ base, root, dest, owner, chownTarget: dest }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(statSync(path.join(dest, "a.html")).mode & 0o777, 0o644);
  assert.equal(statSync(victim).mode & 0o777, 0o600, "victim mode changed through symlink");
});

test("ownership fix: refuses when dest was swapped for a symlink after upload", () => {
  symlinkSync(outside, path.join(root, "public"));
  const r = run(buildOwnershipFixScript({ base, root, dest: path.join(root, "public"), owner, chownTarget: path.join(root, "public") }));
  assert.equal(r.status, PREFLIGHT_EXIT);
  assert.equal(statSync(victim).mode & 0o777, 0o600);
});

test("deploy install: replaces a planted dir symlink with a real dir; outside untouched", () => {
  const src = path.join(tmp, "src");
  mkdirSync(path.join(src, "assets"), { recursive: true });
  writeFileSync(path.join(src, "assets", "app.js"), "js");
  writeFileSync(path.join(src, "index.html"), "home");
  symlinkSync(outside, path.join(root, "assets"));
  const script = buildDeployInstallScript({ base, root, dest: root, owner, srcDirExpr: JSON.stringify(src) });
  const r = run(script);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(outside), ["victim"], "tar wrote through the symlink");
  assert.ok(lstatSync(path.join(root, "assets")).isDirectory());
  assert.equal(readFileSync(path.join(root, "assets", "app.js"), "utf8"), "js");
});

test("deploy install: refuses a destination subdir that is a symlink out of the root", () => {
  const src = path.join(tmp, "src");
  mkdirSync(src);
  writeFileSync(path.join(src, "f"), "x");
  symlinkSync(outside, path.join(root, "pub"));
  const script = buildDeployInstallScript({ base, root, dest: path.join(root, "pub"), owner, srcDirExpr: JSON.stringify(src) });
  const r = run(script);
  assert.equal(r.status, PREFLIGHT_EXIT, r.stderr);
  assert.deepEqual(readdirSync(outside), ["victim"]);
});

test("builders refuse dest outside root (programming error guard)", () => {
  assert.throws(() => buildDirPrepScript({ base, root, dest: "/etc" }));
  assert.throws(() => buildDirPrepScript({ base, root: "/etc/x", dest: "/etc/x" }));
});
