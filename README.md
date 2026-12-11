<div align="center">

# cpanel-whm-mcp

**Talk to your cPanel / WHM server through an AI assistant. Safely.**

Ask Claude, Cursor or any MCP-compatible AI agent about your hosting in plain words, and let it handle<br>
accounts, DNS, SSL, email, databases, files, WordPress, malware and migrations.<br>
It can only look around until you allow more.

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D20-3c873a?style=flat-square)](https://nodejs.org) [![MCP](https://img.shields.io/badge/MCP-server-6f42c1?style=flat-square)](https://modelcontextprotocol.io) [![Tools](https://img.shields.io/badge/tools-45-0969da?style=flat-square)](#all-tools) [![Default mode](https://img.shields.io/badge/default-read--only-1f6feb?style=flat-square)](#safety-first) [![Tested on](https://img.shields.io/badge/tested%20on-cPanel%2011.134-ff6c2c?style=flat-square)](#what-was-tested)

<img src="docs/demo.gif" alt="Demo: an AI agent runs a health check (server load, disk, memory, malware, outdated WordPress plugins), updates the plugins after a database backup, and previews a malware cleanup before asking for confirmation" width="860">

</div>

## At a glance

| Area | What it covers |
| --- | --- |
| **Accounts** | List, search, biggest disk users, create, change plan, suspend, reset password, shell access, terminate |
| **Domains and DNS** | Who owns a domain, is it live here (Cloudflare aware), read and edit zone records, remove domains |
| **SSL** | Certificate expiry per domain, AutoSSL problems, run AutoSSL |
| **Email** | Mailboxes with size and quota, forwarders, create and delete |
| **Databases** | Sizes and users, create databases and users, delete |
| **Files** | Browse, read and edit text files with automatic backups, delete into a trash folder |
| **WordPress** | Find sites, health check, updates with database backup, plugin on or off, debug and maintenance mode, admin password |
| **Security** | Imunify360 malware findings, scans and cleanup |
| **Migrations** | Copy accounts from another cPanel server, with a preview of sizes and conflicts |
| **Server** | cPanel version, load, disk space, memory, services that are down |

## What can you do with it?

Once connected, you just ask. For example:

| You ask | It does |
| --- | --- |
| "Which accounts use the most disk?" | Lists accounts sorted by disk use, with plan and owner |
| "Who owns example.com, and is it live on this server?" | Finds the account and checks where public DNS points |
| "Are any SSL certificates expired or about to expire?" | Shows each certificate, days left, and AutoSSL problems |
| "Is the server healthy?" | cPanel version, load, disk space, memory, services that are down |
| "Show me the DNS records of example.com" | Reads the zone, record by record |
| "Create an account for newclient.com on the 5gb plan" | Creates it and gives you the login *(write mode)* |
| "Add an A record for shop pointing to 203.0.113.7" | Changes the zone and shows before and after *(write mode)* |
| "Create info@example.com with a 2 GB mailbox" | Creates the mailbox and gives you the password *(write mode)* |
| "Suspend the account of unpaid.com" | Suspends it, with a reason *(write mode)* |
| "Which WordPress sites need updates?" | Lists WordPress installs, versions, plugins with updates waiting |
| "Update the plugins on shop.com" | Backs up the database, then updates *(write mode)* |
| "The site shows a white screen, turn off the plugin that broke it" | Deactivates one plugin *(write mode)* |
| "Which accounts have malware?" | Imunify360 findings, most infected accounts first |
| "Show me the .htaccess of example.com" | Reads the file; edits keep a backup of the old version *(write mode)* |
| "Move client1 and client2 over from my old server" | Previews sizes and conflicts, then copies the accounts *(write mode)* |
| "Delete the old database shop_old" | Shows what would be lost first, and deletes only after you say yes *(destructive mode)* |

Works for **server owners (root)**, **resellers** and **single cPanel accounts**. You connect with an API token, never a password. A few extras (memory, WordPress repairs, malware scans, shell type, safe file delete) use an optional root SSH key.

## Safety first

Giving an AI agent a production hosting server needs limits, so they are built in:

| Guard | What it means |
| --- | --- |
| **Read-only by default** | Out of the box the agent can only look. Tools that change things are not loaded at all. |
| **Write needs your permission** | Set `CPANEL_MODE=write` to allow creating accounts, DNS changes, mailboxes, databases and so on. |
| **Deleting needs a second permission** | `CPANEL_MODE=destructive` enables deletes. Even then, every delete is a dry-run first: the agent sees exactly what would be lost and gets a one-time code. Nothing is deleted until a second call with that code, within 10 minutes. |
| **Account allow-list** | `CPANEL_ACCOUNTS=client1,client2` keeps the agent away from every other account, checked before any request is sent. |
| **Inputs are checked** | Usernames, domains, emails, IPs, record types and database names are validated. The SOA record can not be touched. |
| **Backups before risky changes** | WordPress updates dump the database first. File edits keep the previous version. Deleted files go to a trash folder, not into the void. |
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
<summary><b>Root server with the SSH extras</b> (memory, WordPress, malware, file delete)</summary>

Add the path to a root SSH private key that can log in to the server:

```bash
claude mcp add cpanel -e CPANEL_HOST=server.example.com -e CPANEL_USER=root \
  -e CPANEL_TOKEN=YOUR_API_TOKEN -e CPANEL_SSH_KEY=/home/you/.ssh/server_key \
  -- npx -y cpanel-whm-mcp
```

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
| `CPANEL_SSH_KEY` | | Path to a root SSH private key. Turns on the SSH extras below |
| `CPANEL_SSH_USER` | | Defaults to `root` |
| `CPANEL_SSH_PORT` | | Defaults to `22` |
| `CPANEL_SSH_HOST` | | Defaults to `CPANEL_HOST` |

### Optional SSH extras

The cPanel API can not do everything. With `CPANEL_SSH_KEY` set (root servers only), you also get: server memory, choosing a jailed or normal shell, WordPress health and repairs through wp-cli, Imunify360 malware tools, and deleting files into a trash folder. Without it, those tools are simply not offered. Every command is fixed in the code, values are passed as separate quoted arguments, and WordPress commands run as the account's own user, not root.

Tip: use a separate token for this tool so you can revoke it any time, and give it no more power than it needs (a reseller or single-account token where possible). A reseller token only ever sees the reseller's own accounts; cPanel itself enforces that.

## All tools

With a WHM token, tools that work on one account accept the `user` or any `domain` of that account. With a cPanel token they work on that account only, and WHM-only tools are hidden. Tools marked *SSH* appear only when `CPANEL_SSH_KEY` is set.

<details open>
<summary><b>Read</b>: always available (19)</summary>

| Tool | Needs | What it does |
| --- | --- | --- |
| `server_status` | WHM | cPanel version, load, disk per partition, services down, memory *(SSH)* |
| `list_accounts` | WHM | Accounts with plan, owner, disk, suspended; search; sort by disk |
| `account_details` | | Owner, plan, IP, shell, suspension, disk and inode use vs limits |
| `find_domain_owner` | WHM | Which account owns a domain |
| `list_plans` | WHM | Hosting plans with their limits |
| `list_domains` | | Main, addon, parked and subdomains of an account |
| `dns_zone` | | Records of a zone with line numbers, optionally one type |
| `check_domain_dns` | | Does public DNS point the domain here; spots Cloudflare |
| `ssl_status` | | Certificates, days to expiry, AutoSSL problems |
| `email_overview` | | Mailboxes with size and quota, forwarders |
| `list_databases` | | Databases with size and users, users with no database |
| `list_backups` | | Backups cPanel knows about for an account |
| `list_files` | | Files in a folder with size, date, permissions |
| `read_file` | | Read a text file up to 1 MB |
| `wp_sites` | | WordPress installs and their versions |
| `wp_status` | WHM, SSH | Updates, plugins, themes, debug, maintenance, admins |
| `malware_overview` | WHM, SSH | Infected accounts according to Imunify360 |
| `malware_findings` | WHM, SSH | Infected files of one account |
| `migration_status` | WHM | Progress and log of an account migration |

</details>

<details>
<summary><b>Write</b>: needs <code>CPANEL_MODE=write</code> (19)</summary>

| Tool | Needs | What it does |
| --- | --- | --- |
| `create_account` | WHM | New account; returns login and generated password |
| `change_plan` | WHM | Move an account to another plan |
| `suspend_account` | WHM | Suspend an account, with a reason |
| `unsuspend_account` | WHM | Lift a suspension |
| `reset_password` | WHM | New cPanel password, generated or given |
| `set_shell` | WHM | Shell off or on; jailed or normal *(SSH)* |
| `run_autossl` | | Start an AutoSSL check for an account |
| `dns_update_records` | | Add, edit and remove records in one step; shows before and after |
| `create_mailbox` | | Email account with quota; returns the password |
| `create_forwarder` | | Forward an address to another |
| `create_database` | | Database, account prefix added, optional full grant |
| `create_database_user` | | Database user, optional full access to one database |
| `write_file` | | Create or replace a text file; old version kept as `.bak` |
| `migrate_accounts` | WHM | Copy accounts from another cPanel server; preview first |
| `wp_update` | WHM, SSH | Update core, plugins or themes, after a database backup |
| `wp_plugin` | WHM, SSH | Activate or deactivate one plugin |
| `wp_settings` | WHM, SSH | Debug logging and maintenance mode on or off |
| `wp_reset_admin_password` | WHM, SSH | New password for a WordPress administrator |
| `malware_scan` | WHM, SSH | Start an Imunify360 scan of an account |

</details>

<details>
<summary><b>Destructive</b>: needs <code>CPANEL_MODE=destructive</code>, always dry-run first (7)</summary>

| Tool | Needs | What it does |
| --- | --- | --- |
| `terminate_account` | WHM | Delete an account with all files, mail, databases and DNS |
| `remove_domain` | WHM | Remove an addon, alias or subdomain from its account; files stay |
| `delete_database` | | Delete one database |
| `delete_mailbox` | | Delete one mailbox and its mail |
| `delete_dns_zone` | WHM | Delete a leftover zone that no account uses |
| `delete_file` | WHM, SSH | Move a file or folder to `~/.trash-mcp` |
| `malware_cleanup` | WHM, SSH | Let Imunify360 clean infected files (it keeps originals) |

</details>

## What was tested

On cPanel and WHM 11.134 (CloudLinux 9, LiteSpeed, Imunify360), with a root WHM API token and a root SSH key, over HTTPS, through a real MCP client:

- **Every read tool** against a live production server.
- **Every write and destructive tool except migrations** against a throwaway account made for the test, with the allow-list set to that account. This included a throwaway WordPress site for the WordPress tools (status, plugin update with database backup, plugin deactivate, debug and maintenance mode, admin password reset).
- **The safety model** on the same server: changes to real accounts outside the allow-list were refused, wrong and reused confirm codes were refused, and so were the SOA record, paths with `..`, cPanel system folders and invalid values.

**Not tested yet:** account migrations (needs a second server; unit tests only), reseller tokens, single cPanel account tokens, cPanel versions other than 11.134, and the final delete step of `delete_dns_zone` (unit tests only). Reports from other setups are very welcome: please [open an issue](https://github.com/tafarabi/cpanel-whm-mcp/issues).

`npm test` runs the unit tests on recorded, scrubbed API responses. No server needed.

## Limits and known issues

- Memory, jailed or normal shell, WordPress repairs, malware tools and file delete need the optional root SSH key; the cPanel API has no calls for them.
- Malware tools need Imunify360 on the server. ClamAV is not supported.
- `check_domain_dns` can not see the origin server behind Cloudflare; it says so and tells you where to check.
- `delete_file` does not use cPanel's own trash: in testing, its API moved the whole parent folder instead of the one file.
- On some servers WHM's `servicestatus` call writes text into its HTTP headers. The tool reads such responses with a lenient fallback.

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
