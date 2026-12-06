import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

// Local-path policy for site_files_upload. The tool copies a path from THIS machine into a
// publicly served web root, and its caller is an LLM that can be steered by prompt injection —
// so `local_path` is attacker-influenced input. Without a policy it can publish ~/.ssh keys,
// cloud credentials or the MCP client's own config to the internet.
//
// Policy: (1) never let the value be parsed as an option, (2) resolve symlinks before
// checking, (3) a built-in denylist of credential locations that applies even inside an
// allowlist, and refuses ancestors of those locations too (uploading $HOME or / is refused),
// (4) an optional allowlist FASTPANEL_UPLOAD_ROOT. The pure helpers take `home` explicitly so
// they can be unit-tested with a fake HOME.

/** Home-relative paths that must never be uploaded (nor any directory containing them). */
export const DENY_HOME_REL = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".config",
  ".claude",
  ".claude.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".gitconfig", // may carry credential helpers / tokens in url rewrites
  ".password-store",
  ".local/share/keyrings", // GNOME Keyring / libsecret
  ".terraform.d", // credentials.tfrc.json (Terraform Cloud tokens)
  ".vault-token", // HashiCorp Vault CLI token
  // Shell history and rc files routinely contain exported tokens and pasted secrets.
  ".bash_history",
  ".zsh_history",
  ".bashrc",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".profile",
  "Library", // macOS: Keychains, browser profiles, app containers (incl. the Bitwarden desktop vault)
];

/** Absolute system paths that must never be uploaded. */
export const DENY_ABS = ["/etc", "/root", "/private/etc", "/var/root"];

/** The lexical denylist for a given home directory. */
export function denyList(home: string): string[] {
  return [...DENY_HOME_REL.map((r) => path.join(home, r)), ...DENY_ABS];
}

/** Expand a leading `~` / `~/` to `home` (used for FASTPANEL_UPLOAD_ROOT entries only). */
export function expandTilde(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

/** Parse FASTPANEL_UPLOAD_ROOT: comma-separated absolute dirs (`~` allowed). Throws on relative entries. */
export function parseUploadRoots(value: string | undefined, home: string): string[] {
  const out: string[] = [];
  for (const raw of (value ?? "").split(",")) {
    const t = raw.trim();
    if (!t) continue;
    const e = expandTilde(t, home);
    if (!path.isAbsolute(e)) {
      throw new Error(`FASTPANEL_UPLOAD_ROOT entries must be absolute paths (or start with ~/): '${t}'`);
    }
    out.push(path.resolve(e));
  }
  return out;
}

/** `child` equals `parent` or lies below it (path-segment aware). */
export function isWithin(child: string, parent: string, caseInsensitive = false): boolean {
  const c = caseInsensitive ? child.toLowerCase() : child;
  const p = caseInsensitive ? parent.toLowerCase() : parent;
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

/**
 * Turn a user-supplied local_path into an absolute path for rsync/scp. Rejects option-like
 * values; keeps rsync's trailing-slash semantics ("dir/" = contents of dir, "dir" = the dir
 * itself) — path.resolve would silently drop the slash and change what gets uploaded. "dir/."
 * and "." mean "contents" to rsync as well, so they keep a trailing slash too. An absolute
 * path also stops rsync/scp from reading "host:path" in a value with ':' before the first '/'.
 */
export function resolveLocalArg(localPath: string, cwd: string): string {
  if (localPath.startsWith("-")) {
    throw new Error(`local_path must not start with '-' (it would be parsed as an rsync/scp option): '${localPath}'`);
  }
  if (localPath.includes("\0")) throw new Error("local_path must not contain NUL bytes");
  const wantsContents = /\/$/.test(localPath) || localPath === "." || /\/\.$/.test(localPath);
  let abs = path.resolve(cwd, localPath);
  if (wantsContents && !abs.endsWith("/")) abs += "/";
  return abs;
}

/**
 * Decide whether a REAL (symlink-resolved) path may be uploaded. `denied` must already include
 * the real paths of the deny entries (see prepareLocalUpload) so a symlinked ~/.ssh is caught.
 * Throws with an operator-actionable message; returns nothing on success.
 */
export function checkLocalPathPolicy(
  real: string,
  opts: { denied: string[]; allowRoots: string[]; caseInsensitive?: boolean },
): void {
  const ci = opts.caseInsensitive ?? false;
  for (const d of opts.denied) {
    if (isWithin(real, d, ci)) {
      throw new Error(
        `local_path resolves to ${real}, which is inside the protected location ${d} (credentials/config) — refusing to upload it to a public web root.`,
      );
    }
    if (isWithin(d, real, ci)) {
      throw new Error(
        `local_path resolves to ${real}, which contains the protected location ${d} — refusing to upload a directory that includes credentials. Upload a narrower directory (e.g. your build output).`,
      );
    }
  }
  if (opts.allowRoots.length > 0 && !opts.allowRoots.some((r) => isWithin(real, r, ci))) {
    throw new Error(
      `local_path resolves to ${real}, which is outside FASTPANEL_UPLOAD_ROOT (${opts.allowRoots.join(", ")}). ` +
        `Move the files under an allowed directory or extend FASTPANEL_UPLOAD_ROOT.`,
    );
  }
}

async function realOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

/**
 * Full check used by site_files_upload. Returns the argument to hand to rsync/scp (lexical
 * absolute path, trailing slash preserved) and the real path that was checked.
 */
export async function prepareLocalUpload(
  localPath: string,
  opts: { cwd?: string; home?: string; uploadRoots?: string[]; caseInsensitive?: boolean } = {},
): Promise<{ arg: string; real: string }> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  const ci = opts.caseInsensitive ?? process.platform === "darwin";
  const arg = resolveLocalArg(localPath, cwd);

  let real: string;
  try {
    real = await realpath(arg);
    await stat(real);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new Error(
      `local_path does not exist or is not readable: ${arg}` +
        (path.isAbsolute(localPath) ? "" : ` (relative paths resolve against the MCP server's working directory ${cwd})`) +
        (code ? ` [${code}]` : ""),
    );
  }

  // Deny both the lexical entries and their real paths (dotfile managers often symlink ~/.ssh
  // or ~/.config elsewhere; macOS /etc is a symlink to /private/etc).
  const lexical = denyList(home);
  const denied = [...new Set([...lexical, ...(await Promise.all(lexical.map(realOrSelf)))])];
  const allowRoots = await Promise.all((opts.uploadRoots ?? []).map(realOrSelf));
  checkLocalPathPolicy(real, { denied, allowRoots, caseInsensitive: ci });
  return { arg, real };
}
