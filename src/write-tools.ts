import { randomBytes } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { z } from "zod";
import type { Client } from "./client.js";
import { b64, BOTH, optUser, resolveUser, type ToolDef } from "./tools.js";
import { domain, username } from "./validate.js";

const SLOW = 600_000; // createacct / removeacct reload DNS and services and can take minutes

const password = z.string().min(8).max(128).regex(/^[^\s]+$/, "No spaces").optional().describe("Leave empty to generate a strong one");
const email = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.string().max(254).regex(/^[a-z0-9._%+-]{1,64}@[a-z0-9.-]+\.[a-z0-9-]{2,63}$/, "Invalid email address"));
const dbName = z.string().regex(/^[a-z0-9_]{1,64}$/, "Database names: lowercase letters, digits, underscore");
const plan = z.string().min(1).max(64).regex(/^[A-Za-z0-9 _.-]+$/, "Invalid plan name");

export const genPassword = () => `${randomBytes(15).toString("base64url")}#7aZ`;

/** Account to act on, checked against the allow-list (WHM calls do not go through Client.uapi). */
async function target(c: Client, a: { user?: string; domain?: string }) {
  const user = await resolveUser(c, a);
  c.assertAccount(user);
  return user;
}

/** Adds the account's MySQL prefix (e.g. "client_") when the name lacks it. */
async function prefixed(c: Client, user: string, name: string) {
  const r = await c.uapi(user, "Mysql", "get_restrictions");
  const pre: string = r?.prefix ?? "";
  return pre && !name.startsWith(pre) ? pre + name : name;
}

// ---------- confirm codes for destructive tools ----------
// A destructive call without confirm_code is a dry-run: it returns what would be removed and a one-time code.
// Only a second call with that code, for the same target, within 10 minutes, does the deletion.
const pending = new Map<string, { key: string; expires: number }>();

export function issueCode(key: string) {
  const code = randomBytes(3).toString("hex");
  pending.set(code, { key, expires: Date.now() + 600_000 });
  return code;
}
export function takeCode(code: string, key: string) {
  const p = pending.get(code);
  pending.delete(code);
  if (!p || p.key !== key || p.expires < Date.now()) {
    throw new Error("confirm_code is wrong, expired or for another target. Call again without confirm_code to get a fresh preview.");
  }
}

export async function guarded(key: string, code: string | undefined, preview: () => Promise<object>, act: () => Promise<object>) {
  if (!code) {
    return {
      dry_run: true,
      would_delete: await preview(),
      confirm_code: issueCode(key),
      next: "Nothing was deleted. Show this to the user. If they agree, call the same tool with the same arguments plus confirm_code (valid 10 minutes, once).",
    };
  }
  takeCode(code, key);
  return { deleted: true, ...(await act()) };
}

export const confirm = z.string().regex(/^[0-9a-f]{6}$/).optional().describe("Leave empty first: you get a dry-run preview and a code. Pass the code to really delete.");

// ---------- DNS helpers ----------
const RTYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "SRV", "CAA", "NS"] as const;
const recordInput = z.object({
  name: z.string().min(1).max(253).regex(/^[A-Za-z0-9_.*@-]+$/, "Invalid record name").describe("Relative ('www', '@') or full ('www.example.com.')"),
  type: z.enum(RTYPES),
  value: z.string().min(1).max(2048).regex(/^[^\r\n]+$/, "Single line only").describe("A: IP. MX: '10 mail.example.com'. SRV: 'prio weight port target'. CAA: '0 issue letsencrypt.org'. TXT: the text"),
  ttl: z.number().int().min(60).max(604800).default(14400),
});
type RecordInput = z.infer<typeof recordInput>;

function toRecord(zone: string, r: RecordInput) {
  const v = r.value.trim();
  if (r.type === "A" && !isIPv4(v)) throw new Error(`A record value must be an IPv4 address: ${v}`);
  if (r.type === "AAAA" && !isIPv6(v)) throw new Error(`AAAA record value must be an IPv6 address: ${v}`);
  let data: string[];
  if (r.type === "MX" || r.type === "SRV") data = v.split(/\s+/);
  else if (r.type === "CAA") {
    const [flag, tag, ...rest] = v.split(/\s+/);
    data = [flag, tag, rest.join(" ").replace(/^"|"$/g, "")];
  } else if (r.type === "TXT") data = [v.replace(/^"|"$/g, "")];
  else data = [v];
  const name = r.name === "@" ? `${zone}.` : r.name;
  return { dname: name, ttl: r.ttl, record_type: r.type, data };
}

async function readZone(c: Client, user: string, zone: string) {
  const recs: any[] = await c.uapi(user, "DNS", "parse_zone", { zone });
  const soa = recs.find((r) => r.record_type === "SOA");
  if (!soa) throw new Error(`No SOA record in zone ${zone}`);
  const byLine = new Map<number, any>();
  for (const r of recs) if (r.type === "record") byLine.set(r.line_index, { line: r.line_index, name: b64(r.dname_b64), type: r.record_type, ttl: r.ttl, value: (r.data_b64 ?? []).map(b64).join(r.record_type === "TXT" ? "" : " ") });
  return { serial: b64(soa.data_b64[2]), byLine };
}

export const writeTools: ToolDef[] = [
  {
    name: "list_plans",
    title: "List hosting plans",
    description: "Hosting plans (packages) available to this WHM token, with disk quota and limits. Use before create_account or change_plan.",
    level: "read",
    auth: ["whm"],
    input: {},
    async run(c) {
      const d = await c.whm("listpkgs");
      return { plans: (d.pkg ?? []).map((p: any) => ({ name: p.name, disk_mb: p.QUOTA, bandwidth_mb: p.BWLIMIT, addons: p.MAXADDON, email_accounts: p.MAXPOP, databases: p.MAXSQL, shell: p.HASSHELL === "y" || p.HASSHELL === 1 })) };
    },
  },

  // ---------------- write: accounts (WHM) ----------------
  {
    name: "create_account",
    title: "Create cPanel account",
    description: "Create a new cPanel account. Returns the login and password once: pass them to the user. Can take a few minutes.",
    level: "write",
    auth: ["whm"],
    input: {
      user: username.describe("New username, lowercase letters and digits, max 16"),
      domain: domain.describe("Main domain of the new account"),
      plan: plan.optional().describe("Plan name from list_plans. Server default if empty"),
      contact_email: email.optional(),
      password,
    },
    async run(c, a) {
      c.assertAccount(a.user);
      const pass = a.password ?? genPassword();
      const d = await c.whm("createacct", { username: a.user, domain: a.domain, plan: a.plan, contactemail: a.contact_email, password: pass }, SLOW);
      return {
        created: true,
        user: a.user,
        domain: a.domain,
        password: pass,
        ip: d.ip,
        nameservers: [d.nameserver, d.nameserver2, d.nameserver3, d.nameserver4].filter(Boolean),
        cpanel_url: `https://${a.domain}:2083`,
        note: "DNS and AutoSSL finish in the background. The domain must point at ip (or use these nameservers) before SSL can be issued.",
      };
    },
  },
  {
    name: "change_plan",
    title: "Change account plan",
    description: "Move an account to another hosting plan (package).",
    level: "write",
    auth: ["whm"],
    input: { user: optUser, domain: domain.optional(), plan },
    async run(c, a) {
      const user = await target(c, a);
      await c.whm("changepackage", { user, pkg: a.plan });
      return { user, plan: a.plan };
    },
  },
  {
    name: "suspend_account",
    title: "Suspend account",
    description: "Suspend an account (site, mail and logins stop; data is kept). Reverse with unsuspend_account.",
    level: "write",
    auth: ["whm"],
    input: { user: optUser, domain: domain.optional(), reason: z.string().max(200).regex(/^[^\r\n]*$/).optional() },
    async run(c, a) {
      const user = await target(c, a);
      await c.whm("suspendacct", { user, reason: a.reason });
      return { user, suspended: true };
    },
  },
  {
    name: "unsuspend_account",
    title: "Unsuspend account",
    description: "Lift a suspension.",
    level: "write",
    auth: ["whm"],
    input: { user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await target(c, a);
      await c.whm("unsuspendacct", { user });
      return { user, suspended: false };
    },
  },
  {
    name: "reset_password",
    title: "Reset account password",
    description: "Set a new cPanel login password. Returns it once.",
    level: "write",
    auth: ["whm"],
    input: { user: optUser, domain: domain.optional(), password },
    async run(c, a) {
      const user = await target(c, a);
      const pass = a.password ?? genPassword();
      await c.whm("passwd", { user, password: pass });
      return { user, password: pass };
    },
  },
  {
    name: "set_shell",
    title: "Set SSH shell",
    description:
      "Turn SSH shell access off, or on as 'jailed' (restricted, safer) or 'normal' (full bash). Choosing jailed or normal explicitly needs SSH; 'on' without SSH gives the server's default type.",
    level: "write",
    auth: ["whm"],
    input: {
      user: optUser,
      domain: domain.optional(),
      shell: z.enum(["off", "on", "jailed", "normal"]).describe("on: server default type; jailed and normal need SSH"),
    },
    async run(c, a) {
      const user = await target(c, a);
      await c.whm("modifyacct", { user, HASSHELL: a.shell === "off" ? 0 : 1 }, SLOW);
      if (a.shell === "jailed" || a.shell === "normal") {
        const path = a.shell === "normal" ? "/bin/bash" : "/usr/local/cpanel/bin/jailshell";
        await c.ssh(["usermod", "-s", path, user]);
      }
      const s = (await c.whm("accountsummary", { user })).acct?.[0];
      return { user, shell: s?.shell };
    },
  },
  {
    name: "run_autossl",
    title: "Run AutoSSL",
    description: "Start an AutoSSL check for one account (issues or renews free certificates). Runs in the background; check ssl_status after a few minutes.",
    level: "write",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await target(c, a);
      if (c.isWhm) await c.whm("start_autossl_check_for_one_user", { username: user });
      else await c.uapi(user, "SSL", "start_autossl_check");
      return { user, started: true };
    },
  },

  // ---------------- write: DNS ----------------
  {
    name: "dns_update_records",
    title: "Add, edit or remove DNS records",
    description:
      "Change records in one zone in a single step. Get line numbers from dns_zone. SOA can not be changed here. Returns the records before and after.",
    level: "write",
    auth: BOTH,
    input: {
      domain: domain.describe("Zone name"),
      user: optUser,
      add: z.array(recordInput).max(50).default([]),
      edit: z.array(recordInput.extend({ line: z.number().int().min(0) })).max(50).default([]),
      remove: z.array(z.number().int().min(0)).max(50).default([]).describe("Line numbers to delete"),
    },
    async run(c, a) {
      if (!a.add.length && !a.edit.length && !a.remove.length) throw new Error("Nothing to do: give add, edit or remove.");
      const user = await resolveUser(c, a);
      const zone = await readZone(c, user, a.domain);
      const before: any[] = [];
      for (const line of [...a.edit.map((e: any) => e.line), ...a.remove]) {
        const r = zone.byLine.get(line);
        if (!r) throw new Error(`Line ${line} is not a record in ${a.domain}. Read dns_zone again; lines move after edits.`);
        if (r.type === "SOA") throw new Error("SOA record can not be changed with this tool.");
        before.push(r);
      }
      const params: Record<string, string> = { zone: a.domain, serial: zone.serial };
      const put = (k: string, vals: string[]) => vals.forEach((v, i) => (params[i ? `${k}-${i}` : k] = v));
      put("add", a.add.map((r: RecordInput) => JSON.stringify(toRecord(a.domain, r))));
      put("edit", a.edit.map((r: any) => JSON.stringify({ line_index: r.line, ...toRecord(a.domain, r) })));
      put("remove", a.remove.map(String));
      const res = await c.uapi(user, "DNS", "mass_edit_zone", params);
      return { zone: a.domain, user, new_serial: res?.new_serial, changed_or_removed: before, added: a.add };
    },
  },

  // ---------------- write: email ----------------
  {
    name: "create_mailbox",
    title: "Create email account",
    description: "Create a mailbox. Returns the password once.",
    level: "write",
    auth: BOTH,
    input: { email, password, quota_mb: z.number().int().min(0).max(1_048_576).default(1024).describe("0 = unlimited"), user: optUser },
    async run(c, a) {
      const [local, dom] = a.email.split("@");
      const user = await resolveUser(c, { user: a.user, domain: dom });
      const pass = a.password ?? genPassword();
      await c.uapi(user, "Email", "add_pop", { email: local, domain: dom, password: pass, quota: a.quota_mb });
      return { user, email: a.email, password: pass, quota_mb: a.quota_mb || "unlimited", webmail: `https://${dom}:2096` };
    },
  },
  {
    name: "create_forwarder",
    title: "Create email forwarder",
    description: "Forward mail for an address on this account to another address.",
    level: "write",
    auth: BOTH,
    input: { from: email.describe("Address on this server"), to: email.describe("Destination address"), user: optUser },
    async run(c, a) {
      const dom = a.from.split("@")[1];
      const user = await resolveUser(c, { user: a.user, domain: dom });
      await c.uapi(user, "Email", "add_forwarder", { domain: dom, email: a.from, fwdopt: "fwd", fwdemail: a.to });
      return { user, from: a.from, to: a.to };
    },
  },

  // ---------------- write: databases ----------------
  {
    name: "create_database",
    title: "Create database",
    description: "Create a MySQL/MariaDB database. The account prefix (e.g. 'client_') is added if missing. Optionally grant ALL PRIVILEGES to an existing database user.",
    level: "write",
    auth: BOTH,
    input: { name: dbName, grant_to: dbName.optional().describe("Existing database user to give full access"), user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const name = await prefixed(c, user, a.name);
      await c.uapi(user, "Mysql", "create_database", { name });
      let granted: string | undefined;
      if (a.grant_to) {
        granted = await prefixed(c, user, a.grant_to);
        await c.uapi(user, "Mysql", "set_privileges_on_database", { user: granted, database: name, privileges: "ALL PRIVILEGES" });
      }
      return { user, database: name, granted_to: granted };
    },
  },
  {
    name: "create_database_user",
    title: "Create database user",
    description: "Create a MySQL/MariaDB user (prefix added if missing), optionally with full access to one database. Returns the password once.",
    level: "write",
    auth: BOTH,
    input: { name: dbName, password, database: dbName.optional().describe("Give this user ALL PRIVILEGES on this database"), user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const name = await prefixed(c, user, a.name);
      const pass = a.password ?? genPassword();
      await c.uapi(user, "Mysql", "create_user", { name, password: pass });
      let db: string | undefined;
      if (a.database) {
        db = await prefixed(c, user, a.database);
        await c.uapi(user, "Mysql", "set_privileges_on_database", { user: name, database: db, privileges: "ALL PRIVILEGES" });
      }
      return { user, db_user: name, password: pass, database: db };
    },
  },

  // ---------------- destructive (dry-run first) ----------------
  {
    name: "terminate_account",
    title: "Terminate account (deletes everything)",
    description: "Permanently delete a cPanel account: files, databases, mail, DNS. First call is a dry-run that lists what would be lost.",
    level: "destructive",
    auth: ["whm"],
    input: { user: username, confirm_code: confirm },
    async run(c, a) {
      c.assertAccount(a.user);
      return guarded(
        `terminate_account:${a.user}`,
        a.confirm_code,
        async () => {
          const s = (await c.whm("accountsummary", { user: a.user })).acct?.[0] ?? {};
          const [doms, dbs, pops] = await Promise.all([
            c.uapi(a.user, "DomainInfo", "list_domains"),
            c.uapi(a.user, "Mysql", "list_databases"),
            c.uapi(a.user, "Email", "list_pops"),
          ]);
          return {
            user: a.user,
            main_domain: s.domain,
            other_domains: [...(doms.addon_domains ?? []), ...(doms.parked_domains ?? []), ...(doms.sub_domains ?? [])],
            disk_used: s.diskused,
            databases: (dbs ?? []).map((d: any) => d.database),
            mailboxes: (pops ?? []).map((p: any) => p.email).filter((e: string) => e.includes("@")),
            server_backups_listed: ((await c.uapi(a.user, "Backup", "list_backups").catch(() => [])) ?? []).length,
          };
        },
        async () => {
          await c.whm("removeacct", { user: a.user }, SLOW);
          return { user: a.user };
        },
      );
    },
  },
  {
    name: "delete_database",
    title: "Delete database",
    description: "Permanently delete a database. First call is a dry-run showing its size and users.",
    level: "destructive",
    auth: BOTH,
    input: { name: dbName.describe("Full name including prefix, as list_databases shows"), user: optUser, domain: domain.optional(), confirm_code: confirm },
    async run(c, a) {
      const user = await resolveUser(c, a);
      return guarded(
        `delete_database:${user}:${a.name}`,
        a.confirm_code,
        async () => {
          const db = ((await c.uapi(user, "Mysql", "list_databases")) ?? []).find((d: any) => d.database === a.name);
          if (!db) throw new Error(`No database '${a.name}' on account ${user}.`);
          return { user, database: a.name, size_mb: +(db.disk_usage / 1048576).toFixed(1), users_with_access: db.users };
        },
        async () => {
          await c.uapi(user, "Mysql", "delete_database", { name: a.name });
          return { user, database: a.name };
        },
      );
    },
  },
  {
    name: "delete_mailbox",
    title: "Delete email account",
    description: "Permanently delete a mailbox and all its mail. First call is a dry-run showing its size.",
    level: "destructive",
    auth: BOTH,
    input: { email, user: optUser, confirm_code: confirm },
    async run(c, a) {
      const dom = a.email.split("@")[1];
      const user = await resolveUser(c, { user: a.user, domain: dom });
      return guarded(
        `delete_mailbox:${user}:${a.email}`,
        a.confirm_code,
        async () => {
          const m = ((await c.uapi(user, "Email", "list_pops_with_disk", { domain: dom })) ?? []).find((p: any) => p.email === a.email);
          if (!m) throw new Error(`No mailbox ${a.email} on account ${user}.`);
          return { user, email: a.email, used_mb: +m.diskused || 0 };
        },
        async () => {
          await c.uapi(user, "Email", "delete_pop", { email: a.email });
          return { user, email: a.email };
        },
      );
    },
  },
  {
    name: "remove_domain",
    title: "Remove domain from account",
    description:
      "Remove an addon, parked (alias) or subdomain from its account, with its DNS zone. Files stay in place. The account's main domain can not be removed (terminate the account instead). First call is a dry-run.",
    level: "destructive",
    auth: ["whm"],
    input: { domain, confirm_code: confirm },
    async run(c, a) {
      const owner = (await c.whm("getdomainowner", { domain: a.domain }))?.user;
      if (!owner) throw new Error(`No account owns ${a.domain}. If only a DNS zone is left, use delete_dns_zone.`);
      c.assertAccount(owner);
      const info = await c.uapi(owner, "DomainInfo", "single_domain_data", { domain: a.domain }).catch(() => null);
      const doms = await c.uapi(owner, "DomainInfo", "list_domains");
      if (doms.main_domain === a.domain) throw new Error(`${a.domain} is the main domain of '${owner}'. Change the main domain or terminate the account instead.`);
      const kind = doms.addon_domains?.includes(a.domain) ? "addon" : doms.parked_domains?.includes(a.domain) ? "parked (alias)" : doms.sub_domains?.includes(a.domain) ? "subdomain" : "unknown";
      return guarded(
        `remove_domain:${a.domain}`,
        a.confirm_code,
        async () => ({ domain: a.domain, user: owner, type: kind, document_root: info?.documentroot, note: "Files in the document root are kept. The domain's DNS zone and web server entry are removed." }),
        async () => {
          await c.whm("delete_domain", { domain: a.domain }, SLOW);
          return { domain: a.domain, user: owner };
        },
      );
    },
  },
  {
    name: "delete_dns_zone",
    title: "Delete DNS zone",
    description:
      "Delete a leftover DNS zone that no account uses (e.g. after a site moved away). The domain stops resolving if this server is its nameserver. First call is a dry-run listing its records. Zones of domains still on an account can not be deleted (cPanel refuses).",
    level: "destructive",
    auth: ["whm"],
    input: { domain, confirm_code: confirm },
    async run(c, a) {
      const owner = (await c.whm("getdomainowner", { domain: a.domain }))?.user || null;
      if (owner) throw new Error(`Account '${owner}' still uses ${a.domain}; cPanel will not delete its zone. Use remove_domain first (or terminate the account if it is the main domain).`);
      if (c.cfg.accounts.length) throw new Error("This zone has no owning account, so the allow-list can not cover it. Unset CPANEL_ACCOUNTS to delete it.");
      return guarded(
        `delete_dns_zone:${a.domain}`,
        a.confirm_code,
        async () => {
          const z = await c.whm("dumpzone", { domain: a.domain });
          const recs = (z.zone?.[0]?.record ?? []).filter((r: any) => r.type && !r.type.startsWith(":") && r.type !== "$TTL");
          return { zone: a.domain, owner, record_count: recs.length, records: recs.slice(0, 40).map((r: any) => `${r.name} ${r.type} ${r.address ?? r.cname ?? r.exchange ?? r.txtdata ?? r.nsdname ?? ""}`) };
        },
        async () => {
          await c.whm("killdns", { domain: a.domain });
          return { zone: a.domain };
        },
      );
    },
  },
];
