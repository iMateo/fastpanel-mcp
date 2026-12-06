export interface SshConfig {
    host: string;
    port: number;
    user: string;
    key: string | null;
    extraOpts: string[];
    timeoutMs: number;
}
export interface Config {
    baseUrl: string;
    readToken: string;
    writeToken: string | null;
    insecureTls: boolean;
    /** PEM CA bundle (FASTPANEL_CA_FILE) used to verify a self-signed panel instead of disabling TLS checks. */
    caPem: string | null;
    caFile: string | null;
    timeoutMs: number;
    ssh: SshConfig | null;
    /** Opt-in local vault for mailbox passwords; null = passwords are never persisted. */
    passwordStore: "keychain" | null;
    /** Parent dir every site web root must live under (FASTPANEL_WEB_BASE, default /var/www). */
    webBase: string;
    /** Optional allowlist for site_files_upload local_path (FASTPANEL_UPLOAD_ROOT); empty = denylist only. */
    uploadRoots: string[];
}
export declare function loadConfig(): Config;
