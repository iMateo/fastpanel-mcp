import type { Config } from "./config.js";
export declare class SshDisabledError extends Error {
    constructor();
}
export interface SshResult {
    stdout: string;
    stderr: string;
    code: number;
}
/**
 * Runs commands on the FastPanel host via the local OpenSSH client. We shell out to
 * `ssh` (no library dependency) so the operator's existing key/agent/`~/.ssh/config`
 * is reused — nothing about a specific host is baked in; it all comes from config.
 */
export declare class SshClient {
    private readonly config;
    constructor(config: Config);
    get enabled(): boolean;
    private requireSsh;
    /** The shared connection options used by both direct ssh and rsync's `-e` remote shell. */
    private connectOpts;
    /** Build the argv for a direct `ssh` invocation running `remoteCommand` on the host. */
    private sshArgs;
    /**
     * Execute a single remote command. Returns stdout/stderr/exit code without throwing
     * on a non-zero exit (so callers can inspect failures, e.g. `nginx -t` errors). Only
     * a transport-level failure (ssh missing, connect timeout, auth refused) rejects.
     */
    exec(remoteCommand: string): Promise<SshResult>;
    /**
     * Push a local file or directory to the host. Uses `rsync` over the operator's ssh
     * (delta transfer, preserves nothing destructive by default), falling back to `scp -r`
     * if the local `rsync` binary is missing. `delete:true` mirrors the source (rsync only).
     * The bytes never pass through this process — rsync/scp stream them directly.
     * `localPath` must already be vetted by prepareLocalUpload() (absolute, policy-checked);
     * the argv builders still put `--` before it as a second line of defence.
     */
    upload(localPath: string, remoteDest: string, opts?: {
        delete?: boolean;
    }): Promise<SshResult>;
    /** scp uses `-P` (capital) for the port; otherwise the same connection options. */
    private connectOptsForScp;
    /**
     * Run `remoteCommand` on the host with `content` streamed to its stdin. Used by
     * site_file_put, whose remote script writes stdin to a file after its symlink preflight.
     * The bytes DO pass through this process, so keep them small — use upload() for anything
     * large. Resolves with the exit code like exec(); rejects only on transport failure.
     */
    execWithInput(remoteCommand: string, content: Buffer): Promise<SshResult>;
    /** execFile wrapper for transfer tools (rsync/scp): long timeout, surfaces ENOENT to the caller. */
    private run;
}
/**
 * Quote one argv element for rsync's `-e` string. rsync splits that string itself (no shell):
 * on spaces, honouring single/double quotes, with a doubled quote char meaning a literal one.
 * Plain values are left as-is so the common case is byte-identical to before (and to what
 * openrsync expects); only values with whitespace or quotes get wrapped.
 */
export declare function rsyncShellQuote(arg: string): string;
/** The `-e` value for rsync: `ssh <connection options>`, each element quoted for rsync's parser. */
export declare function rsyncRemoteShell(connectOpts: string[]): string;
/**
 * argv for `rsync`. The `--` is load-bearing: without it a local path such as
 * `--rsh=/path/cmd` is parsed as an option and overrides `-e`, executing an arbitrary local
 * command (GitHub issue #1). test/ssh-argv.test.mjs runs real rsync against this.
 */
export declare function buildRsyncArgs(remoteShell: string, localPath: string, target: string, del: boolean): string[];
/** argv for the scp fallback; `--` for the same reason as buildRsyncArgs. */
export declare function buildScpArgs(connectOpts: string[], localPath: string, target: string): string[];
/** Single-quote a value for safe interpolation into a remote shell command. */
export declare function shq(value: string): string;
