#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { buildServer } from "./server.js";

let cfg: Config;
try {
  cfg = loadConfig();
} catch (e: any) {
  console.error(`cpanel-whm-mcp: ${e.message}\nSee https://github.com/tafarabi/cpanel-whm-mcp#configuration`);
  process.exit(1);
}

// Many servers use a self-signed certificate on :2087/:2083. Opt-in only; affects only this process.
if (cfg.insecureTls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const { server, toolNames } = buildServer(cfg);
await server.connect(new StdioServerTransport());
console.error(`cpanel-whm-mcp ready: ${cfg.auth} token, mode=${cfg.mode}, ${toolNames.length} tools`);
