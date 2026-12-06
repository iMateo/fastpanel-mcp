#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { FastPanelClient } from "./client.js";
import { SshClient } from "./ssh.js";
import { PasswordStore } from "./vault.js";
import { registerTools } from "./tools.js";
async function main() {
    const config = loadConfig();
    // stderr only — stdout is the MCP stdio channel.
    if (config.insecureTls) {
        process.stderr.write("[fastpanel-mcp] WARNING: FASTPANEL_INSECURE_TLS=1 — panel TLS certificate is NOT verified; API tokens " +
            "are exposed to anyone who can intercept the connection. Prefer FASTPANEL_CA_FILE=<panel cert PEM>.\n");
    }
    const client = new FastPanelClient(config);
    const ssh = new SshClient(config);
    const vault = new PasswordStore(config);
    const server = new McpServer({
        name: "fastpanel-mcp",
        version: "1.3.1",
    });
    registerTools(server, client, ssh, vault, config);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    const shutdown = async () => {
        await client.close();
        await server.close();
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}
main().catch((err) => {
    console.error("[fastpanel-mcp] fatal:", err);
    process.exit(1);
});
//# sourceMappingURL=index.js.map