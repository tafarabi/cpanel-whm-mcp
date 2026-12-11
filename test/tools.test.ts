import { describe, expect, it } from "vitest";
import { Client } from "../src/client.js";
import { loadConfig, modeAllows, type Config } from "../src/config.js";
import { buildServer } from "../src/server.js";
import { tools } from "../src/tools.js";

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
  "uapi:Mysql::list_users": uapiOk([{ user: "alpha_wp", databases: ["alpha_wp"] }, { user: "alpha_old", databases: [] }]),
};

function mockClient(over: Partial<Config> = {}, calls: string[] = []) {
  const cfg: Config = { host: "h.example", port: 2087, user: "root", token: "T", auth: "whm", mode: "read", accounts: [], insecureTls: false, ...over };
  const fetchImpl = (async (url: string, init: any) => {
    const u = new URL(url);
    calls.push(`${init.headers.Authorization} ${u.pathname}?${u.searchParams}`);
    const fn = u.pathname.split("/").pop()!;
    const key = fn === "uapi_cpanel" ? `uapi:${u.searchParams.get("cpanel.module")}::${u.searchParams.get("cpanel.function")}` : `whm:${fn}`;
    const body = FIXTURES[key];
    if (!body) throw new Error(`no fixture for ${key}`);
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  return new Client(cfg, fetchImpl);
}

const tool = (name: string) => tools.find((t) => t.name === name)!;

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
    expect(tools.filter((t) => t.level !== "read").every((t) => !buildServer(mockClient().cfg).toolNames.includes(t.name))).toBe(true);
  });
});

describe("client", () => {
  it("sends whm auth header and api.version", async () => {
    const calls: string[] = [];
    await mockClient({}, calls).whm("version");
    expect(calls[0]).toBe("whm root:T /json-api/version?api.version=1");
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
