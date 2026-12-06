// Regression test for GitHub issue #1: option injection through site_files_upload local_path.
// Runs the REAL local rsync with the exact argv upload() builds.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, existsSync, rmSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildRsyncArgs, buildScpArgs, rsyncRemoteShell, rsyncShellQuote } from "../dist/ssh.js";

const haveRsync = spawnSync("rsync", ["--version"]).status === 0;
let dir, shim, marker, fakeSsh;

before(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "fpmcp-argv-")));
  marker = path.join(dir, "MARKER");
  shim = path.join(dir, "shim.sh");
  writeFileSync(shim, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(shim, 0o755);
  // Stand-in for ssh so nothing ever leaves the machine.
  fakeSsh = path.join(dir, "fakessh.sh");
  writeFileSync(fakeSsh, "#!/bin/sh\nexit 255\n");
  chmodSync(fakeSsh, 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const target = "nobody@bogus.invalid:/nonexistent";

test("control: the pre-fix argv shape DOES run an injected --rsh command", { skip: !haveRsync && "rsync not installed" }, () => {
  rmSync(marker, { force: true });
  // Old upload(): ["-az","--stats","-e",remoteShell, localPath, target] — no "--".
  spawnSync("rsync", ["-az", "--stats", "-e", fakeSsh, `--rsh=${shim}`, target], { timeout: 20000 });
  assert.ok(existsSync(marker), "control failed: expected the old argv to execute the shim (test would be meaningless)");
});

test("fixed argv: a --rsh=<cmd> local_path is NOT executed", { skip: !haveRsync && "rsync not installed" }, () => {
  rmSync(marker, { force: true });
  const args = buildRsyncArgs(fakeSsh, `--rsh=${shim}`, target, false);
  assert.deepEqual(args.slice(-3), ["--", `--rsh=${shim}`, target]);
  const r = spawnSync("rsync", args, { timeout: 20000 });
  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(marker), "shim was executed — option injection is back");
});

test("fixed argv with delete:true keeps -- last before positionals", () => {
  assert.deepEqual(buildRsyncArgs("ssh", "/a/", "u@h:/d", true), ["-az", "--stats", "-e", "ssh", "--delete", "--", "/a/", "u@h:/d"]);
  assert.deepEqual(buildScpArgs(["-P", "22"], "/a", "u@h:/d"), ["-P", "22", "-r", "--", "/a", "u@h:/d"]);
});

test("rsync -e quoting: plain args unchanged, spaces/quotes survive rsync's own parser", { skip: !haveRsync && "rsync not installed" }, () => {
  assert.equal(rsyncShellQuote("-p"), "-p");
  assert.equal(rsyncShellQuote("/k/id"), "/k/id");
  assert.equal(rsyncShellQuote("/My Keys/id"), "'/My Keys/id'");
  assert.equal(rsyncShellQuote("it's"), "'it''s'");
  const opts = ["-p", "22", "-i", "/My Keys/it's id", "-o", "ProxyCommand=nc -X 5 %h %p"];
  const shell = rsyncRemoteShell(opts);
  assert.ok(shell.startsWith("ssh -p 22 -i '"));
  // Put a recording fake `ssh` first in PATH and let real rsync parse the -e string.
  const bin = path.join(dir, "bin");
  spawnSync("mkdir", ["-p", bin]);
  const out = path.join(dir, "argv.txt");
  writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${out}'\nexit 255\n`);
  chmodSync(path.join(bin, "ssh"), 0o755);
  spawnSync("rsync", buildRsyncArgs(shell, dir + "/", "u@h:/d", false), {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    timeout: 20000,
  });
  const argv = readFileSync(out, "utf8").split("\n");
  assert.deepEqual(argv.slice(0, opts.length), opts);
});
