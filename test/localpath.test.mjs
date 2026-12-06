import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkLocalPathPolicy,
  denyList,
  isWithin,
  parseUploadRoots,
  prepareLocalUpload,
  resolveLocalArg,
} from "../dist/localpath.js";

let tmp, home, proj;
before(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "fpmcp-lp-")));
  home = path.join(tmp, "home");
  proj = path.join(home, "proj");
  mkdirSync(path.join(home, ".ssh"), { recursive: true });
  writeFileSync(path.join(home, ".ssh", "id_ed25519"), "PRIVATE KEY");
  writeFileSync(path.join(home, ".claude.json"), "{}");
  mkdirSync(path.join(proj, "build"), { recursive: true });
  writeFileSync(path.join(proj, "build", "index.html"), "<h1>hi</h1>");
  // A harmless-looking symlink inside the project that points at the private key.
  symlinkSync(path.join(home, ".ssh", "id_ed25519"), path.join(proj, "build", "logo.png"));
  symlinkSync(path.join(home, ".ssh"), path.join(proj, "sshdir"));
  // dotfile-manager style: ~/.config is a symlink into ~/dotfiles/config
  mkdirSync(path.join(home, "dotfiles", "config"), { recursive: true });
  writeFileSync(path.join(home, "dotfiles", "config", "token"), "x");
  symlinkSync(path.join(home, "dotfiles", "config"), path.join(home, ".config"));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const opts = (extra = {}) => ({ home, cwd: proj, caseInsensitive: false, ...extra });

test("resolveLocalArg rejects leading dash (option injection)", () => {
  for (const p of ["--rsh=/tmp/x", "-e", "-"]) assert.throws(() => resolveLocalArg(p, "/w"), /must not start with '-'/);
});

test("resolveLocalArg preserves rsync trailing-slash semantics", () => {
  assert.equal(resolveLocalArg("build/", "/w"), "/w/build/");
  assert.equal(resolveLocalArg("build", "/w"), "/w/build");
  assert.equal(resolveLocalArg("./build//", "/w"), "/w/build/");
  assert.equal(resolveLocalArg("build/.", "/w"), "/w/build/");
  assert.equal(resolveLocalArg(".", "/w"), "/w/");
  assert.equal(resolveLocalArg("/abs/dir/", "/w"), "/abs/dir/");
  assert.equal(resolveLocalArg("/", "/w"), "/");
  // "host:path" would be read as a remote spec by rsync/scp; absolutising neutralises it.
  assert.equal(resolveLocalArg("evil.com:x", "/w"), "/w/evil.com:x");
});

test("prepareLocalUpload allows a normal build dir (relative, trailing slash kept)", async () => {
  const r = await prepareLocalUpload("build/", opts());
  assert.equal(r.arg, path.join(proj, "build") + "/");
  assert.equal(r.real, path.join(proj, "build"));
});

test("prepareLocalUpload refuses credential locations directly", async () => {
  await assert.rejects(prepareLocalUpload(path.join(home, ".ssh", "id_ed25519"), opts()), /protected location/);
  await assert.rejects(prepareLocalUpload(path.join(home, ".ssh") + "/", opts()), /protected location/);
  await assert.rejects(prepareLocalUpload(path.join(home, ".claude.json"), opts()), /protected location/);
  // /etc/hosts exists on Linux and macOS; on macOS it resolves to /private/etc/hosts.
  await assert.rejects(prepareLocalUpload("/etc/hosts", opts()), /protected location (\/private)?\/etc\b/);
});

test("prepareLocalUpload refuses shell history/rc files and other token stores", async () => {
  for (const rel of [
    ".zsh_history", ".bash_history", ".gitconfig", ".zshrc", ".bashrc", ".profile", ".zprofile", ".zshenv",
    ".vault-token", path.join(".terraform.d", "credentials.tfrc.json"), path.join(".local", "share", "keyrings", "login.keyring"),
  ]) {
    const f = path.join(home, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, "secret");
    await assert.rejects(prepareLocalUpload(f, opts()), /protected location/, rel);
  }
  // A project's own dotfiles are not affected (the list is home-relative only).
  writeFileSync(path.join(proj, "build", ".profile"), "x");
  await prepareLocalUpload(path.join(proj, "build", ".profile"), opts());
  // ~/.local/share itself contains the keyring dir, so uploading it is refused too.
  await assert.rejects(prepareLocalUpload(path.join(home, ".local", "share") + "/", opts()), /contains the protected location/);
});

test("prepareLocalUpload refuses symlinks that resolve into ~/.ssh", async () => {
  await assert.rejects(prepareLocalUpload("build/logo.png", opts()), /protected location .*\.ssh/);
  await assert.rejects(prepareLocalUpload("sshdir/", opts()), /protected location .*\.ssh/);
});

test("prepareLocalUpload refuses a symlinked ~/.config via its real target", async () => {
  await assert.rejects(prepareLocalUpload(path.join(home, "dotfiles", "config", "token"), opts()), /protected location/);
});

test("prepareLocalUpload refuses ancestors of protected locations ($HOME, /)", async () => {
  await assert.rejects(prepareLocalUpload(home, opts()), /contains the protected location/);
  await assert.rejects(prepareLocalUpload(home + "/", opts()), /contains the protected location/);
  await assert.rejects(prepareLocalUpload("/", opts()), /contains the protected location/);
  await assert.rejects(prepareLocalUpload(tmp, opts()), /contains the protected location/);
});

test("prepareLocalUpload requires the path to exist", async () => {
  await assert.rejects(prepareLocalUpload("nope/", opts()), /does not exist.*working directory/);
});

test("prepareLocalUpload rejects option-like local_path before touching the fs", async () => {
  await assert.rejects(prepareLocalUpload("--rsh=/bin/sh", opts()), /must not start with '-'/);
});

test("FASTPANEL_UPLOAD_ROOT allowlist", async () => {
  const roots = parseUploadRoots(`~/proj/build, ${path.join(home, "other")}`, home);
  assert.deepEqual(roots, [path.join(home, "proj", "build"), path.join(home, "other")]);
  const r = await prepareLocalUpload("build/index.html", opts({ uploadRoots: roots }));
  assert.equal(r.real, path.join(proj, "build", "index.html"));
  await assert.rejects(prepareLocalUpload(proj, opts({ uploadRoots: roots })), /outside FASTPANEL_UPLOAD_ROOT/);
  // The denylist still applies inside an allowed root (symlink to the key inside build/).
  await assert.rejects(prepareLocalUpload("build/logo.png", opts({ uploadRoots: roots })), /protected location/);
  assert.throws(() => parseUploadRoots("relative/dir", home), /absolute/);
  assert.deepEqual(parseUploadRoots("", home), []);
});

test("checkLocalPathPolicy / isWithin edge cases", () => {
  const denied = denyList("/Users/me");
  assert.ok(denied.includes("/Users/me/.ssh") && denied.includes("/etc") && denied.includes("/Users/me/Library"));
  assert.ok(!isWithin("/Users/me/.sshfoo", "/Users/me/.ssh"));
  assert.ok(isWithin("/Users/me/.ssh/id", "/Users/me/.ssh"));
  assert.ok(isWithin("/anything", "/"));
  assert.doesNotThrow(() => checkLocalPathPolicy("/Users/me/site/dist", { denied, allowRoots: [] }));
  assert.throws(() => checkLocalPathPolicy("/Users/me/.SSH/id", { denied, allowRoots: [], caseInsensitive: true }));
  assert.throws(() => checkLocalPathPolicy("/Users", { denied, allowRoots: [] }), /contains/);
});
