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
    // fp_tmp is only set by site_file_put; a refusal after it exists removes it (rm -f on a
    // swapped-in symlink removes the link, never its target).
    "fp_tmp=",
    `fp_fail() { if [ -n "$fp_tmp" ]; then rm -f -- "$fp_tmp"; fi; echo "fastpanel-mcp preflight: $*" >&2; exit ${PREFLIGHT_EXIT}; }`,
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

/** site_files_upload step 1: check, create the destination dir, re-check. */
export function buildDirPrepScript(o: PreflightOpts): string {
  return [
    preflightPrelude(o),
    "fp_check",
    // umask 022 so newly created dirs are 755 (nginx-traversable), not root's 700.
    '(umask 022; mkdir -p -- "$fp_dest") || fp_fail "could not create $fp_dest"',
    "fp_check",
  ].join("\n");
}

/**
 * site_files_upload step 3 (after rsync): re-check, then chown/chmod without following
 * symlinks: `chown -R -h -P` never dereferences a symlink operand or entry; `find -P` does
 * not follow links, and `-type d/f` skips them, so chmod only touches real dirs/files.
 */
export function buildOwnershipFixScript(o: PreflightOpts & { owner: string; chownTarget: string }): string {
  if (o.chownTarget !== o.root && !o.chownTarget.startsWith(o.root + "/")) {
    throw new Error("internal: chown target not under root");
  }
  const own = shq(`${o.owner}:${o.owner}`);
  return [
    preflightPrelude(o),
    "fp_check",
    `chown -R -h -P -- ${own} ${shq(o.chownTarget)} && ` +
      'find -P "$fp_rdest" -type d -exec chmod 755 {} + && ' +
      'find -P "$fp_rdest" -type f -exec chmod 644 {} +',
  ].join("\n");
}

/**
 * site_files_deploy: the part of the script that runs after the source tree has been staged
 * in `$1`-style shell variable `srcVar` (e.g. "$tmp/repo"). Copies the tree into the checked
 * real destination with tar: no `--overwrite` (which would open+truncate through symlinks),
 * no `-h`, `--no-same-owner`/`--no-same-permissions` so archive uids/setuid modes are not
 * honoured when extracting as root. GNU tar replaces an existing symlink with a real
 * directory when the archive has a directory at that name.
 */
export function buildDeployInstallScript(
  o: PreflightOpts & { owner: string; srcDirExpr: string; tarCreateExtra?: string },
): string {
  const own = shq(`${o.owner}:${o.owner}`);
  return [
    preflightPrelude(o),
    "fp_check",
    '(umask 022; mkdir -p -- "$fp_dest") || fp_fail "could not create $fp_dest"',
    "fp_check",
    `( cd -- ${o.srcDirExpr} && tar -cf - ${o.tarCreateExtra ? o.tarCreateExtra + " " : ""}. ) | ` +
      `( cd -- "$fp_rdest" && tar --no-same-owner --no-same-permissions -xf - )`,
    `chown -R -h -P -- ${own} "$fp_rdest"`,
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
  o: PreflightOpts & { owner: string; name: string; tmpName: string; chownTarget: string | null },
): string {
  if (!/^[A-Za-z0-9._-]+$/.test(o.name) || o.name === "." || o.name === "..") throw new Error("internal: bad file name");
  if (!/^[A-Za-z0-9._-]+$/.test(o.tmpName)) throw new Error("internal: bad temp name");
  if (o.chownTarget && !o.chownTarget.startsWith(o.root + "/")) throw new Error("internal: chown target not under root");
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
    ...(o.chownTarget ? [`chown -R -h -P -- ${own} ${shq(o.chownTarget)}`] : []),
  ].join("\n");
}
