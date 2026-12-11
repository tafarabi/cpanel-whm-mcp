<div align="center">

# cpanel-whm-mcp

**Talk to your cPanel / WHM server through an AI assistant. Safely.**

Ask Claude, Cursor or any MCP-compatible AI agent about your hosting accounts in plain words,<br>
and let it do routine jobs for you. It can only look around until you allow more.

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D20-3c873a?style=flat-square)](https://nodejs.org) [![MCP](https://img.shields.io/badge/MCP-server-6f42c1?style=flat-square)](https://modelcontextprotocol.io) [![Default mode](https://img.shields.io/badge/default-read--only-0969da?style=flat-square)](#safety-first) [![Tested on](https://img.shields.io/badge/tested%20on-cPanel%2011.134-ff6c2c?style=flat-square)](#what-was-tested)

<img src="docs/demo.gif" alt="Demo: an AI agent lists the biggest accounts, finds an expired SSL certificate, starts AutoSSL and previews a database delete before asking for confirmation" width="860">

</div>

## What can you do with it?

Once connected, you just ask. For example:

| You ask | It does |
| --- | --- |
| "Which accounts use the most disk?" | Lists accounts sorted by disk use, with plan and owner |
| "Who owns example.com, and is it live on this server?" | Finds the account and checks where public DNS points |
| "Are any SSL certificates expired or about to expire?" | Shows each certificate, days left, and AutoSSL problems |
| "Is the server healthy?" | cPanel version, load average, services that are down |
| "Show me the DNS records of example.com" | Reads the zone, record by record |
| "Create an account for newclient.com on the 5gb plan" | Creates it and gives you the login *(write mode)* |
| "Add an A record for shop pointing to 203.0.113.7" | Changes the zone and shows before and after *(write mode)* |
| "Create info@example.com with a 2 GB mailbox" | Creates the mailbox and gives you the password *(write mode)* |
| "Suspend the account of unpaid.com" | Suspends it, with a reason *(write mode)* |
| "Delete the old database shop_old" | Shows what would be lost first, and deletes only after you say yes *(destructive mode)* |

Works for **server owners (root)**, **resellers** and **single cPanel accounts**. You connect with an API token, never a password.

## Safety first

Giving an AI agent a production hosting server needs limits, so they are built in:

| Guard | What it means |
| --- | --- |
| **Read-only by default** | Out of the box the agent can only look. Tools that change things are not loaded at all. |
| **Write needs your permission** | Set `CPANEL_MODE=write` to allow creating accounts, DNS changes, mailboxes, databases and so on. |
| **Deleting needs a second permission** | `CPANEL_MODE=destructive` enables deletes. Even then, every delete is a dry-run first: the agent sees exactly what would be lost and gets a one-time code. Nothing is deleted until a second call with that code, within 10 minutes. |
| **Account allow-list** | `CPANEL_ACCOUNTS=client1,client2` keeps the agent away from every other account, checked before any request is sent. |
| **Inputs are checked** | Usernames, domains, emails, IPs, record types and database names are validated. The SOA record can not be touched. |
| **Server text is treated as data** | Domain names, mailbox names and DNS text can never change what the agent is allowed to do. |
| **No secrets in URLs** | All API calls are POST, so passwords do not end up in server access logs. |

## Quick start

**1. Get an API token**

- Server owner or reseller: WHM, *Development*, *Manage API Tokens*, *Generate Token*.
- Single cPanel account: cPanel, *Security*, *Manage API Tokens*, *Create*.

**2. Add it to your AI app**

Claude Code, in one command:

```bash
claude mcp add cpanel \
  -e CPANEL_HOST=server.example.com \
  -e CPANEL_USER=root \
  -e CPANEL_TOKEN=YOUR_API_TOKEN \
  -- npx -y cpanel-whm-mcp
```

<details>
<summary><b>Claude Desktop</b></summary>

Settings, Developer, Edit Config, then add this to `claude_desktop_config.json` and restart Claude Desktop:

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

</details>

<details>
<summary><b>Cursor</b></summary>

Put the same `mcpServers` block as for Claude Desktop in `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project). Do not commit a file that contains your token.

</details>

<details>
<summary><b>Single cPanel account instead of WHM</b></summary>

Add `CPANEL_AUTH=cpanel` and use the account's own username:

```bash
claude mcp add cpanel -e CPANEL_HOST=example.com -e CPANEL_USER=myuser \
  -e CPANEL_TOKEN=YOUR_API_TOKEN -e CPANEL_AUTH=cpanel -- npx -y cpanel-whm-mcp
```

</details>

**3. Ask away.** Try "Which accounts use the most disk?".

Needs Node.js 20 or newer on the computer running your AI app.

### Allowing changes

Start small: allow writes for one test account only.

```bash
claude mcp add cpanel -e CPANEL_HOST=server.example.com -e CPANEL_USER=root \
  -e CPANEL_TOKEN=YOUR_API_TOKEN -e CPANEL_MODE=write -e CPANEL_ACCOUNTS=testacct \
  -- npx -y cpanel-whm-mcp
```

## Configuration

| Variable | Required | Meaning |
| --- | :---: | --- |
| `CPANEL_HOST` | yes | Server hostname or IP, e.g. `server.example.com` |
| `CPANEL_USER` | yes | `root`, a reseller username, or a cPanel username |
| `CPANEL_TOKEN` | yes | API token for that user |
| `CPANEL_AUTH` | | `whm` (default, root and resellers) or `cpanel` (one account) |
| `CPANEL_MODE` | | `read` (default), `write` or `destructive` |
| `CPANEL_ACCOUNTS` | | Comma list of usernames the agent may touch. Empty means all the token can see |
| `CPANEL_PORT` | | Defaults to 2087 for `whm`, 2083 for `cpanel` |
| `CPANEL_INSECURE_TLS` | | `1` to accept a self-signed certificate. Only if you must |

Tip: use a separate token for this tool so you can revoke it any time, and give it no more power than it needs (a reseller or single-account token where possible). A reseller token only ever sees the reseller's own accounts; cPanel itself enforces that.

## All tools

With a WHM token, tools that work on one account accept the `user` or any `domain` of that account. With a cPanel token they work on that account only, and WHM-only tools are hidden.

<details open>
<summary><b>Read</b>: always available (12)</summary>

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

</details>

<details>
<summary><b>Write</b>: needs <code>CPANEL_MODE=write</code> (12)</summary>

| Tool | Token | What it does |
| --- | --- | --- |
| `create_account` | WHM | New account; returns login and generated password |
| `change_plan` | WHM | Move an account to another plan |
| `suspend_account` | WHM | Suspend an account, with a reason |
| `unsuspend_account` | WHM | Lift a suspension |
| `reset_password` | WHM | New cPanel password, generated or given |
| `set_shell` | WHM | SSH shell on or off |
| `run_autossl` | both | Start an AutoSSL check for an account |
| `dns_update_records` | both | Add, edit and remove records in one step; shows before and after |
| `create_mailbox` | both | Email account with quota; returns the password |
| `create_forwarder` | both | Forward an address to another |
| `create_database` | both | Database, account prefix added, optional full grant |
| `create_database_user` | both | Database user, optional full access to one database |

</details>

<details>
<summary><b>Destructive</b>: needs <code>CPANEL_MODE=destructive</code>, always dry-run first (4)</summary>

| Tool | Token | What it does |
| --- | --- | --- |
| `terminate_account` | WHM | Delete an account with all files, mail, databases and DNS |
| `delete_database` | both | Delete one database |
| `delete_mailbox` | both | Delete one mailbox and its mail |
| `delete_dns_zone` | WHM | Delete a leftover zone that no account uses |

</details>

## What was tested

On cPanel and WHM 11.134 (CloudLinux 9), with a root WHM API token, over HTTPS, through a real MCP client:

- **Every read tool** against a live production server.
- **Every write and destructive tool** against a throwaway account made for the test, with the allow-list set to that account: create the account, change plan, suspend and unsuspend, reset password, toggle shell, run AutoSSL, add, edit and remove DNS records, create a mailbox, forwarder, database and database user, delete the mailbox and database, then terminate the account.
- **The safety model** on the same server: changes to real accounts outside the allow-list were refused, wrong and reused confirm codes were refused, and so were the SOA record and invalid values.

**Not tested yet:** reseller tokens, single cPanel account tokens, cPanel versions other than 11.134, and the final delete step of `delete_dns_zone` (unit tests only). Reports from other setups are very welcome: please [open an issue](https://github.com/tafarabi/cpanel-whm-mcp/issues).

`npm test` runs the unit tests on recorded, scrubbed API responses. No server needed.

## Limits and known issues

- Not included yet: file management, WordPress tools, malware scans, migrations.
- `check_domain_dns` uses the DNS of the computer running the tool. Behind Cloudflare or another proxy, the A record will not match the server.
- WHM API 1 does not expose server memory and disk totals, so `server_status` does not show them.
- On some servers WHM's `servicestatus` call writes text into its HTTP headers, which no strict HTTP client can read. `server_status` then shows version and load and says the service list is unavailable.
- `delete_dns_zone` only removes zones no account uses; cPanel refuses to delete the zone of a domain still on an account.
- `set_shell` turns shell on with whatever shell type the server is set to give (jailed or normal).

## Development

```bash
git clone https://github.com/tafarabi/cpanel-whm-mcp
cd cpanel-whm-mcp
npm install
npm run build
npm test
```

Issues and pull requests are welcome. Please keep new tools task-shaped (one real job each) and put anything that changes or deletes data behind the matching mode.

## License

MIT. Unofficial project, not affiliated with or endorsed by cPanel, L.L.C. "cPanel" and "WHM" are trademarks of cPanel, L.L.C.

<div align="center">
<br>

<a href="https://faraitltd.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/fara-it-fusion-logo-white.png">
    <img src="docs/fara-it-fusion-logo-black.png" alt="Fara IT Fusion Ltd." width="200">
  </picture>
</a>

Made by <a href="https://faraitltd.com">Fara IT Fusion Ltd.</a>

</div>
