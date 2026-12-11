import { describe, expect, it } from "vitest";
import { Client, q } from "../src/client.js";
import { loadConfig, modeAllows, type Config } from "../src/config.js";
import { allTools, buildServer } from "../src/server.js";
import { isCloudflare, tools } from "../src/tools.js";
import { relPath } from "../src/file-tools.js";

// Recorded shapes from a real cPanel 11.134 server, names and IPs scrubbed.
const whmOk = (command: string, data: unknown) => ({ metadata: { result: 1, reason: "OK", command, version: 1 }, data });
const uapiOk = (data: unknown) => whmOk("uapi_cpanel", { uapi: { status: 1, errors: null, messages: null, data } });
const b = (s: string) => Buffer.from(s).toString("base64");

const FIXTURES: Record<string, unknown> = {
  "whm:listaccts": whmOk("listaccts", {
    acct: [
      { user: "alpha", domain: "alpha.example", plan: "3gb", owner: "root", diskused: "1990M", disklimit: "unlimited", suspended: 0, ip: "192.0.2.10" },
      { user: "bravo", domain: "bravo.example", plan: "10gb", owner: "res1", diskused: "85099M", disklimit: "100000M", suspended: 1, ip: "192.0.2.10" },
      { user: "charlie", domain: "charlie.example", plan: "5gb", owner: "root", diskused: "249M", disklimit: "5120M", suspended: 0, ip: "192.0.2.10" },
    ],
  }),
  "whm:getdomainowner": whmOk("getdomainowner", { user: "alpha" }),
  "whm:version": whmOk("version", { version: "11.134.0.86" }),
  "whm:systemloadavg": whmOk("systemloadavg", { one: "1.50", five: "1.20", fifteen: "1.00" }),
  "whm:servicestatus": whmOk("servicestatus", {
    service: [
      { name: "httpd", installed: 1, enabled: 1, running: 1 },
      { name: "exim", installed: 1, enabled: 1, running: 0 },
      { name: "clamd", installed: 0, enabled: 0 },
    ],
  }),
  "uapi:DNS::parse_zone": uapiOk([
    { type: "comment", line_index: 0, text_b64: b("; zone") },
    { type: "record", line_index: 3, record_type: "A", dname_b64: b("alpha.example."), ttl: 14400, data_b64: [b("192.0.2.10")] },
    { type: "record", line_index: 4, record_type: "MX", dname_b64: b("alpha.example."), ttl: 14400, data_b64: [b("0"), b("alpha.example.")] },
  ]),
  "uapi:SSL::installed_hosts": uapiOk([
    {
      servername: "alpha.example",
      certificate: { domains: ["*.alpha.example", "alpha.example"], "issuer.organizationName": "Let's Encrypt", is_autossl: 1, is_self_signed: 0, not_after: 4102444800 },
    },
    { servername: "other.example", certificate: { domains: ["other.example"], is_autossl: 0, is_self_signed: 1, not_after: 1000000000 } },
  ]),
  "uapi:SSL::get_autossl_problems": uapiOk([{ domain: "mail.alpha.example", problem: "unmanaged", time: "2026-12-11T13:02:42Z" }]),
  "uapi:Mysql::list_databases": uapiOk([{ database: "alpha_wp", disk_usage: 19234816, users: ["alpha_wp"] }]),
  "uapi:DNS::mass_edit_zone": uapiOk({ new_serial: "2026121102" }),
  "uapi:Mysql::delete_database": uapiOk(null),
  "whm:killdns": whmOk("killdns", {}),
  "whm:dumpzone": whmOk("dumpzone", { zone: [{ record: [{ type: "A", name: "old.example.", address: "192.0.2.9" }] }] }),
  "whm:getdiskusage": whmOk("getdiskusage", {
    partition: [
      { device: "/dev/sda1", mount: "/", total: 2097152000, used: 1048576000, available: 1048576000, percentage: 50, inodes_ipercentage: 10 },
      { device: "/dev/sda1", mount: "/usr/local/cpanel/cpanel.lisc", total: 2097152000, used: 1048576000, available: 1048576000, percentage: 50 },
    ],
  }),
  "whm:modifyacct": whmOk("modifyacct", {}),
  "whm:accountsummary": whmOk("accountsummary", { acct: [{ user: "alpha", shell: "/bin/bash" }] }),
  "uapi:DomainInfo::list_domains": uapiOk({ main_domain: "alpha.example", addon_domains: ["shop.example"], parked_domains: [], sub_domains: [] }),
  "uapi:DomainInfo::single_domain_data": uapiOk({ documentroot: "/home/alpha/shop" }),
  "uapi:Fileman::get_file_information": uapiOk({ type: "file", size: "12", path: "/home/alpha/public_html/.htaccess" }),
  "uapi:Fileman::get_file_content": uapiOk({ content: "old content\n" }),
  "uapi:Fileman::save_file_content": uapiOk({}),
  "whm:create_remote_root_transfer_session": whmOk("create_remote_root_transfer_session", { transfer_session_id: "src20261211abc" }),
  "whm:retrieve_transfer_session_remote_analysis": whmOk("x", {
    items: { accounts: [
      { user: "shop", domain: "shop.example", bytesused: 524288000, owner: "root" },
      { user: "alpha", domain: "alpha-old.example", bytesused: 1048576, owner: "root" },
    ] },
    local: { users: { alpha: 1 }, domains: { "alpha.example": 1 } },
  }),
  "whm:enqueue_transfer_item": whmOk("enqueue_transfer_item", {}),
  "whm:start_transfer_session": whmOk("start_transfer_session", { pid: 4242 }),
  "uapi:Mysql::list_users": uapiOk([{ user: "alpha_wp", databases: ["alpha_wp"] }, { user: "alpha_old", databases: [] }]),
};

function mockClient(over: Partial<Config> = {}, calls: string[] = [], ssh?: (cmd: string) => string) {
  const cfg: Config = { host: "h.example", port: 2087, user: "root", token: "T", auth: "whm", mode: "read", accounts: [], insecureTls: false, ...over };
  const fetchImpl = (async (url: string, init: any) => {
    const u = new URL(url);
    const q = new URLSearchParams(init.body);
    calls.push(`${init.method} ${init.headers.Authorization} ${u.pathname}?${q}`);
    const fn = u.pathname.split("/").pop()!;
    const key = fn === "uapi_cpanel" ? `uapi:${q.get("cpanel.module")}::${q.get("cpanel.function")}` : `whm:${fn}`;
    const body = FIXTURES[key];
    if (!body) throw new Error(`no fixture for ${key}`);
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  return new Client(cfg, fetchImpl, ssh ? async (cmd) => { calls.push(`SSH ${cmd}`); return ssh(cmd); } : undefined);
}

const tool = (name: string) => allTools.find((t) => t.name === name)!;

describe("loadConfig", () => {
  it("defaults to read mode and whm port 2087", () => {
    const c = loadConfig({ CPANEL_HOST: "https://h.example/", CPANEL_USER: "root", CPANEL_TOKEN: "abc" });
    expect(c).toMatchObject({ host: "h.example", port: 2087, mode: "read", auth: "whm", accounts: [] });
  });
  it("uses 2083 for cpanel tokens and parses allow-list", () => {
    const c = loadConfig({ CPANEL_HOST: "h.example", CPANEL_USER: "alpha", CPANEL_TOKEN: "abc", CPANEL_AUTH: "cpanel", CPANEL_ACCOUNTS: " Alpha, bravo " });
    expect(c.port).toBe(2083);
    expect(c.accounts).toEqual(["alpha", "bravo"]);
  });
  it("rejects missing values and bad mode", () => {
    expect(() => loadConfig({})).toThrow(/CPANEL_HOST, CPANEL_USER, CPANEL_TOKEN/);
    expect(() => loadConfig({ CPANEL_HOST: "h", CPANEL_USER: "u", CPANEL_TOKEN: "t", CPANEL_MODE: "all" })).toThrow(/CPANEL_MODE/);
  });
  it("mode order read < write < destructive", () => {
    expect(modeAllows("read", "write")).toBe(false);
    expect(modeAllows("write", "write")).toBe(true);
    expect(modeAllows("destructive", "read")).toBe(true);
    expect(modeAllows("write", "destructive")).toBe(false);
  });
});

describe("server registration", () => {
  it("cPanel token gets only per-account tools", () => {
    const { toolNames } = buildServer({ ...mockClient().cfg, auth: "cpanel" });
    expect(toolNames).not.toContain("list_accounts");
    expect(toolNames).toContain("dns_zone");
  });
  it("read mode registers no write tools", () => {
    const ssh = { host: "h", port: 22, user: "root", key: "k" };
    const names = (mode: any, auth: any = "whm", withSsh = true) => buildServer({ ...mockClient().cfg, mode, auth, ssh: withSsh ? ssh : undefined }).toolNames;
    expect(names("destructive", "whm", false).some((n) => tool(n).ssh)).toBe(false);
    expect(names("read").every((n) => tool(n).level === "read")).toBe(true);
    expect(names("write").some((n) => tool(n).level === "destructive")).toBe(false);
    expect(names("destructive")).toHaveLength(allTools.length);
    expect(names("destructive", "cpanel").some((n) => tool(n).auth.length === 1 && tool(n).auth[0] === "whm")).toBe(false);
  });
});

describe("client", () => {
  it("sends whm auth header and api.version", async () => {
    const calls: string[] = [];
    await mockClient({}, calls).whm("version");
    expect(calls[0]).toBe("POST whm root:T /json-api/version?api.version=1");
  });
  it("enforces allow-list before any request", async () => {
    const calls: string[] = [];
    const c = mockClient({ accounts: ["alpha"] }, calls);
    await expect(c.uapi("bravo", "Mysql", "list_databases")).rejects.toThrow(/allow-list/);
    expect(calls).toHaveLength(0);
  });
  it("cPanel token can not act on another account", async () => {
    const c = mockClient({ auth: "cpanel", user: "alpha" });
    await expect(c.uapi("bravo", "Mysql", "list_databases")).rejects.toThrow(/only act on that account/);
  });
  it("surfaces WHM failure reason", async () => {
    const c = new Client(mockClient().cfg, (async () => new Response(JSON.stringify({ metadata: { result: 0, reason: "Access denied" } }))) as any);
    await expect(c.whm("listaccts")).rejects.toThrow(/Access denied/);
  });
});

describe("tools", () => {
  it("list_accounts sorts by disk and filters", async () => {
    const r: any = await tool("list_accounts").run(mockClient(), { sort: "disk", limit: 2 });
    expect(r.total_matching).toBe(3);
    expect(r.accounts.map((a: any) => a.user)).toEqual(["bravo", "alpha"]);
    expect(r.accounts[0]).toMatchObject({ disk_mb: 85099, suspended: true });
    const s: any = await tool("list_accounts").run(mockClient(), { suspended: false, search: "CHAR", sort: "user", limit: 50 });
    expect(s.accounts.map((a: any) => a.user)).toEqual(["charlie"]);
  });
  it("list_accounts hides accounts outside allow-list", async () => {
    const r: any = await tool("list_accounts").run(mockClient({ accounts: ["charlie"] }), { sort: "user", limit: 50 });
    expect(r.accounts.map((a: any) => a.user)).toEqual(["charlie"]);
  });
  it("server_status lists enabled services that are down", async () => {
    const r: any = await tool("server_status").run(mockClient(), {});
    expect(r).toMatchObject({ cpanel_version: "11.134.0.86", services_enabled: 2, services_down: ["exim"] });
  });
  it("dns_zone decodes records and finds owner from domain", async () => {
    const calls: string[] = [];
    const r: any = await tool("dns_zone").run(mockClient({}, calls), { domain: "alpha.example", type: "mx" });
    expect(r.user).toBe("alpha");
    expect(r.records).toEqual([{ line: 4, name: "alpha.example.", type: "MX", ttl: 14400, value: "0 alpha.example." }]);
    expect(calls.some((c) => c.includes("getdomainowner"))).toBe(true);
  });
  it("ssl_status filters by domain incl. wildcard", async () => {
    const r: any = await tool("ssl_status").run(mockClient(), { user: "alpha", domain: "www.alpha.example" });
    expect(r.certificates).toHaveLength(1);
    expect(r.certificates[0]).toMatchObject({ autossl: true, expires: "2100-01-01" });
    expect(r.autossl_problems[0].domain).toBe("mail.alpha.example");
  });
  it("list_databases reports sizes and orphan users", async () => {
    const r: any = await tool("list_databases").run(mockClient(), { user: "alpha" });
    expect(r.databases[0]).toEqual({ name: "alpha_wp", size_mb: 18.3, users: ["alpha_wp"] });
    expect(r.users_without_database).toEqual(["alpha_old"]);
  });
});

describe("write and destructive tools", () => {
  it("dns_update_records sends serial and numbered add params, refuses SOA and bad IPs", async () => {
    const calls: string[] = [];
    const c = mockClient({}, calls);
    FIXTURES["uapi:DNS::parse_zone"] = uapiOk([
      { type: "record", line_index: 2, record_type: "SOA", dname_b64: b("alpha.example."), ttl: 86400, data_b64: ["ns1.", "root.", "2026121101", "3600", "1800", "1209600", "86400"].map(b) },
      { type: "record", line_index: 3, record_type: "A", dname_b64: b("alpha.example."), ttl: 14400, data_b64: [b("192.0.2.10")] },
    ]);
    const t = tool("dns_update_records");
    await t.run(c, { domain: "alpha.example", user: "alpha", add: [{ name: "www", type: "A", value: "192.0.2.5", ttl: 300 }, { name: "@", type: "MX", value: "10 mx.example.com", ttl: 300 }], edit: [], remove: [3] });
    const q = new URLSearchParams(calls.at(-1)!.split("?")[1]);
    expect(q.get("serial")).toBe("2026121101");
    expect(JSON.parse(q.get("add")!)).toEqual({ dname: "www", ttl: 300, record_type: "A", data: ["192.0.2.5"] });
    expect(JSON.parse(q.get("add-1")!)).toEqual({ dname: "alpha.example.", ttl: 300, record_type: "MX", data: ["10", "mx.example.com"] });
    expect(q.get("remove")).toBe("3");
    await expect(t.run(c, { domain: "alpha.example", user: "alpha", add: [], edit: [], remove: [2] })).rejects.toThrow(/SOA/);
    await expect(t.run(c, { domain: "alpha.example", user: "alpha", add: [{ name: "x", type: "A", value: "nope", ttl: 300 }], edit: [], remove: [] })).rejects.toThrow(/IPv4/);
  });

  it("delete_database: dry-run first, code is single-use and bound to the target", async () => {
    const calls: string[] = [];
    const c = mockClient({}, calls);
    const t = tool("delete_database");
    const preview: any = await t.run(c, { user: "alpha", name: "alpha_wp" });
    expect(preview).toMatchObject({ dry_run: true, would_delete: { database: "alpha_wp", size_mb: 18.3 } });
    expect(calls.some((x) => x.includes("delete_database"))).toBe(false);
    await expect(t.run(c, { user: "alpha", name: "alpha_other", confirm_code: preview.confirm_code })).rejects.toThrow(/confirm_code/);
    // the failed attempt used the code up
    await expect(t.run(c, { user: "alpha", name: "alpha_wp", confirm_code: preview.confirm_code })).rejects.toThrow(/confirm_code/);
    const p2: any = await t.run(c, { user: "alpha", name: "alpha_wp" });
    expect(await t.run(c, { user: "alpha", name: "alpha_wp", confirm_code: p2.confirm_code })).toMatchObject({ deleted: true });
    expect(calls.filter((x) => x.includes("delete_database"))).toHaveLength(1);
  });

  it("destructive tools respect the allow-list even for the dry-run", async () => {
    const calls: string[] = [];
    await expect(tool("terminate_account").run(mockClient({ accounts: ["charlie"] }, calls), { user: "alpha" })).rejects.toThrow(/allow-list/);
    expect(calls).toHaveLength(0);
  });

  it("delete_dns_zone refuses zones an account still uses", async () => {
    await expect(tool("delete_dns_zone").run(mockClient(), { domain: "alpha.example" })).rejects.toThrow(/still uses/);
  });

  it("delete_dns_zone deletes an orphan zone after confirmation", async () => {
    const saved = FIXTURES["whm:getdomainowner"];
    FIXTURES["whm:getdomainowner"] = whmOk("getdomainowner", { user: null });
    try {
      const t = tool("delete_dns_zone");
      const p: any = await t.run(mockClient(), { domain: "old.example" });
      expect(p.would_delete).toMatchObject({ zone: "old.example", owner: null, record_count: 1 });
      expect(await t.run(mockClient(), { domain: "old.example", confirm_code: p.confirm_code })).toMatchObject({ deleted: true });
    } finally {
      FIXTURES["whm:getdomainowner"] = saved;
    }
  });

  it("server_status still answers when servicestatus is unreadable", async () => {
    const saved = FIXTURES["whm:servicestatus"];
    delete FIXTURES["whm:servicestatus"];
    try {
      const r: any = await tool("server_status").run(mockClient(), {});
      expect(r.cpanel_version).toBe("11.134.0.86");
      expect(r.services).toMatch(/unavailable/);
    } finally {
      FIXTURES["whm:servicestatus"] = saved;
    }
  });
});

describe("limits fixed in 0.3", () => {
  it("detects Cloudflare addresses", () => {
    expect(isCloudflare("104.21.5.9")).toBe(true);
    expect(isCloudflare("172.67.1.1")).toBe(true);
    expect(isCloudflare("192.0.2.10")).toBe(false);
  });

  it("server_status adds disk (deduplicated) and memory over SSH", async () => {
    const meminfo = "MemTotal:       131072000 kB\nMemFree: 1 kB\nMemAvailable:    65536000 kB\nSwapTotal: 2097152 kB\nSwapFree: 1048576 kB\n";
    const r: any = await tool("server_status").run(mockClient({}, [], () => meminfo), {});
    expect(r.disk).toEqual([{ mount: "/", total_gb: 2000, used_gb: 1000, free_gb: 1000, used_percent: 50, inodes_used_percent: 10 }]);
    expect(r.memory).toEqual({ total_gb: 125, available_gb: 62.5, used_percent: 50, swap_used_gb: 1 });
    const noSsh: any = await tool("server_status").run(mockClient(), {});
    expect(noSsh.memory).toMatch(/needs SSH/);
  });

  it("set_shell normal uses SSH with a quoted, validated username", async () => {
    const calls: string[] = [];
    await tool("set_shell").run(mockClient({}, calls, () => ""), { user: "alpha", shell: "normal" });
    expect(calls).toContain("SSH 'usermod' '-s' '/bin/bash' 'alpha'");
    await expect(tool("set_shell").run(mockClient(), { user: "alpha", shell: "jailed" })).rejects.toThrow(/CPANEL_SSH_KEY/);
  });

  it("remove_domain refuses the main domain and previews an addon", async () => {
    await expect(tool("remove_domain").run(mockClient(), { domain: "alpha.example" })).rejects.toThrow(/main domain/);
    const r: any = await tool("remove_domain").run(mockClient(), { domain: "shop.example" });
    expect(r.would_delete).toMatchObject({ domain: "shop.example", user: "alpha", type: "addon", document_root: "/home/alpha/shop" });
  });
});

describe("file tools", () => {
  it("relPath accepts home-relative paths only", () => {
    expect(relPath.parse("./public_html/x.php/")).toBe("public_html/x.php");
    for (const bad of ["/etc/passwd", "../other/x", "public_html/../../x", "a\u0000b"]) expect(relPath.safeParse(bad).success).toBe(false);
  });

  it("write_file keeps the old version as a .bak before replacing", async () => {
    const calls: string[] = [];
    const r: any = await tool("write_file").run(mockClient({}, calls), { user: "alpha", path: "public_html/.htaccess", content: "new\n" });
    const saves = calls.filter((x) => x.includes("save_file_content")).map((x) => new URLSearchParams(x.split("?")[1]));
    expect(saves).toHaveLength(2);
    expect(saves[0].get("file")).toMatch(/^\.htaccess\.bak-\d{8}-\d{6}$/);
    expect(saves[0].get("content")).toBe("old content\n");
    expect(saves[1].get("file")).toBe(".htaccess");
    expect(r).toMatchObject({ created: false, backup: expect.stringMatching(/^public_html\/\.htaccess\.bak-/) });
  });

  it("delete_file needs SSH, refuses system folders, and passes the path as an argument", async () => {
    await expect(tool("delete_file").run(mockClient(), { user: "alpha", path: "public_html/x" })).rejects.toThrow(/needs SSH/);
    await expect(tool("delete_file").run(mockClient({}, [], () => ""), { user: "alpha", path: "public_html" })).rejects.toThrow(/system folder/);
    const calls: string[] = [];
    const c = mockClient({}, calls, () => ".trash-mcp/x.20261211-000000\n");
    const t = tool("delete_file");
    const p: any = await t.run(c, { user: "alpha", path: "public_html/a'b.txt" });
    const r: any = await t.run(c, { user: "alpha", path: "public_html/a'b.txt", confirm_code: p.confirm_code });
    expect(r.moved_to).toBe(".trash-mcp/x.20261211-000000");
    const ssh = calls.find((x) => x.startsWith("SSH"))!;
    expect(ssh.startsWith("SSH 'su' '-s' '/bin/bash' 'alpha' '-c' ")).toBe(true);
    expect(ssh).not.toContain("a'b.txt"); // the quote inside the name is escaped, never raw
  });
});

describe("malware tools", () => {
  const users = JSON.stringify({ max_count: 3, items: [
    { user: "alpha", infected: 2, infected_db: 0, scan_date: 1797000000, scan_status: "done" },
    { user: "bravo", infected: 9, infected_db: 1, scan_date: 1797000000, scan_status: "done" },
    { user: "charlie", infected: 0, infected_db: 0, scan_date: 1797000000, scan_status: "done" },
  ] });

  it("overview sorts infected accounts and respects the allow-list", async () => {
    const r: any = await tool("malware_overview").run(mockClient({}, [], () => users), { limit: 30 });
    expect(r.accounts.map((a: any) => a.user)).toEqual(["bravo", "alpha"]);
    const limited: any = await tool("malware_overview").run(mockClient({ accounts: ["alpha"] }, [], () => users), { limit: 30 });
    expect(limited).toMatchObject({ accounts_checked: 1, accounts_infected: 1 });
  });

  it("scan passes the username as an argument, not inside the script", async () => {
    const calls: string[] = [];
    await tool("malware_scan").run(mockClient({}, calls, () => "{}"), { user: "alpha" });
    expect(calls.at(-1)).toMatch(/^SSH 'bash' '-c' '.*' '_' 'alpha'$/);
  });
});

describe("wordpress tools", () => {
  it("wp_status parses wp-cli sections, including JSON without a trailing newline", async () => {
    const out = "\n@@core\n7.2\n\n@@update\nSuccess: WordPress is at the latest version.\n\n@@plugins\n[{\"name\":\"akismet\",\"status\":\"active\",\"version\":\"5.7\",\"update_version\":\"5.8\"}]\n@@themes\n[]\n@@url\nhttps://alpha.example\n\n@@debug\n1\n\n@@maintenance\noff\n\n@@admins\n[{\"user_login\":\"admin\"}]";
    const r: any = await tool("wp_status").run(mockClient({}, [], () => out), { user: "alpha", path: "public_html" });
    expect(r).toMatchObject({ version: "7.2", core_update: null, url: "https://alpha.example", debug: true, maintenance: false });
    expect(r.plugins[0]).toMatchObject({ name: "akismet", update_version: "5.8" });
    expect(r.admins).toEqual([{ user_login: "admin" }]);
  });

  it("wp_reset_admin_password sends login and password as arguments", async () => {
    const calls: string[] = [];
    const r: any = await tool("wp_reset_admin_password").run(mockClient({}, calls, () => "Success: Updated user 1."), { user: "alpha", path: "public_html", login: "admin", password: "Secret-123-xyz" });
    expect(r.password).toBe("Secret-123-xyz");
    // Arguments are quoted for su, then the whole su command is quoted again for SSH.
    const tail = ["_", "public_html", "admin", "Secret-123-xyz"].map(q).join(" ");
    expect(calls.at(-1)!.endsWith(q(tail).slice(1))).toBe(true);
  });

  it("wp_update needs a plugin name for target plugin", async () => {
    await expect(tool("wp_update").run(mockClient({}, [], () => ""), { user: "alpha", path: "public_html", target: "plugin" })).rejects.toThrow(/Give 'plugin'/);
  });
});

describe("migrations", () => {
  it("previews with sizes and conflicts, then queues and starts only with the code", async () => {
    const calls: string[] = [];
    const c = mockClient({}, calls);
    const t = tool("migrate_accounts");
    const p: any = await t.run(c, { accounts: ["shop", "alpha"], host: "old.example", ssh_port: 22, ssh_user: "root", sshkey_name: "oldkey" });
    expect(p).toMatchObject({ dry_run: true, transfer_session_id: "src20261211abc" });
    expect(p.accounts).toEqual([
      { user: "shop", domain: "shop.example", size_mb: 500, owner: "root", conflict: null },
      { user: "alpha", domain: "alpha-old.example", size_mb: 1, owner: "root", conflict: "username exists here" },
    ]);
    expect(calls.some((x) => x.includes("enqueue_transfer_item"))).toBe(false);
    await expect(t.run(c, { accounts: ["shop"], transfer_session_id: "src20261211abc", confirm_code: p.confirm_code, ssh_port: 22, ssh_user: "root" })).rejects.toThrow(/confirm_code/);
    const p2: any = await t.run(c, { accounts: ["shop", "alpha"], host: "old.example", ssh_port: 22, ssh_user: "root", sshkey_name: "oldkey" });
    const r: any = await t.run(c, { accounts: ["alpha", "shop"], transfer_session_id: "src20261211abc", confirm_code: p2.confirm_code, ssh_port: 22, ssh_user: "root" });
    expect(r).toMatchObject({ started: true, pid: 4242 });
    expect(calls.filter((x) => x.includes("enqueue_transfer_item"))).toHaveLength(2);
  });

  it("refuses accounts outside the allow-list before connecting", async () => {
    const calls: string[] = [];
    await expect(tool("migrate_accounts").run(mockClient({ accounts: ["shop"] }, calls), { accounts: ["evil"], host: "old.example", ssh_port: 22, ssh_user: "root", password: "x" })).rejects.toThrow(/allow-list/);
    expect(calls).toHaveLength(0);
  });
});
