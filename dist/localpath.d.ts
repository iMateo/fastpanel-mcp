/** Home-relative paths that must never be uploaded (nor any directory containing them). */
export declare const DENY_HOME_REL: string[];
/** Absolute system paths that must never be uploaded. */
export declare const DENY_ABS: string[];
/** The lexical denylist for a given home directory. */
export declare function denyList(home: string): string[];
/** Expand a leading `~` / `~/` to `home` (used for FASTPANEL_UPLOAD_ROOT entries only). */
export declare function expandTilde(p: string, home: string): string;
/** Parse FASTPANEL_UPLOAD_ROOT: comma-separated absolute dirs (`~` allowed). Throws on relative entries. */
export declare function parseUploadRoots(value: string | undefined, home: string): string[];
/** `child` equals `parent` or lies below it (path-segment aware). */
export declare function isWithin(child: string, parent: string, caseInsensitive?: boolean): boolean;
/**
 * Turn a user-supplied local_path into an absolute path for rsync/scp. Rejects option-like
 * values; keeps rsync's trailing-slash semantics ("dir/" = contents of dir, "dir" = the dir
 * itself) — path.resolve would silently drop the slash and change what gets uploaded. "dir/."
 * and "." mean "contents" to rsync as well, so they keep a trailing slash too. An absolute
 * path also stops rsync/scp from reading "host:path" in a value with ':' before the first '/'.
 */
export declare function resolveLocalArg(localPath: string, cwd: string): string;
/**
 * Decide whether a REAL (symlink-resolved) path may be uploaded. `denied` must already include
 * the real paths of the deny entries (see prepareLocalUpload) so a symlinked ~/.ssh is caught.
 * Throws with an operator-actionable message; returns nothing on success.
 */
export declare function checkLocalPathPolicy(real: string, opts: {
    denied: string[];
    allowRoots: string[];
    caseInsensitive?: boolean;
}): void;
/**
 * Full check used by site_files_upload. Returns the argument to hand to rsync/scp (lexical
 * absolute path, trailing slash preserved) and the real path that was checked.
 */
export declare function prepareLocalUpload(localPath: string, opts?: {
    cwd?: string;
    home?: string;
    uploadRoots?: string[];
    caseInsensitive?: boolean;
}): Promise<{
    arg: string;
    real: string;
}>;
