import type { Config } from "./config.js";

export type Params = Record<string, string | number | boolean | undefined>;
type Fetch = typeof fetch;

export class ApiError extends Error {}

export class Client {
  constructor(
    readonly cfg: Config,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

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
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `${this.cfg.auth} ${this.cfg.user}:${this.cfg.token}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: qs.toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e: any) {
      const cause = e?.cause?.code ?? e?.cause?.message ?? e?.name;
      throw new ApiError(`Could not reach ${this.cfg.host}:${this.cfg.port} (${cause ?? e?.message}).` + (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(String(cause)) ? " Set CPANEL_INSECURE_TLS=1 if the server uses a self-signed certificate." : ""));
    }
    const text = await res.text();
    if (!res.ok) throw new ApiError(`HTTP ${res.status} from ${path}${res.status === 401 || res.status === 403 ? " (check CPANEL_USER, CPANEL_TOKEN and CPANEL_AUTH)" : ""}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new ApiError(`Non-JSON response from ${path} (wrong port or CPANEL_AUTH?)`);
    }
  }
}
