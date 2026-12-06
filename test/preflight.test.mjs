// F4: the remote symlink preflight scripts, executed locally with /bin/sh against a temp tree
// that mimics /var/www/<user>/data/www/<site> with tenant-planted symlinks.
// The scripts target the Linux panel host and need GNU coreutils (realpath -e/-m, touch -d @N,
// mv -T, dd conv=excl) plus chown to `<user>:<user>`. Hosts without them (macOS: BSD realpath has
// no -e, the primary group is `staff`) skip these tests instead of failing.
import { test as nodeTest, beforeEach, after } from "node:test";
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
  parsePrepOutput,
  PREFLIGHT_EXIT,
} from "../dist/guards.js";

const owner = userInfo().username; // chown to ourselves is permitted without root

// Capability probe: exactly the host features the scripts rely on.
const probe = spawnSync(
  "sh",
  [
    "-c",
    'd=$(mktemp -d) && realpath -e -- "$d" >/dev/null && realpath -m -- "$d/x/y" >/dev/null && ' +
      'touch -d "@$(( $(date +%s) - 1 ))" -- "$d/t" && mv -f -T -- "$d/t" "$d/u" && ' +
      'printf x | dd of="$d/v" conv=excl status=none && chown -h -- "$1:$1" "$d/u" && ' +
      'command -v rsync >/dev/null; s=$?; rm -rf -- "$d"; exit $s',
    "probe",
    owner,
  ],
  { encoding: "utf8" },
);
const SKIP =
  probe.status === 0
    ? false
    : "host lacks GNU coreutils (realpath -e/-m, touch -d @N, mv -T, dd conv=excl), rsync, or chown to " +
      `'${owner}:${owner}' — e.g. macOS. These scripts run on the Linux panel host; run this suite on Linux.`;
const test = (name, fn) => nodeTest(name, { skip: SKIP }, fn);

let tmp, base, root, outside, victim, other, fakebin, chownLog;

// A `chown` wrapper first in PATH logs every operand so tests can assert WHAT was chowned
// (chown to ourselves is a no-op on ownership), then runs the real chown.
const realChown = spawnSync("sh", ["-c", "command -v chown"], { encoding: "utf8" }).stdout.trim();
const run = (script, input) =>
  spawnSync("sh", ["-c", script], {
    input: input ?? "",
    encoding: "utf8",
    env: { ...process.env, PATH: `${fakebin}:${process.env.PATH}`, FP_CHOWN_LOG: chownLog },
  });
const chowned = () => (existsSync(chownLog) ? readFileSync(chownLog, "utf8").split("\n").filter(Boolean) : []);
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Pre-existing tenant files must be older than the (backdated, 1-2 s) change marker.
const ageTree = () => sleepMs(2100);
const mode = (p) => statSync(p).mode & 0o777;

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
  fakebin = path.join(tmp, "fakebin");
  chownLog = path.join(tmp, "chown.log");
  mkdirSync(fakebin);
  writeFileSync(
    path.join(fakebin, "chown"),
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "$FP_CHOWN_LOG"; done\nexec ${realChown} "$@"\n`,
  );
  chmodSync(path.join(fakebin, "chown"), 0o755);
});
after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

const filePut = (rel, extra = {}) => {
  const full = path.join(root, rel);
  const parent = path.dirname(full);
  return buildFilePutScript({
    base, root, dest: parent, owner, name: path.basename(full), tmpName: ".fastpanel-mcp-test.tmp", ...extra,
  });
};

/** Run the upload prep script and parse its marker/new-dir report like the tool does. */
const prep = (dest) => {
  const r = run(buildDirPrepScript({ base, root, dest }));
  assert.equal(r.status, 0, r.stderr);
  return parsePrepOutput(r.stdout, root, dest);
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
  const { marker, newDirs } = prep(dest);
  writeFileSync(path.join(dest, "a.html"), "x");
  chmodSync(path.join(dest, "a.html"), 0o600);
  symlinkSync(victim, path.join(dest, "link"));
  const r = run(buildOwnershipFixScript({ base, root, dest, owner, marker, newDirs }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(mode(path.join(dest, "a.html")), 0o644);
  assert.equal(mode(victim), 0o600, "victim mode changed through symlink");
  assert.ok(!existsSync(marker), "change marker not removed");
});

test("ownership fix: refuses when dest was swapped for a symlink after upload", () => {
  const dest = path.join(root, "public");
  const { marker, newDirs } = prep(dest);
  rmSync(dest, { recursive: true });
  symlinkSync(outside, dest);
  const r = run(buildOwnershipFixScript({ base, root, dest, owner, marker, newDirs }));
  assert.equal(r.status, PREFLIGHT_EXIT);
  assert.equal(mode(victim), 0o600);
  assert.ok(!existsSync(marker), "change marker not removed on refusal");
});

test("upload: only what the transfer wrote is normalised; tenant's 600/750 files keep mode and owner", () => {
  const dest = path.join(root, "pub");
  mkdirSync(path.join(dest, "private"), { recursive: true });
  writeFileSync(path.join(dest, "secret.env"), "TOKEN=x");
  chmodSync(path.join(dest, "secret.env"), 0o600);
  writeFileSync(path.join(dest, "run.sh"), "#!/bin/sh");
  chmodSync(path.join(dest, "run.sh"), 0o750);
  writeFileSync(path.join(dest, "private", "data.txt"), "d");
  chmodSync(path.join(dest, "private"), 0o750);
  writeFileSync(path.join(dest, "same.txt"), "unchanged");
  chmodSync(path.join(dest, "same.txt"), 0o640);
  ageTree();

  // Local source with restrictive modes (old macOS rsync can't --chmod them away).
  const src = path.join(tmp, "src");
  mkdirSync(path.join(src, "assets"), { recursive: true });
  writeFileSync(path.join(src, "new.html"), "<h1>new</h1>");
  chmodSync(path.join(src, "new.html"), 0o600);
  writeFileSync(path.join(src, "assets", "app.js"), "js");
  chmodSync(path.join(src, "assets", "app.js"), 0o600);
  chmodSync(path.join(src, "assets"), 0o700);

  const { marker, newDirs } = prep(dest);
  assert.deepEqual(newDirs, []);
  // The real transfer: rsync -a keeps the source mtimes (-t), so selection must be by ctime.
  const rs = spawnSync("rsync", ["-a", "--", src + "/new.html", src + "/assets", dest + "/"], { encoding: "utf8" });
  assert.equal(rs.status, 0, rs.stderr);
  const r = run(buildOwnershipFixScript({ base, root, dest, owner, marker, newDirs }));
  assert.equal(r.status, 0, r.stderr);

  assert.equal(mode(path.join(dest, "new.html")), 0o644);
  assert.equal(mode(path.join(dest, "assets")), 0o755);
  assert.equal(mode(path.join(dest, "assets", "app.js")), 0o644);
  assert.equal(mode(path.join(dest, "secret.env")), 0o600, "pre-existing secret.env was re-moded");
  assert.equal(mode(path.join(dest, "run.sh")), 0o750, "pre-existing run.sh was re-moded");
  assert.equal(mode(path.join(dest, "private")), 0o750, "pre-existing dir was re-moded");
  assert.equal(mode(path.join(dest, "same.txt")), 0o640);
  const c = chowned();
  for (const f of ["new.html", "assets", path.join("assets", "app.js")]) {
    assert.ok(c.includes(path.join(dest, f)), `${f} not chowned: ${c.join(" ")}`);
  }
  for (const f of ["secret.env", "run.sh", "private", path.join("private", "data.txt"), "same.txt"]) {
    assert.ok(!c.includes(path.join(dest, f)), `pre-existing ${f} was chowned`);
  }
  assert.ok(!existsSync(marker), "change marker not removed");
});

test("upload: nested new dest_subpath chowns every dir it created, not pre-existing ones", () => {
  mkdirSync(path.join(root, "a"));
  writeFileSync(path.join(root, "a", "keep.txt"), "k");
  chmodSync(path.join(root, "a", "keep.txt"), 0o600);
  ageTree();
  const dest = path.join(root, "a", "b", "c");
  const { marker, newDirs } = prep(dest);
  assert.deepEqual(newDirs, ["a/b", "a/b/c"]);
  writeFileSync(path.join(dest, "f.txt"), "f");
  const r = run(buildOwnershipFixScript({ base, root, dest, owner, marker, newDirs }));
  assert.equal(r.status, 0, r.stderr);
  const c = chowned();
  assert.ok(c.includes(path.join(root, "a", "b")), c.join(" "));
  assert.ok(c.includes(dest));
  assert.ok(c.includes(path.join(dest, "f.txt")));
  assert.ok(!c.includes(path.join(root, "a")), "pre-existing intermediate dir was chowned");
  assert.ok(!c.includes(path.join(root, "a", "keep.txt")));
  assert.equal(mode(path.join(root, "a", "b")), 0o755);
  assert.equal(mode(path.join(root, "a", "keep.txt")), 0o600);
});

nodeTest("upload: prep output with a forged marker or foreign new dir is rejected", () => {
  const dest = path.join(root, "a", "b");
  assert.throws(() => parsePrepOutput("FP_MARK=/etc/passwd\nFP_NEW=\n", root, dest), /change marker/);
  assert.throws(() => parsePrepOutput("FP_NEW=a\n", root, dest), /change marker/);
  assert.throws(
    () => parsePrepOutput("FP_MARK=/tmp/fastpanel-mcp-mark.abc123\nFP_NEW= a ../x\n", root, dest),
    /unexpected new directory/,
  );
  assert.deepEqual(parsePrepOutput("FP_MARK=/tmp/fastpanel-mcp-mark.abc123\nFP_NEW= a a/b\n", root, dest), {
    marker: "/tmp/fastpanel-mcp-mark.abc123",
    newDirs: ["a", "a/b"],
  });
  assert.throws(() =>
    buildOwnershipFixScript({ base, root, dest, owner, marker: "/tmp/fastpanel-mcp-mark.x", newDirs: ["etc"] }),
  );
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

test("deploy install: nested dest_subpath — the intermediate dir it created is chowned too", () => {
  const src = path.join(tmp, "src");
  mkdirSync(src);
  writeFileSync(path.join(src, "index.html"), "home");
  const dest = path.join(root, "a", "b");
  const r = run(buildDeployInstallScript({ base, root, dest, owner, srcDirExpr: JSON.stringify(src) }));
  assert.equal(r.status, 0, r.stderr);
  const c = chowned();
  assert.ok(c.includes(path.join(root, "a")), `intermediate dir 'a' left un-chowned: ${c.join(" ")}`);
  assert.ok(c.includes(dest));
  assert.ok(c.includes(path.join(dest, "index.html")));
  assert.equal(mode(path.join(root, "a")), 0o755);
});

test("deploy install: pre-existing files it did not write are not chowned; no marker left behind", () => {
  writeFileSync(path.join(root, "secret.env"), "TOKEN=x");
  chmodSync(path.join(root, "secret.env"), 0o600);
  ageTree();
  const src = path.join(tmp, "src");
  mkdirSync(src);
  writeFileSync(path.join(src, "index.html"), "home");
  const markDir = path.join(tmp, "mark");
  mkdirSync(markDir);
  const r = run(
    buildDeployInstallScript({ base, root, dest: root, owner, srcDirExpr: JSON.stringify(src), markerDirExpr: JSON.stringify(markDir) }),
  );
  assert.equal(r.status, 0, r.stderr);
  const c = chowned();
  assert.ok(c.includes(path.join(root, "index.html")), c.join(" "));
  assert.ok(!c.includes(path.join(root, "secret.env")), "pre-existing file was chowned");
  assert.equal(mode(path.join(root, "secret.env")), 0o600);
  assert.deepEqual(readdirSync(markDir), []);
});

test("file put: nested new path chowns only the dirs it created", () => {
  mkdirSync(path.join(root, "a"));
  writeFileSync(path.join(root, "a", "keep.txt"), "k");
  const r = run(filePut("a/b/robots.txt"), "x");
  assert.equal(r.status, 0, r.stderr);
  const c = chowned();
  assert.ok(c.includes(path.join(root, "a", "b")), c.join(" "));
  assert.ok(!c.includes(path.join(root, "a")), "pre-existing dir was chowned");
  assert.ok(!c.includes(path.join(root, "a", "keep.txt")));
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

nodeTest("builders refuse dest outside root (programming error guard)", () => {
  assert.throws(() => buildDirPrepScript({ base, root, dest: "/etc" }));
  assert.throws(() => buildDirPrepScript({ base, root: "/etc/x", dest: "/etc/x" }));
});
