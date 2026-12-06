/** Default parent of every FastPanel web root (`/var/www/<user>/data/www/<domain>`). */
export declare const DEFAULT_WEB_BASE = "/var/www";
/**
 * Syntax-check an absolute server path (no base confinement): absolute, no `.`/`..`/empty
 * segments, safe characters only, no segment starting with `-` (option injection).
 * Returns the path without trailing slashes.
 */
export declare function assertSafeAbsPath(p: string, what?: string): string;
/** Validate FASTPANEL_WEB_BASE itself. "/" is refused: it would confine nothing. */
export declare function validateWebBase(base: string): string;
/**
 * Validate a site web root (index_dir) before any root-run write into it. It must pass
 * assertSafeAbsPath AND sit strictly below `base` — the panel (or a model calling
 * site_update) must not be able to point the confinement root at /etc or /root/.ssh.
 */
export declare function validateWebRoot(p: string, base: string): string;
export declare function validateOwner(u: string): string;
export declare function validateDbName(n: string): string;
/** Redact env-var values (`KEY=value` → `KEY=***`) for logs and dry-run previews: they often hold secrets. */
export declare function redactEnv(env: unknown): unknown;
export interface PreflightOpts {
    /** FASTPANEL_WEB_BASE (validated). */
    base: string;
    /** Site web root (validated with validateWebRoot). */
    root: string;
    /** Target directory: the web root or a path below it. */
    dest: string;
}
/** Exit code used by every preflight refusal, so callers can tell it from other failures. */
export declare const PREFLIGHT_EXIT = 97;
/** Relative prefixes of `dest` below `root`: root/a/b → ["a", "a/b"]; dest === root → []. */
export declare function newDirCandidates(root: string, dest: string): string[];
/**
 * site_files_upload step 1: check, create the change marker, record which dirs mkdir is about
 * to create, create the destination dir, re-check. Prints `FP_MARK=<path>` and
 * `FP_NEW=<rel> <rel>…` for parsePrepOutput(); they are handed to buildOwnershipFixScript.
 */
export declare function buildDirPrepScript(o: PreflightOpts): string;
/**
 * Parse and validate buildDirPrepScript's stdout. The values go back into a root-run script,
 * so the marker must look like our mktemp name and every new dir must be one of the
 * candidates computed locally for this destination.
 */
export declare function parsePrepOutput(stdout: string, root: string, dest: string): {
    marker: string;
    newDirs: string[];
};
/**
 * site_files_upload step 3 (after rsync/scp): re-check, then normalise ONLY what the transfer
 * created or replaced (ctime newer than the marker): chown -h to the site user, dirs 755,
 * regular files 644; chown -h the dirs mkdir created above/at the destination; remove the
 * marker. Never follows symlinks: `find -P` does not, `chown -h` changes the link itself,
 * and `-type d/f` keeps chmod off links. Pre-existing untouched entries keep owner and mode.
 */
export declare function buildOwnershipFixScript(o: PreflightOpts & {
    owner: string;
    marker: string;
    newDirs: string[];
}): string;
/** Remove a change marker left behind when the transfer itself failed (best effort). */
export declare function buildMarkerCleanupScript(marker: string): string;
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
export declare function buildDeployInstallScript(o: PreflightOpts & {
    owner: string;
    srcDirExpr: string;
    tarCreateExtra?: string;
    markerDirExpr?: string;
}): string;
/**
 * site_file_put: write stdin to <dest>/<name> as root without ever following a symlink at
 * the final name. Content goes to a fresh temp file created with O_EXCL (`dd conv=excl`
 * refuses an existing name, including a planted symlink) under umask 022 (so it is born
 * 0644 — no chmod afterwards, which would follow a swapped-in symlink), is chowned with
 * `-h`, and is then renamed into place with `mv -T` (rename(2) replaces a symlink/hardlink
 * at the destination instead of writing through it).
 */
export declare function buildFilePutScript(o: PreflightOpts & {
    owner: string;
    name: string;
    tmpName: string;
}): string;
