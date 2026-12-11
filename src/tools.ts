import { promises as dns } from "node:dns";
import { z } from "zod";
import type { Client } from "./client.js";
import type { Mode } from "./config.js";
import { domain, limit, username } from "./validate.js";

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  level: Mode;
  /** Which token kinds can use this tool. */
  auth: Array<"whm" | "cpanel">;
  /** Only offered when SSH is configured. */
  ssh?: boolean;
  input: z.ZodRawShape;
  run: (c: Client, args: any) => Promise<unknown>;
}

export const BOTH: ToolDef["auth"] = ["whm", "cpanel"];
export const optUser = username.optional().describe("cPanel account username. Optional with a cPanel token; with a WHM token give it or a domain.");

/** "1990M" -> 1990 */
const mb = (s: unknown) => (typeof s === "string" ? parseFloat(s) || 0 : Number(s) || 0);
export const b64 = (s: string) => Buffer.from(s, "base64").toString("utf8");
const daysLeft = (unix: number) => Math.floor((unix * 1000 - Date.now()) / 86_400_000);
const gb = (kb: number) => +(kb / 1048576).toFixed(1);

// Public resolvers first so answers do not depend on this machine's DNS or hosts file; system resolver as fallback.
const resolver = new dns.Resolver({ timeout: 4000, tries: 1 });
resolver.setServers(["1.1.1.1", "8.8.8.8", ...dns.getServers()]);

// shortcut: Cloudflare's published IPv4 ranges (https://www.cloudflare.com/ips-v4), stable for years; update if they change.
const CLOUDFLARE = ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22"];
const ip2n = (ip: string) => ip.split(".").reduce((n, o) => n * 256 + +o, 0);
export const isCloudflare = (ip: string) =>
  CLOUDFLARE.some((cidr) => {
    const [base, bits] = cidr.split("/");
    const size = 2 ** (32 - +bits);
    return Math.floor(ip2n(ip) / size) === Math.floor(ip2n(base) / size);
  });

/** Picks the account to act on: explicit user, owner of a domain, or the cPanel token's own user. */
export async function resolveUser(c: Client, args: { user?: string; domain?: string }): Promise<string> {
  if (args.user) return args.user;
  if (!c.isWhm) return c.cfg.user;
  if (args.domain) {
    const owner = (await c.whm("getdomainowner", { domain: args.domain }))?.user;
    if (!owner) throw new Error(`No account on this server owns ${args.domain}`);
    return owner;
  }
  throw new Error("Give 'user' or 'domain'.");
}

export const tools: ToolDef[] = [
  {
    name: "server_status",
    title: "Server status",
    description: "cPanel version, load average, disk space per partition, services that are enabled but not running, and memory (memory needs SSH). WHM token only.",
    level: "read",
    auth: ["whm"],
    input: {},
    async run(c) {
      const [ver, load, svc, disk, mem] = await Promise.all([
        c.whm("version"),
        c.whm("systemloadavg"),
        c.whm("servicestatus").catch((e) => e as Error),
        c.whm("getdiskusage").catch((e) => e as Error),
        c.hasSsh ? c.ssh(["cat", "/proc/meminfo"]).catch((e) => e as Error) : Promise.resolve(null),
      ]);
      const out: Record<string, unknown> = { cpanel_version: ver.version, load: { one: +load.one, five: +load.five, fifteen: +load.fifteen } };
      if (!(disk instanceof Error)) {
        const seen = new Set<string>();
        out.disk = (disk.partition ?? [])
          .filter((p: any) => p.total > 1048576 && !seen.has(p.device) && seen.add(p.device)) // skip tiny and bind-mounted duplicates
          .map((p: any) => ({ mount: p.mount, total_gb: gb(p.total), used_gb: gb(p.used), free_gb: gb(p.available), used_percent: p.percentage, inodes_used_percent: p.inodes_ipercentage }));
      }
      if (typeof mem === "string") {
        const kb = (k: string) => +(mem.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
        out.memory = { total_gb: gb(kb("MemTotal")), available_gb: gb(kb("MemAvailable")), used_percent: Math.round(100 - (100 * kb("MemAvailable")) / kb("MemTotal")), swap_used_gb: gb(kb("SwapTotal") - kb("SwapFree")) };
      } else out.memory = mem instanceof Error ? `unavailable: ${mem.message}` : "needs SSH (set CPANEL_SSH_KEY); WHM API does not report memory";
      if (svc instanceof Error) {
        out.services = `unavailable: ${svc.message}. Known cPanel issue with servicestatus over HTTP; check WHM, Service Status.`;
      } else {
        const services = (svc.service ?? []).filter((s: any) => s.installed && s.enabled);
        out.services_enabled = services.length;
        out.services_down = services.filter((s: any) => !s.running).map((s: any) => s.name);
      }
      return out;
    },
  },
  {
    name: "list_accounts",
    title: "List accounts",
    description:
      "List cPanel accounts visible to this WHM token (root sees all, a reseller sees own). Filter by text in user or domain, by suspended state, sort by disk use to find the biggest.",
    level: "read",
    auth: ["whm"],
    input: {
      search: z.string().max(100).optional().describe("Text to match in username or main domain"),
      suspended: z.boolean().optional().describe("true: only suspended, false: only active"),
      sort: z.enum(["user", "disk"]).default("user").describe("disk: biggest disk users first"),
      limit,
    },
    async run(c, a) {
      const data = await c.whm("listaccts", { want: "user,domain,plan,owner,diskused,disklimit,suspended,startdate,ip" });
      const q = a.search?.toLowerCase();
      let rows = (data.acct ?? [])
        .filter((r: any) => c.accountAllowed(r.user))
        .filter((r: any) => !q || r.user.includes(q) || String(r.domain).toLowerCase().includes(q))
        .filter((r: any) => a.suspended === undefined || !!r.suspended === a.suspended)
        .map((r: any) => ({ ...r, suspended: !!r.suspended, disk_mb: mb(r.diskused), diskused: undefined }));
      rows.sort(a.sort === "disk" ? (x: any, y: any) => y.disk_mb - x.disk_mb : (x: any, y: any) => x.user.localeCompare(y.user));
      const total = rows.length;
      rows = rows.slice(0, a.limit);
      return { total_matching: total, shown: rows.length, accounts: rows };
    },
  },
  {
    name: "account_details",
    title: "Account details",
    description: "One account: owner, plan, main domain, IP, suspension, shell, disk and inode use and limits. Give user or a domain it owns.",
    level: "read",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional().describe("Any domain of the account (used to find the owner)") },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const quota = await c.uapi(user, "Quota", "get_quota_info");
      const out: Record<string, unknown> = {
        user,
        disk_used_mb: quota.megabytes_used,
        disk_limit_mb: +quota.megabyte_limit || "unlimited",
        inodes_used: quota.inodes_used,
        inode_limit: +quota.inode_limit || "unlimited",
      };
      if (c.isWhm) {
        const s = (await c.whm("accountsummary", { user })).acct?.[0] ?? {};
        Object.assign(out, {
          domain: s.domain,
          owner: s.owner,
          plan: s.plan,
          ip: s.ip,
          email: s.email,
          created: s.startdate,
          suspended: !!s.suspended,
          suspend_reason: s.suspended ? s.suspendreason : undefined,
          shell: s.shell,
          theme: s.theme,
          max_addons: s.maxaddons,
          max_email_accounts: s.maxpop,
          max_databases: s.maxsql,
          outgoing_mail_suspended: !!s.outgoing_mail_suspended,
        });
      }
      return out;
    },
  },
  {
    name: "find_domain_owner",
    title: "Find domain owner",
    description: "Which cPanel account on this server owns a domain (main, addon, parked or sub). WHM token only.",
    level: "read",
    auth: ["whm"],
    input: { domain },
    async run(c, a) {
      const user = (await c.whm("getdomainowner", { domain: a.domain }))?.user ?? null;
      if (user && !c.accountAllowed(user)) return { domain: a.domain, user: null, note: "Owned by an account outside the allow-list" };
      return { domain: a.domain, user };
    },
  },
  {
    name: "list_domains",
    title: "List domains",
    description: "Main, addon, parked (alias) and subdomains of one account.",
    level: "read",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      return { user, ...(await c.uapi(user, "DomainInfo", "list_domains")) };
    },
  },
  {
    name: "dns_zone",
    title: "Read DNS zone",
    description: "Records of a DNS zone hosted on this server (name, type, TTL, value). line is the record's position, needed to edit it later.",
    level: "read",
    auth: BOTH,
    input: {
      domain: domain.describe("Zone name, e.g. example.com"),
      user: optUser,
      type: z.string().regex(/^[A-Za-z]{1,10}$/).optional().describe("Only this record type, e.g. A, MX, TXT"),
    },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const recs = await c.uapi(user, "DNS", "parse_zone", { zone: a.domain });
      const want = a.type?.toUpperCase();
      const records = (recs ?? [])
        .filter((r: any) => r.type === "record" && (!want || r.record_type === want))
        .map((r: any) => ({
          line: r.line_index,
          name: b64(r.dname_b64),
          type: r.record_type,
          ttl: r.ttl,
          value: (r.data_b64 ?? []).map(b64).join(r.record_type === "TXT" ? "" : " "),
        }));
      return { zone: a.domain, user, records };
    },
  },
  {
    name: "check_domain_dns",
    title: "Check domain points here",
    description:
      "Looks up a domain in public DNS and compares its A records with the IP the account uses on this server. Answers 'is this site live on this server?'.",
    level: "read",
    auth: BOTH,
    input: { domain, user: optUser },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const info = await c.uapi(user, "DomainInfo", "single_domain_data", { domain: a.domain });
      const settle = async <T>(p: Promise<T>) => p.catch((e: any) => ({ error: e.code ?? String(e) }));
      const [a4, ns, www] = await Promise.all([
        settle(resolver.resolve4(a.domain)),
        settle(resolver.resolveNs(a.domain)),
        settle(resolver.resolve4(`www.${a.domain}`)),
      ]);
      const ips = Array.isArray(a4) ? a4 : [];
      const proxied = ips.length > 0 && ips.every(isCloudflare);
      const out: Record<string, unknown> = {
        domain: a.domain,
        user,
        server_ip: info.ip,
        public_a: a4,
        public_www_a: www,
        nameservers: ns,
        points_here: proxied ? null : ips.includes(info.ip),
      };
      if (proxied) {
        out.proxied_by = "Cloudflare";
        out.note = "The domain resolves to Cloudflare, which hides the origin server. Check the origin IP in the Cloudflare dashboard (DNS tab) against server_ip.";
      } else if (!ips.length) out.note = "The domain has no public A record (not registered, expired, or DNS not set up).";
      return out;
    },
  },
  {
    name: "ssl_status",
    title: "SSL status",
    description: "Installed certificates of an account with expiry (days left), issuer, AutoSSL or not, and current AutoSSL problems.",
    level: "read",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional().describe("Only certificates covering this domain") },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const [hosts, problems] = await Promise.all([
        c.uapi(user, "SSL", "installed_hosts"),
        c.uapi(user, "SSL", "get_autossl_problems").catch(() => []),
      ]);
      let certs = (hosts ?? []).map((h: any) => ({
        servername: h.servername,
        covers: h.certificate?.domains ?? [],
        issuer: h.certificate?.["issuer.organizationName"],
        autossl: !!h.certificate?.is_autossl,
        self_signed: !!h.certificate?.is_self_signed,
        expires: h.certificate?.not_after ? new Date(h.certificate.not_after * 1000).toISOString().slice(0, 10) : null,
        days_left: h.certificate?.not_after ? daysLeft(h.certificate.not_after) : null,
      }));
      if (a.domain) {
        const d = a.domain;
        const covers = (p: string) => p === d || (p.startsWith("*.") && d.endsWith(p.slice(1)) && d.split(".").length === p.split(".").length);
        certs = certs.filter((x: any) => x.covers.some(covers));
      }
      return {
        user,
        certificates: certs,
        autossl_problems: (problems ?? []).map((p: any) => ({ domain: p.domain, problem: p.problem, time: p.time })),
      };
    },
  },
  {
    name: "email_overview",
    title: "Email accounts and forwarders",
    description: "Mailboxes of an account with disk use and quota, and email forwarders.",
    level: "read",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional().describe("Only this mail domain") },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const p = a.domain ? { domain: a.domain } : {};
      const [pops, fwd] = await Promise.all([c.uapi(user, "Email", "list_pops_with_disk", p), c.uapi(user, "Email", "list_forwarders", p)]);
      return {
        user,
        mailboxes: (pops ?? []).map((m: any) => ({
          email: m.email,
          used_mb: +m.diskused || 0,
          quota_mb: m.diskquota === "unlimited" || !+m.diskquota ? "unlimited" : +m.diskquota,
          suspended_login: !!m.suspended_login,
          suspended_incoming: !!m.suspended_incoming,
        })),
        forwarders: (fwd ?? []).map((f: any) => ({ from: f.dest, to: f.forward })),
      };
    },
  },
  {
    name: "list_databases",
    title: "Databases",
    description: "MySQL/MariaDB databases of an account with size and the users that can access each, plus users with no database.",
    level: "read",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const [dbs, users] = await Promise.all([c.uapi(user, "Mysql", "list_databases"), c.uapi(user, "Mysql", "list_users")]);
      return {
        user,
        databases: (dbs ?? []).map((d: any) => ({ name: d.database, size_mb: +(d.disk_usage / 1048576).toFixed(1), users: d.users })),
        users_without_database: (users ?? []).filter((u: any) => !u.databases?.length).map((u: any) => u.user),
      };
    },
  },
  {
    name: "list_backups",
    title: "Backups",
    description: "Server backups that exist for an account (dates), as cPanel reports them.",
    level: "read",
    auth: BOTH,
    input: { user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const list = await c.uapi(user, "Backup", "list_backups");
      return { user, backups: list ?? [], note: list?.length ? undefined : "No backups listed. Server backups may be off, or stored outside cPanel." };
    },
  },
];
