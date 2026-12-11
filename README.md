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
2. **Write tools need `CPANEL_MODE=write`:** create account, change plan, suspend, reset password, shell, AutoSSL, DNS records, mailboxes, forwarders, databases.
3. **Destructive tools need `CPANEL_MODE=destructive`:** terminate account, delete database, delete mailbox, delete DNS zone. The first call never deletes anything. It returns exactly what would be lost (domains, databases, mailboxes, sizes) and a one-time code. Only a second call with that code, for the same target, within 10 minutes, deletes. A code is used up by any attempt, right or wrong.
4. **Allow-list.** `CPANEL_ACCOUNTS=testacct` limits every tool that touches an account to those accounts, checked before any request is sent, dry-runs included. Accounts outside it are also hidden from `list_accounts`. `create_account` can only create usernames on the list.
5. **Server output is data.** Domain names, mailbox names and DNS text can contain text aimed at the agent. The server tells the client to treat all tool output as data. Tool availability never depends on anything the server returns.
6. **Arguments are validated** (usernames, domains, emails, IPs, record types, database names) before they reach the API. The DNS tool refuses to touch the SOA record.
7. **No secrets in URLs.** All API calls are POST, so passwords set by the tools do not land in server access logs. Generated passwords are returned once, in the tool result.

A safe way to start with write access, limited to one account:

```bash
claude mcp add cpanel -e CPANEL_HOST=server.example.com -e CPANEL_USER=root \
  -e CPANEL_TOKEN=YOUR_API_TOKEN -e CPANEL_MODE=write -e CPANEL_ACCOUNTS=testacct \
  -- npx -y cpanel-whm-mcp
```

Also give the token no more power than it needs: a reseller or single-account token where possible, and a separate token for this tool so you can revoke it.

## Tools

With a WHM token, per-account tools take `user` or any `domain` of the account. With a cPanel token they act on that account only, and WHM-only tools are not offered.

**Read** (always available)

| Tool | Token | What it does |
| --- | --- | --- |
| `server_status` | WHM | cPanel version, load average, enabled services that are down |
| `list_accounts` | WHM | Accounts with plan, owner, disk, suspended; search; sort by disk |
| `account_details` | both | Owner, plan, IP, shell, suspension, disk and inode use vs limits |
| `find_domain_owner` | WHM | Which account owns a domain |
| `list_plans` | WHM | Hosting plans with their limits |
| `list_domains` | both | Main, addon, parked and subdomains of an account |
| `dns_zone` | both | Records of a zone with line numbers, optionally one type |
| `check_domain_dns` | both | Does public DNS point the domain at this server |
| `ssl_status` | both | Certificates, days to expiry, AutoSSL problems |
| `email_overview` | both | Mailboxes with size and quota, forwarders |
| `list_databases` | both | Databases with size and users, users with no database |
| `list_backups` | both | Backups cPanel knows about for an account |

**Write** (`CPANEL_MODE=write`)

| Tool | Token | What it does |
| --- | --- | --- |
| `create_account` | WHM | New account; returns login and generated password |
| `change_plan` | WHM | Move an account to another plan |
| `suspend_account`, `unsuspend_account` | WHM | Suspend or lift a suspension, with a reason |
| `reset_password` | WHM | New cPanel password, generated or given |
| `set_shell` | WHM | SSH shell on or off |
| `run_autossl` | both | Start an AutoSSL check for an account |
| `dns_update_records` | both | Add, edit and remove records in one step; shows before and after |
| `create_mailbox`, `create_forwarder` | both | Email account (with quota) or forwarder |
| `create_database`, `create_database_user` | both | Database and user, prefix added, optional full grant |

**Destructive** (`CPANEL_MODE=destructive`, dry-run and code first)

| Tool | Token | What it does |
| --- | --- | --- |
| `terminate_account` | WHM | Delete an account with all files, mail, databases and DNS |
| `delete_database` | both | Delete one database |
| `delete_mailbox` | both | Delete one mailbox and its mail |
| `delete_dns_zone` | WHM | Delete a leftover zone no account uses |

## What was tested

On cPanel and WHM 11.134 (CloudLinux 9), with a root WHM API token, over HTTPS, through a real MCP client:

- Every read tool against a production server.
- Every write and destructive tool against a throwaway account made for the test, with `CPANEL_ACCOUNTS` set to that account. The run created the account, changed plan, suspended and unsuspended, reset password, toggled shell, ran AutoSSL, added, edited and removed DNS records, created a mailbox, forwarder, database and database user, deleted the mailbox and database, then terminated the account. `delete_dns_zone` was run live only up to its refusal for a zone still in use; its delete path is covered by unit tests only.
- Safety checks on the same server: write and destructive calls on real accounts outside the allow-list were refused (before any request when the account was named, or after one read-only owner lookup when only a domain was given), wrong and reused confirm codes were refused, and the SOA record and invalid values were refused.

Not tested yet: a reseller token, a cPanel-only token, cPanel versions other than 11.134.

`npm test` runs unit tests on recorded, scrubbed API responses. No server needed.

Reports from other versions and roles are very welcome: open an issue.

## Limits and known issues

- No file management, WordPress tools, malware scanning or migrations yet.
- `check_domain_dns` uses the DNS resolver of the machine running the tool. Behind Cloudflare or another proxy the A record will not match the server.
- Server memory and disk totals are not exposed by WHM API 1, so `server_status` does not show them.
- On some servers WHM's `servicestatus` call writes service check text into its HTTP headers, which no strict HTTP client can read. `server_status` then reports version and load and says the service list is unavailable.
- `delete_dns_zone` only deletes zones no account uses. cPanel refuses to delete the zone of a domain that is still on an account.
- `set_shell` turns shell on with whatever shell type the server is configured to give (jailed or normal).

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
