import { z } from "zod";
import type { Client } from "./client.js";
import { relPath } from "./file-tools.js";
import { BOTH, optUser, resolveUser, type ToolDef } from "./tools.js";
import { domain } from "./validate.js";
import { genPassword } from "./write-tools.js";

const site = relPath.describe("WordPress folder relative to the account home, as wp_sites shows it, e.g. 'public_html'");
const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, "Plugin or theme slug, e.g. 'contact-form-7'");

/**
 * Runs wp-cli as the account's own user inside the site folder. The site path and any values travel as
 * positional arguments ($1, $2...), never inside the script text. --skip-plugins/--skip-themes keep a broken
 * plugin from crashing the repair tools themselves.
 */
export async function wp(c: Client, user: string, sitePath: string, script: string, args: string[] = [], timeoutMs = 300_000) {
  const prelude = 'cd "$HOME/$1" 2>/dev/null || { echo "Folder not found: $1" >&2; exit 3; }; [ -f wp-includes/version.php ] || { echo "No WordPress in $1" >&2; exit 3; }; W() { wp --skip-plugins --skip-themes --no-color "$@"; }; shift; ';
  return c.sshAs(user, ["bash", "-c", prelude + script, "_", sitePath, ...args], timeoutMs);
}

/** Splits "@@name\n...\n@@other\n..." output into sections. */
const sections = (out: string) =>
  Object.fromEntries(
    out
      .split(/^@@/m)
      .filter(Boolean)
      .map((chunk) => {
        const i = chunk.indexOf("\n");
        return [chunk.slice(0, i).trim(), chunk.slice(i + 1).trim()];
      }),
  );
const json = (s: string | undefined) => {
  try {
    return JSON.parse(s ?? "");
  } catch {
    return null;
  }
};

export const wpTools: ToolDef[] = [
  {
    name: "wp_sites",
    title: "Find WordPress sites",
    description: "Finds WordPress installs in an account's domain folders, with WordPress version. Works without SSH.",
    level: "read",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const d = await c.uapi(user, "DomainInfo", "domains_data");
      const entries = [d.main_domain, ...(d.addon_domains ?? []), ...(d.sub_domains ?? [])].filter(Boolean);
      const seen = new Set<string>();
      const sites = [];
      for (const e of entries) {
        const home: string = e.homedir ?? d.main_domain?.homedir;
        if (!e.documentroot?.startsWith(home + "/") || seen.has(e.documentroot)) continue;
        seen.add(e.documentroot);
        const rel = e.documentroot.slice(home.length + 1);
        const cfg = await c.uapi(user, "Fileman", "get_file_information", { path: `${rel}/wp-config.php`, show_hidden: 1 }).catch(() => null);
        if (!cfg) continue;
        const ver = await c.uapi(user, "Fileman", "get_file_content", { dir: `${rel}/wp-includes`, file: "version.php" }).catch(() => null);
        sites.push({ domain: e.domain, path: rel, version: ver?.content?.match(/\$wp_version\s*=\s*'([^']+)'/)?.[1] ?? "unknown" });
      }
      return { user, sites, note: sites.length ? undefined : "No wp-config.php found in this account's domain folders." };
    },
  },
  {
    name: "wp_status",
    title: "WordPress health",
    description:
      "One WordPress site: version and available update, plugins and themes (active, version, update), site URL, debug and maintenance mode, admin users. Needs SSH.",
    level: "read",
    auth: ["whm"],
    ssh: true,
    input: { path: site, user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const out = await wp(
        c,
        user,
        a.path,
        'echo; echo @@core; W core version; echo; echo @@update; W core check-update --format=json; echo; echo @@plugins; W plugin list --format=json --fields=name,status,version,update_version; ' +
          "echo; echo @@themes; W theme list --format=json --fields=name,status,version,update_version; echo; echo @@url; W option get siteurl; " +
          'echo; echo @@debug; W config get WP_DEBUG 2>/dev/null || echo unset; echo; echo @@maintenance; W maintenance-mode is-active >/dev/null 2>&1 && echo on || echo off; ' +
          "echo; echo @@admins; W user list --role=administrator --format=json --fields=user_login,user_email",
      );
      const s = sections(out);
      const upd = json(s.update);
      return {
        user,
        path: a.path,
        url: s.url,
        version: s.core,
        core_update: Array.isArray(upd) && upd.length ? upd[0].version : null,
        debug: s.debug === "1" || s.debug === "true",
        maintenance: s.maintenance === "on",
        plugins: json(s.plugins),
        themes: json(s.themes),
        admins: json(s.admins),
      };
    },
  },
  {
    name: "wp_update",
    title: "Update WordPress",
    description:
      "Update WordPress core, all plugins, all themes, or one plugin. Exports the database to ~/.wp-mcp-backups first. Needs SSH.",
    level: "write",
    auth: ["whm"],
    ssh: true,
    input: {
      path: site,
      target: z.enum(["core", "plugins", "themes", "plugin"]),
      plugin: slug.optional().describe("Needed when target is 'plugin'"),
      user: optUser,
      domain: domain.optional(),
    },
    async run(c, a) {
      if (a.target === "plugin" && !a.plugin) throw new Error("Give 'plugin' when target is 'plugin'.");
      const user = await resolveUser(c, a);
      const cmd = { core: "W core update && W core update-db", plugins: "W plugin update --all", themes: "W theme update --all", plugin: 'W plugin update "$1"' }[a.target as "core"];
      const out = await wp(
        c,
        user,
        a.path,
        // mysqldump is called directly: many hosts disable proc_open in PHP, which `wp db export` needs.
        // The DB password goes through MYSQL_PWD (visible only to this user and root), never the command line.
        'set -o pipefail; umask 077; mkdir -p "$HOME/.wp-mcp-backups"; b="$HOME/.wp-mcp-backups/$(basename "$PWD")-$(date +%Y%m%d-%H%M%S).sql"; ' +
          'n=$(W config get DB_NAME) && u=$(W config get DB_USER) && p=$(W config get DB_PASSWORD) && h=$(W config get DB_HOST) || exit 5; ' +
          'port=""; case "$h" in *:[0-9]*) port="--port=${h##*:}"; h="${h%%:*}";; esac; ' +
          'MYSQL_PWD="$p" mysqldump --single-transaction --no-tablespaces -u "$u" -h "$h" $port "$n" > "$b" || { rm -f "$b"; echo "Database backup failed; nothing was updated." >&2; exit 6; }; ' +
          'echo; echo @@backup; echo "$b"; echo @@result; ' + cmd + " 2>&1",
        a.plugin ? [a.plugin] : [],
        600_000,
      );
      const s = sections(out);
      return { user, path: a.path, target: a.target, plugin: a.plugin, db_backup: s.backup, output: (s.result ?? out).split("\n").slice(-15).join("\n") };
    },
  },
  {
    name: "wp_plugin",
    title: "Activate or deactivate plugin",
    description: "Activate or deactivate one plugin, e.g. to bring back a site a broken plugin took down. Needs SSH.",
    level: "write",
    auth: ["whm"],
    ssh: true,
    input: { path: site, plugin: slug, action: z.enum(["activate", "deactivate"]), user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const out = await wp(c, user, a.path, `W plugin ${a.action === "activate" ? "activate" : "deactivate"} "$1" 2>&1; W plugin get "$1" --field=status`, [a.plugin]);
      return { user, path: a.path, plugin: a.plugin, status: out.trim().split("\n").at(-1) };
    },
  },
  {
    name: "wp_settings",
    title: "WordPress debug and maintenance mode",
    description: "Turn WP_DEBUG (with logging to wp-content/debug.log, not shown to visitors) and/or maintenance mode on or off. Needs SSH.",
    level: "write",
    auth: ["whm"],
    ssh: true,
    input: { path: site, debug: z.boolean().optional(), maintenance: z.boolean().optional(), user: optUser, domain: domain.optional() },
    async run(c, a) {
      if (a.debug === undefined && a.maintenance === undefined) throw new Error("Give debug and/or maintenance.");
      const user = await resolveUser(c, a);
      const parts: string[] = [];
      if (a.debug !== undefined) {
        const v = a.debug ? "true" : "false";
        parts.push(`W config set WP_DEBUG ${v} --raw --type=constant`, `W config set WP_DEBUG_LOG ${v} --raw --type=constant`, "W config set WP_DEBUG_DISPLAY false --raw --type=constant");
      }
      if (a.maintenance !== undefined) parts.push(`W maintenance-mode ${a.maintenance ? "activate" : "deactivate"} 2>&1 || true`);
      await wp(c, user, a.path, "set -e; " + parts.join("; "));
      return { user, path: a.path, debug: a.debug, maintenance: a.maintenance, debug_log: a.debug ? `${a.path}/wp-content/debug.log` : undefined };
    },
  },
  {
    name: "wp_reset_admin_password",
    title: "Reset WordPress admin password",
    description: "Set a new password for a WordPress administrator (generated if not given). Returns it once. Needs SSH.",
    level: "write",
    auth: ["whm"],
    ssh: true,
    input: {
      path: site,
      login: z.string().min(1).max(60).regex(/^[A-Za-z0-9 _.@-]+$/).describe("Administrator login, from wp_status"),
      password: z.string().min(8).max(128).regex(/^\S+$/).optional(),
      user: optUser,
      domain: domain.optional(),
    },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const pass = a.password ?? genPassword();
      // Password passed as an argument, and wp-cli only accepts admins here.
      const out = await wp(c, user, a.path, 'W user get "$1" --field=roles | grep -qw administrator || { echo "Not an administrator: $1" >&2; exit 4; }; W user update "$1" --user_pass="$2" --skip-email', [a.login, pass]);
      return { user, path: a.path, login: a.login, password: pass, result: out.trim().split("\n").at(-1) };
    },
  },
];
