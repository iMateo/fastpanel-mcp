import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { DEFAULT_WEB_BASE, validateWebBase } from "./guards.js";
import { parseUploadRoots } from "./localpath.js";
/** Parse an integer env var, failing fast on garbage instead of letting NaN reach ssh/undici. */
function intEnv(name, def, min, max) {
    const raw = process.env[name]?.trim();
    if (!raw)
        return def;
    if (!/^\d+$/.test(raw))
        throw new Error(`${name} must be an integer, got '${raw}'`);
    const n = Number(raw);
    if (n < min || n > max)
        throw new Error(`${name} must be between ${min} and ${max}, got ${n}`);
    return n;
}
// Host/user end up as the `user@host` argv element of ssh/rsync/scp. A leading '-' would be
// read as an option and whitespace has no legitimate use, so fail fast at startup.
function sshToken(name, value) {
    if (value.startsWith("-") || /\s/.test(value)) {
        throw new Error(`${name} must not start with '-' or contain whitespace: '${value}'`);
    }
    return value;
}
export function loadConfig() {
    const baseUrl = process.env.FASTPANEL_URL?.replace(/\/+$/, "");
    const readToken = process.env.FASTPANEL_TOKEN;
    const writeToken = process.env.FASTPANEL_WRITE_TOKEN || null;
    if (!baseUrl) {
        throw new Error("FASTPANEL_URL is required (e.g. https://panel.example.com:8888)");
    }
    if (!readToken) {
        throw new Error("FASTPANEL_TOKEN is required — create via `fastpanel users tokens add -s read_only`");
    }
    // SSH is opt-in and host-agnostic: it stays null until FASTPANEL_SSH_HOST is set.
    // Everything else has a sensible, overridable default — nothing here is tied to a
    // specific server, so the same build works against any FastPanel host.
    const sshHost = process.env.FASTPANEL_SSH_HOST?.trim();
    const ssh = sshHost
        ? {
            host: sshToken("FASTPANEL_SSH_HOST", sshHost),
            port: intEnv("FASTPANEL_SSH_PORT", 22, 1, 65535),
            user: sshToken("FASTPANEL_SSH_USER", process.env.FASTPANEL_SSH_USER?.trim() || "root"),
            key: process.env.FASTPANEL_SSH_KEY?.trim() || null,
            extraOpts: (process.env.FASTPANEL_SSH_OPTS ?? "")
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            timeoutMs: intEnv("FASTPANEL_SSH_TIMEOUT_MS", 15_000, 1_000, 600_000),
        }
        : null;
    const store = process.env.FASTPANEL_PASSWORD_STORE?.trim().toLowerCase();
    if (store && store !== "keychain") {
        throw new Error(`FASTPANEL_PASSWORD_STORE: unsupported value "${store}" (supported: "keychain", macOS only)`);
    }
    const caFile = process.env.FASTPANEL_CA_FILE?.trim() || null;
    let caPem = null;
    if (caFile) {
        try {
            caPem = readFileSync(caFile, "utf8");
        }
        catch (err) {
            throw new Error(`FASTPANEL_CA_FILE: cannot read ${caFile}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return {
        baseUrl,
        readToken,
        writeToken,
        insecureTls: process.env.FASTPANEL_INSECURE_TLS === "1",
        caPem,
        caFile,
        timeoutMs: intEnv("FASTPANEL_TIMEOUT_MS", 30_000, 1_000, 600_000),
        ssh,
        passwordStore: store ? "keychain" : null,
        webBase: validateWebBase(process.env.FASTPANEL_WEB_BASE?.trim() || DEFAULT_WEB_BASE),
        uploadRoots: parseUploadRoots(process.env.FASTPANEL_UPLOAD_ROOT, homedir()),
    };
}
//# sourceMappingURL=config.js.map