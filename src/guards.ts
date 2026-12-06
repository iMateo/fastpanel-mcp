import { shq } from "./ssh.js";

// Pure validators and remote-script builders shared by the file/DB tools. Everything here is
// side-effect free so it can be unit-tested (test/*.test.mjs imports it from dist/).

/** Default parent of every FastPanel web root (`/var/www/<user>/data/www/<domain>`). */
export const DEFAULT_WEB_BASE = "/var/www";

// Characters allowed in a web root / base path. Panel data is untrusted: index_dir ends up in
// rsync's remote target (`user@host:<dest>`, shell-expanded by older/openrsync remotes) and in
// root-run shell commands, so anything outside this set is refused rather than escaped.
const SAFE_PATH = /^[A-Za-z0-9._/@+-]+$/;

/**
 * Syntax-check an absolute server path (no base confinement): absolute, no `.`/`..`/empty
 * segments, safe characters only, no segment starting with `-` (option injection).
 * Returns the path without trailing slashes.
 */
export function assertSafeAbsPath(p: string, what = "path"): string {
  const s = String(p ?? "").replace(/\/+$/, "");
  if (!s.startsWith("/")) throw new Error(`${what} must be an absolute path: '${p}'`);
  if (!SAFE_PATH.test(s)) {
    throw new Error(`${what} may only contain letters, digits and . _ / @ + - : '${p}'`);
  }
  const segs = s.slice(1).split("/");
  if (segs.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`${what} must not contain empty, '.' or '..' segments: '${p}'`);
  }
  if (segs.some((seg) => seg.startsWith("-"))) {
    throw new Error(`${what} must not contain a segment starting with '-': '${p}'`);
  }
  return s;
}

/** Validate FASTPANEL_WEB_BASE itself. "/" is refused: it would confine nothing. */
export function validateWebBase(base: string): string {
  if (String(base ?? "").replace(/\/+$/, "") === "" && String(base ?? "").startsWith("/")) {
    throw new Error("FASTPANEL_WEB_BASE must not be '/' — it would allow writing anywhere as root.");
  }
  return assertSafeAbsPath(base, "FASTPANEL_WEB_BASE");
}

/**
 * Validate a site web root (index_dir) before any root-run write into it. It must pass
 * assertSafeAbsPath AND sit strictly below `base` — the panel (or a model calling
 * site_update) must not be able to point the confinement root at /etc or /root/.ssh.
 */
export function validateWebRoot(p: string, base: string): string {
  const root = assertSafeAbsPath(p, "web root (index_dir)");
  const b = validateWebBase(base);
  if (!root.startsWith(b + "/")) {
    throw new Error(
      `web root '${root}' is not inside ${b}. File tools only write below FASTPANEL_WEB_BASE ` +
        `(default ${DEFAULT_WEB_BASE}); if this panel keeps sites elsewhere, set FASTPANEL_WEB_BASE to that directory.`,
    );
  }
  return root;
}

// Linux account names as created by useradd/FastPanel; the optional trailing `$` is for
// machine accounts. Used as a chown operand, so a leading '-' must never get through.
const SAFE_USER = /^[a-z_][a-z0-9_-]{0,31}\$?$/;
export function validateOwner(u: string): string {
  const s = String(u ?? "");
  if (!SAFE_USER.test(s)) throw new Error(`site owner username '${s}' is not a valid system user name — refusing to chown to it.`);
  return s;
}

// MySQL database names from the panel: used as a mysqldump/mysql argument and inside the
// default dump file name, so no leading '-' (option) and no '/' (path) are allowed.
const SAFE_DB = /^[A-Za-z0-9_][A-Za-z0-9_$.-]*$/;
export function validateDbName(n: string): string {
  const s = String(n ?? "");
  if (!SAFE_DB.test(s)) throw new Error(`database name '${s}' contains unsupported characters — refusing to pass it to mysqldump/mysql.`);
  return s;
}

/** Redact env-var values (`KEY=value` → `KEY=***`) for logs and dry-run previews: they often hold secrets. */
export function redactEnv(env: unknown): unknown {
  if (!Array.isArray(env)) return env;
  return env.map((e) => {
    if (typeof e !== "string") return "***";
    const i = e.indexOf("=");
    if (i < 0) return e === "" ? e : "***";
    return `${e.slice(0, i)}=***`;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Remote preflight (symlink confinement). The file tools SSH in as root and write into a
// directory the site's (possibly hostile) system user controls. A tenant can plant symlinks
// (`uploads -> /etc/cron.d`, `index.html -> /etc/shadow`, or replace the web root itself with
// a link into another tenant's site) so root would write/chmod/chown the link target. Before
// any write we resolve the real paths ON the host and refuse unless:
//   - the base exists and the web root's real path is exactly <real base>/<lexical rest>
//     (no symlink anywhere between the base and the web root),
//   - the destination's real path is the web root or inside it.
// The check is re-run after mkdir and just before the write.
//
// RESIDUAL RISK (documented in SECURITY.md): this is check-then-act. A tenant who swaps a path
// component for a symlink in the window between the check and the write can still redirect it;
// fully closing that race requires running the write as the site user, which is out of scope.
// Writes that go through rename(2) (site_file_put) or rsync's temp-file+rename don't follow a
// symlink at the final name, which narrows the window to directory components.
//
// Requires GNU coreutils on the host (realpath -e/-m, mv -T, dd conv=excl) — standard on the
// Debian/Ubuntu/RHEL systems FastPanel supports. Scripts are POSIX sh.
// ─────────────────────────────────────────────────────────────────────────────

export interface PreflightOpts {
  /** FASTPANEL_WEB_BASE (validated). */
  base: string;
  /** Site web root (validated with validateWebRoot). */
  root: string;
  /** Target directory: the web root or a path below it. */
  dest: string;
}

/** Exit code used by every preflight refusal, so callers can tell it from other failures. */
export const PREFLIGHT_EXIT = 97;

function preflightPrelude(o: PreflightOpts): string {
  if (!o.root.startsWith(o.base + "/")) throw new Error("internal: root not under base");
  if (o.dest !== o.root && !o.dest.startsWith(o.root + "/")) throw new Error("internal: dest not under root");
  return [
    // fp_tmp is only set by site_file_put, fp_mark by the transfer tools (the change marker);
    // a refusal after they exist removes them (rm -f on a swapped-in symlink removes the
    // link, never its target).
    "fp_tmp=",
    "fp_mark=",
    "fp_new=",
    `fp_fail() { if [ -n "$fp_tmp" ]; then rm -f -- "$fp_tmp"; fi; if [ -n "$fp_mark" ]; then rm -f -- "$fp_mark"; fi; echo "fastpanel-mcp preflight: $*" >&2; exit ${PREFLIGHT_EXIT}; }`,
    `fp_base=${shq(o.base)}`,
    `fp_root=${shq(o.root)}`,
    `fp_dest=${shq(o.dest)}`,
    `fp_rest=${shq(o.root.slice(o.base.length))}`,
    "fp_check() {",
    '  fp_rbase=$(realpath -e -- "$fp_base") || fp_fail "web base $fp_base does not exist (FASTPANEL_WEB_BASE)"',
    '  fp_rroot=$(realpath -e -- "$fp_root") || fp_fail "web root $fp_root does not exist"',
    '  [ "$fp_rroot" = "$fp_rbase$fp_rest" ] || fp_fail "web root $fp_root resolves to $fp_rroot - a symlink between the web base and the web root is not allowed"',
    '  fp_rdest=$(realpath -m -- "$fp_dest") || fp_fail "cannot resolve $fp_dest"',
    '  if [ "$fp_rdest" != "$fp_rroot" ]; then',
    '    case "$fp_rdest" in "$fp_rroot"/*) ;; *) fp_fail "destination $fp_dest resolves to $fp_rdest, outside the web root $fp_rroot (symlink?)" ;; esac',
    "  fi",
    "}",
  ].join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Ownership/permission normalisation only for what a transfer created or replaced.
// Earlier versions ran `chown -R` + `find … chmod 755/644` over the whole destination, which
// rewrote a tenant's pre-existing files (a 600 secret.env became 644, a 750 run.sh 644).
// Now:
//   - directories that mkdir creates are recorded BEFORE mkdir (fp_new, relative to the web
//     root) and get `chown -h` afterwards — this also covers intermediate dirs of a nested
//     dest_subpath (`a` for `a/b`), which a `find` below the destination never sees;
//   - inside the destination only entries whose ctime is newer than a root-only marker file
//     created before the transfer are touched (`find -P <dest> -cnewer <marker>`). rsync/scp/
//     tar change the ctime of everything they create, replace or re-mode (rsync -t keeps mtime,
//     not ctime); untouched pre-existing entries keep their owner and mode. A directory that
//     merely gained or lost an entry (incl. rsync --delete) also has a new ctime and is
//     normalised too — accepted.
// The marker lives outside the web root (root's TMPDIR, default /tmp, or the deploy's own
// temp dir) and its mtime is set 1-2 s into the past: kernel timestamps are coarse (one
// jiffy), so an entry created right after the marker could otherwise carry the SAME time and
// `-cnewer` (strictly newer) would miss it. Side effect: a tenant file changed in that
// second before the transfer, or concurrently with it, is normalised as well.
// ─────────────────────────────────────────────────────────────────────────────

const SAFE_REL = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** Relative prefixes of `dest` below `root`: root/a/b → ["a", "a/b"]; dest === root → []. */
export function newDirCandidates(root: string, dest: string): string[] {
  if (dest === root) return [];
  if (!dest.startsWith(root + "/")) throw new Error("internal: dest not under root");
  const rel = dest.slice(root.length + 1);
  if (!SAFE_REL.test(rel)) throw new Error(`internal: unsafe destination subpath '${rel}'`);
  const segs = rel.split("/");
  if (segs.some((s) => s === "." || s === "..")) throw new Error("internal: '.'/'..' in destination subpath");
  return segs.map((_, i) => segs.slice(0, i + 1).join("/"));
}

/** Shell: append every candidate dir that does not exist yet to $fp_new (run after fp_check, before mkdir). */
function recordNewDirs(candidates: string[]): string[] {
  return candidates.map(
    (c) =>
      `if [ ! -e "$fp_rroot"/${shq(c)} ] && [ ! -L "$fp_rroot"/${shq(c)} ]; then fp_new="$fp_new "${shq(c)}; fi`,
  );
}

/** Shell: chown -h every dir recorded in $fp_new (words are SAFE_REL paths: no spaces/globs). */
function chownNewDirs(own: string): string {
  return `for fp_d in $fp_new; do chown -h -- ${own} "$fp_rroot/$fp_d" || fp_fail "chown of new dir $fp_d failed"; done`;
}

/** Shell: create the change marker (in `dirExpr`, default root's TMPDIR) and backdate it. */
function createMarker(dirExpr?: string): string[] {
  const dir = dirExpr ?? '"${TMPDIR:-/tmp}"';
  return [
    `fp_mark=$(mktemp ${dir}/fastpanel-mcp-mark.XXXXXXXXXX) || { fp_mark=; fp_fail "could not create the change marker"; }`,
    'touch -d "@$(( $(date +%s) - 1 ))" -- "$fp_mark" || fp_fail "could not set the change marker time"',
  ];
}

/** Shell: `find -P "$fp_rdest" -cnewer "$fp_mark" …` — only entries this run created/changed. */
function findChanged(rest: string): string {
  return `find -P "$fp_rdest" -cnewer "$fp_mark" ${rest}`;
}

/** Accepted marker path: absolute, safe characters, our own mktemp name. */
const MARKER_RE = /^\/[A-Za-z0-9._/-]*\/fastpanel-mcp-mark\.[A-Za-z0-9]+$/;

/**
 * site_files_upload step 1: check, create the change marker, record which dirs mkdir is about
 * to create, create the destination dir, re-check. Prints `FP_MARK=<path>` and
 * `FP_NEW=<rel> <rel>…` for parsePrepOutput(); they are handed to buildOwnershipFixScript.
 */
export function buildDirPrepScript(o: PreflightOpts): string {
  return [
    preflightPrelude(o),
    "fp_check",
    ...createMarker(),
    ...recordNewDirs(newDirCandidates(o.root, o.dest)),
    // umask 022 so newly created dirs are 755 (nginx-traversable), not root's 700.
    '(umask 022; mkdir -p -- "$fp_dest") || fp_fail "could not create $fp_dest"',
    "fp_check",
    'echo "FP_MARK=$fp_mark"',
    'echo "FP_NEW=$fp_new"',
  ].join("\n");
}

/**
 * Parse and validate buildDirPrepScript's stdout. The values go back into a root-run script,
 * so the marker must look like our mktemp name and every new dir must be one of the
 * candidates computed locally for this destination.
 */
export function parsePrepOutput(stdout: string, root: string, dest: string): { marker: string; newDirs: string[] } {
  const lines = String(stdout ?? "").split("\n");
  const mark = lines.find((l) => l.startsWith("FP_MARK="))?.slice("FP_MARK=".length).trim() ?? "";
  const newLine = lines.find((l) => l.startsWith("FP_NEW="));
  if (!MARKER_RE.test(mark) || newLine === undefined) {
    throw new Error("destination prep did not report its change marker — refusing to continue");
  }
  const marker = assertSafeAbsPath(mark, "change marker");
  const allowed = new Set(newDirCandidates(root, dest));
  const newDirs = newLine.slice("FP_NEW=".length).trim().split(/\s+/).filter(Boolean);
  for (const d of newDirs) {
    if (!allowed.has(d)) throw new Error(`destination prep reported an unexpected new directory '${d}'`);
  }
  return { marker, newDirs };
}

/**
 * site_files_upload step 3 (after rsync/scp): re-check, then normalise ONLY what the transfer
 * created or replaced (ctime newer than the marker): chown -h to the site user, dirs 755,
 * regular files 644; chown -h the dirs mkdir created above/at the destination; remove the
 * marker. Never follows symlinks: `find -P` does not, `chown -h` changes the link itself,
 * and `-type d/f` keeps chmod off links. Pre-existing untouched entries keep owner and mode.
 */
export function buildOwnershipFixScript(
  o: PreflightOpts & { owner: string; marker: string; newDirs: string[] },
): string {
  if (!MARKER_RE.test(o.marker)) throw new Error("internal: bad marker path");
  const allowed = new Set(newDirCandidates(o.root, o.dest));
  if (o.newDirs.some((d) => !allowed.has(d))) throw new Error("internal: new dir not on the destination path");
  const own = shq(`${o.owner}:${o.owner}`);
  return [
    preflightPrelude(o),
    `fp_mark=${shq(o.marker)}`,
    `fp_new=${shq(o.newDirs.join(" "))}`,
    "fp_check",
    'if [ -L "$fp_mark" ] || [ ! -f "$fp_mark" ]; then fp_mark=; fp_fail "change marker is missing"; fi',
    findChanged(`-exec chown -h -- ${own} {} +`) + ' || fp_fail "chown failed"',
    findChanged("-type d -exec chmod 755 {} +") + ' || fp_fail "chmod of directories failed"',
    findChanged("-type f -exec chmod 644 {} +") + ' || fp_fail "chmod of files failed"',
    chownNewDirs(own),
    'rm -f -- "$fp_mark"',
  ].join("\n");
}

/** Remove a change marker left behind when the transfer itself failed (best effort). */
export function buildMarkerCleanupScript(marker: string): string {
  if (!MARKER_RE.test(marker)) throw new Error("internal: bad marker path");
  return `rm -f -- ${shq(marker)}`;
}

/**
 * site_files_deploy: the part of the script that runs after the source tree has been staged
 * in shell expression `srcDirExpr` (e.g. "$tmp/repo"). Copies the tree into the checked
 * real destination with tar: no `--overwrite` (which would open+truncate through symlinks),
 * no `-h`, `--no-same-owner`/`--no-same-permissions` so archive uids/setuid modes are not
 * honoured when extracting as root. GNU tar replaces an existing symlink with a real
 * directory when the archive has a directory at that name. Afterwards only what tar wrote
 * (ctime newer than the marker) and the dirs mkdir created are chowned (-h); modes come from
 * the archive under umask 022 and are not rewritten, pre-existing files are left alone.
 * `markerDirExpr` is a root-only dir that the caller cleans up (the deploy's own temp dir).
 */
export function buildDeployInstallScript(
  o: PreflightOpts & { owner: string; srcDirExpr: string; tarCreateExtra?: string; markerDirExpr?: string },
): string {
  const own = shq(`${o.owner}:${o.owner}`);
  return [
    preflightPrelude(o),
    "fp_check",
    ...createMarker(o.markerDirExpr),
    ...recordNewDirs(newDirCandidates(o.root, o.dest)),
    '(umask 022; mkdir -p -- "$fp_dest") || fp_fail "could not create $fp_dest"',
    "fp_check",
    `( cd -- ${o.srcDirExpr} && tar -cf - ${o.tarCreateExtra ? o.tarCreateExtra + " " : ""}. ) | ` +
      `( cd -- "$fp_rdest" && tar --no-same-owner --no-same-permissions -xf - )`,
    "fp_check",
    findChanged(`-exec chown -h -- ${own} {} +`) + ' || fp_fail "chown failed"',
    chownNewDirs(own),
    'rm -f -- "$fp_mark"',
  ].join("\n");
}

/**
 * site_file_put: write stdin to <dest>/<name> as root without ever following a symlink at
 * the final name. Content goes to a fresh temp file created with O_EXCL (`dd conv=excl`
 * refuses an existing name, including a planted symlink) under umask 022 (so it is born
 * 0644 — no chmod afterwards, which would follow a swapped-in symlink), is chowned with
 * `-h`, and is then renamed into place with `mv -T` (rename(2) replaces a symlink/hardlink
 * at the destination instead of writing through it).
 */
export function buildFilePutScript(
  o: PreflightOpts & { owner: string; name: string; tmpName: string },
): string {
  if (!/^[A-Za-z0-9._-]+$/.test(o.name) || o.name === "." || o.name === "..") throw new Error("internal: bad file name");
  if (!/^[A-Za-z0-9._-]+$/.test(o.tmpName)) throw new Error("internal: bad temp name");
  const own = shq(`${o.owner}:${o.owner}`);
  return [
    preflightPrelude(o),
    `fp_name=${shq(o.name)}`,
    `fp_tmpname=${shq(o.tmpName)}`,
    "fp_check_file() {",
    "  fp_check",
    '  fp_file="$fp_rdest/$fp_name"',
    '  if [ -L "$fp_file" ]; then fp_fail "$fp_file is a symlink - refusing to write through it"; fi',
    '  if [ -e "$fp_file" ] && [ ! -f "$fp_file" ]; then fp_fail "$fp_file exists and is not a regular file"; fi',
    "}",
    "fp_check_file",
    ...recordNewDirs(newDirCandidates(o.root, o.dest)),
    '(umask 022; mkdir -p -- "$fp_dest") || fp_fail "could not create $fp_dest"',
    "fp_check_file",
    'fp_tmp="$fp_rdest/$fp_tmpname"',
    // If dd fails because the name already exists, it is not ours: clear fp_tmp so fp_fail
    // does not delete someone else's entry.
    '(umask 022; dd of="$fp_tmp" conv=excl status=none) || { fp_tmp=; fp_fail "could not create temp file $fp_rdest/$fp_tmpname"; }',
    `chown -h -- ${own} "$fp_tmp" || fp_fail "chown of temp file failed"`,
    "fp_check_file",
    'mv -f -T -- "$fp_tmp" "$fp_file" || fp_fail "rename into place failed"',
    "fp_tmp=",
    // Only the dirs this call created get chowned — never a pre-existing subtree.
    chownNewDirs(own),
  ].join("\n");
}
