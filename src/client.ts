import { execFile } from "node:child_process";
import { connect } from "node:tls";
import type { Config } from "./config.js";

export type Params = Record<string, string | number | boolean | undefined>;
type Fetch = typeof fetch;
export type SshRunner = (remoteCommand: string, timeoutMs: number) => Promise<string>;

/** Single-quotes one argument for a POSIX shell. */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class ApiError extends Error {}

export class Client {
  constructor(
    readonly cfg: Config,
    private readonly fetchImpl: Fetch = fetch,
    private readonly sshImpl?: SshRunner,
  ) {}

  get hasSsh(): boolean {
    return !!(this.cfg.ssh || this.sshImpl);
  }

  /** Runs a fixed command on the server over SSH (optional, root only). Every argument is quoted. */
  async ssh(argv: string[], timeoutMs = 120_000): Promise<string> {
    if (!this.hasSsh) throw new ApiError("This needs SSH access. Set CPANEL_SSH_KEY (path to a root SSH private key) to enable it.");
    const cmd = argv.map(q).join(" ");
    if (this.sshImpl) return this.sshImpl(cmd, timeoutMs);
    const s = this.cfg.ssh!;
    return new Promise((resolve, reject) => {
      execFile(
        "ssh",
        ["-i", s.key, "-p", String(s.port), "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", `${s.user}@${s.host}`, cmd],
        { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message).split("\n").filter((l) => l && !/WARNING|store now|upgraded/.test(l)).slice(-3).join(" ");
            reject(new ApiError(`SSH command failed: ${msg}`));
          } else resolve(stdout);
        },
      );
    });
  }

  /** Runs a command as a cPanel account's own Linux user (root SSH required). */
  async sshAs(user: string, argv: string[], timeoutMs?: number): Promise<string> {
    this.assertAccount(user);
    return this.ssh(["su", "-s", "/bin/bash", user, "-c", argv.map(q).join(" ")], timeoutMs);
  }

  get isWhm(): boolean {
    return this.cfg.auth === "whm";
  }

  /** Throws unless this account may be touched under the current token and allow-list. */
  assertAccount(user: string): void {
    if (!this.isWhm && user !== this.cfg.user) {
      throw new ApiError(`This server is connected with a cPanel token for '${this.cfg.user}' and can only act on that account.`);
    }
    if (this.cfg.accounts.length && !this.cfg.accounts.includes(user)) {
      throw new ApiError(`Account '${user}' is not in CPANEL_ACCOUNTS allow-list.`);
    }
  }

  accountAllowed(user: string): boolean {
    return !this.cfg.accounts.length || this.cfg.accounts.includes(user.toLowerCase());
  }

  /** WHM API 1 call. Root or reseller token only. */
  async whm(fn: string, params: Params = {}, timeoutMs?: number): Promise<any> {
    if (!this.isWhm) throw new ApiError(`'${fn}' needs a WHM (root or reseller) token. This server uses a cPanel token.`);
    const body = await this.request(`/json-api/${encodeURIComponent(fn)}`, { "api.version": 1, ...params }, timeoutMs);
    const meta = body?.metadata;
    if (!meta || meta.result !== 1) throw new ApiError(`WHM ${fn} failed: ${meta?.reason ?? "no metadata in response"}`);
    return body.data ?? {};
  }

  /** UAPI call for one account. Works with a WHM token (through uapi_cpanel) or a cPanel token. */
  async uapi(user: string, module: string, fn: string, params: Params = {}, timeoutMs?: number): Promise<any> {
    this.assertAccount(user);
    let result: any;
    if (this.isWhm) {
      const data = await this.whm("uapi_cpanel", {
        "cpanel.user": user,
        "cpanel.module": module,
        "cpanel.function": fn,
        ...params,
      }, timeoutMs);
      result = data?.uapi;
    } else {
      result = await this.request(`/execute/${encodeURIComponent(module)}/${encodeURIComponent(fn)}`, params, timeoutMs);
    }
    if (!result || result.status !== 1) {
      const errs = (result?.errors ?? []).join("; ") || "unknown error";
      throw new ApiError(`${module}::${fn} failed for ${user}: ${errs}`);
    }
    return result.data;
  }

  private async request(path: string, params: Params, timeoutMs: number = 60_000): Promise<any> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.append(k, String(v));
    // POST keeps passwords out of URLs and server access logs.
    const url = `https://${this.cfg.host}:${this.cfg.port}${path}`;
    const headers = { Authorization: `${this.cfg.auth} ${this.cfg.user}:${this.cfg.token}`, "Content-Type": "application/x-www-form-urlencoded" };
    let status: number, text: string;
    try {
      const res = await this.fetchImpl(url, { method: "POST", headers, body: qs.toString(), signal: AbortSignal.timeout(timeoutMs) });
      status = res.status;
      text = await res.text();
    } catch (e: any) {
      const cause = e?.cause?.code ?? e?.cause?.message ?? e?.name;
      // Some cPanel calls (e.g. servicestatus) leak plain text into the HTTP headers; read those raw.
      if (/^HPE_|HTTP\/1\.1 protocol/.test(String(e?.cause?.code) + " " + String(e?.cause?.message))) ({ status, text } = await this.rawPost(path, headers, qs.toString(), timeoutMs));
      else throw new ApiError(`Could not reach ${this.cfg.host}:${this.cfg.port} (${cause ?? e?.message}).` + (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(String(cause)) ? " Set CPANEL_INSECURE_TLS=1 if the server uses a self-signed certificate." : ""));
    }
    if (status < 200 || status >= 300) throw new ApiError(`HTTP ${status} from ${path}${status === 401 || status === 403 ? " (check CPANEL_USER, CPANEL_TOKEN and CPANEL_AUTH)" : ""}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new ApiError(`Non-JSON response from ${path} (wrong port or CPANEL_AUTH?)`);
    }
  }

  /** Minimal HTTP/1.0 POST over TLS that tolerates malformed response headers. */
  private rawPost(path: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const sock = connect({ host: this.cfg.host, port: this.cfg.port, servername: this.cfg.host }, () => {
        const head = [`POST ${path} HTTP/1.0`, `Host: ${this.cfg.host}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close"];
        sock.end(head.join("\r\n") + "\r\n\r\n" + body);
      });
      const chunks: Buffer[] = [];
      sock.setTimeout(timeoutMs, () => sock.destroy(new Error("timeout")));
      sock.on("data", (d: Buffer) => chunks.push(d));
      sock.on("error", (e) => reject(new ApiError(`Could not reach ${this.cfg.host}:${this.cfg.port} (${e.message})`)));
      sock.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const split = raw.indexOf("\r\n\r\n");
        const status = Number(raw.match(/^HTTP\/1\.[01] (\d{3})/)?.[1] ?? 0);
        resolve({ status, text: split < 0 ? "" : raw.slice(split + 4) });
      });
    });
  }
}
