# cpanel-whm-mcp

An MCP server that lets AI agents (Claude Code, Claude Desktop, Cursor and others) inspect and manage cPanel / WHM hosting, read-only unless you opt in.

Unofficial. Not affiliated with or endorsed by cPanel, L.L.C. "cPanel" and "WHM" are their trademarks.

## Demo

```text
You:    Which accounts use the most disk, and is SSL fine on the biggest one?

Agent:  [list_accounts sort=disk limit=3]
        1. bravo    85 GB   plan prestige
        2. delta    26 GB   plan 5gb
        3. echo     23 GB   plan prestige
        [ssl_status user=bravo]
        bravo.example: Let's Encrypt via AutoSSL, expires 2027-02-14 (65 days left).
        AutoSSL problem: mail.bravo.example is not pointed at this server.
```

## Install

Needs Node.js 20 or newer and an API token (no passwords).

```bash
npx -y cpanel-whm-mcp
```

You normally do not run it yourself: your AI client starts it. Pick your client below.

### Claude Code

```bash
claude mcp add cpanel \
  -e CPANEL_HOST=server.example.com \
  -e CPANEL_USER=root \
  -e CPANEL_TOKEN=YOUR_API_TOKEN \
  -- npx -y cpanel-whm-mcp
```

### Claude Desktop

Settings, Developer, Edit Config, then add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "cpanel": {
      "command": "npx",
      "args": ["-y", "cpanel-whm-mcp"],
      "env": {
        "CPANEL_HOST": "server.example.com",
        "CPANEL_USER": "root",
        "CPANEL_TOKEN": "YOUR_API_TOKEN"
      }
    }
  }
}
```

### Cursor

Same block as Claude Desktop, in `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project). Do not commit a file that contains your token.

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `CPANEL_HOST` | yes | Server hostname or IP, e.g. `server.example.com` |
| `CPANEL_USER` | yes | `root`, a reseller username, or a cPanel username |
| `CPANEL_TOKEN` | yes | API token for that user |
| `CPANEL_AUTH` | no | `whm` (default, for root and resellers) or `cpanel` (a single cPanel account) |
| `CPANEL_MODE` | no | `read` (default), `write` or `destructive`. See safety model |
| `CPANEL_ACCOUNTS` | no | Comma list of usernames the tools may touch, e.g. `client1,client2`. Empty means all the token can see |
| `CPANEL_PORT` | no | Defaults to 2087 for `whm`, 2083 for `cpanel` |
| `CPANEL_INSECURE_TLS` | no | `1` to accept a self-signed certificate on the API port. Only if you must |

### Getting a token

- Root or reseller: WHM, Development, Manage API Tokens, Generate Token. Use `CPANEL_AUTH=whm`.
- Single account: cPanel, Security, Manage API Tokens, Create. Use `CPANEL_AUTH=cpanel` and that account's username.

A reseller token only sees the reseller's own accounts. That is enforced by cPanel itself, not by this tool.

## Safety model

Letting an agent loose on a production host is a bad idea without limits. So:

1. **Read-only by default.** With `CPANEL_MODE` unset, only read tools exist. The agent cannot change anything because the write tools are not registered at all, not merely refused.
2. **Write tools need `CPANEL_MODE=write`.** (Coming in 0.2: create account, suspend, DNS records, AutoSSL, mailboxes, databases.)
3. **Destructive tools need `CPANEL_MODE=destructive`** and run as a dry-run first that shows exactly what would be removed. (Coming: terminate account, delete database, mailbox, zone.)
4. **Allow-list.** `CPANEL_ACCOUNTS=testacct` limits every per-account tool to those accounts, checked before any request is sent. Accounts outside it are also hidden from `list_accounts`.
5. **Server output is data.** Domain names, mailbox names and DNS text can contain text aimed at the agent. The server tells the client to treat all tool output as data. Tool availability never depends on anything the server returns.
6. **Arguments are validated** (usernames, domains, record types) before they reach the API.

Also give the token no more power than it needs: a reseller or single-account token where possible, and a separate token for this tool so you can revoke it.

## Tools (0.1, all read-only)

| Tool | Token | What it answers |
| --- | --- | --- |
| `server_status` | WHM | cPanel version, load average, enabled services that are down |
| `list_accounts` | WHM | Accounts with plan, owner, disk, suspended; search; sort by disk |
| `account_details` | both | Owner, plan, IP, shell, suspension, disk and inode use vs limits |
| `find_domain_owner` | WHM | Which account owns a domain |
| `list_domains` | both | Main, addon, parked and subdomains of an account |
| `dns_zone` | both | Records of a zone, optionally one type |
| `check_domain_dns` | both | Does public DNS point the domain at this server |
| `ssl_status` | both | Certificates, days to expiry, AutoSSL problems |
| `email_overview` | both | Mailboxes with size and quota, forwarders |
| `list_databases` | both | Databases with size and users, users with no database |
| `list_backups` | both | Backups cPanel knows about for an account |

With a WHM token, per-account tools take `user` or any `domain` of the account. With a cPanel token they act on that account only.

## What was tested

- cPanel and WHM 11.134 on CloudLinux 9, as root.
- All 11 tools were run against that server. The tool logic was checked through the server's own `whmapi1` command, not yet through the HTTPS API with a token.
- Not tested yet: a reseller token, a cPanel-only token, WHM versions other than 11.134.
- `npm test` runs unit tests on recorded, scrubbed API responses. No server needed.

Reports from other versions and roles are very welcome: open an issue.

## Limits

- No file management, WordPress tools, malware scanning or migrations yet.
- `check_domain_dns` uses the DNS resolver of the machine running the tool. Behind Cloudflare or another proxy the A record will not match the server.
- Server memory and disk totals are not exposed by WHM API 1, so `server_status` does not show them.

## Development

```bash
git clone https://github.com/tafarabi/cpanel-whm-mcp
cd cpanel-whm-mcp
npm install
npm run build
npm test
```

## License

MIT. Made by [Fara IT Fusion Ltd.](https://faraitltd.com)
