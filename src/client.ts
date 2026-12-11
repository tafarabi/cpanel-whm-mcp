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
  async whm(fn: string, params: Params = {}): Promise<any> {
    if (!this.isWhm) throw new ApiError(`'${fn}' needs a WHM (root or reseller) token. This server uses a cPanel token.`);
    const body = await this.get(`/json-api/${encodeURIComponent(fn)}`, { "api.version": 1, ...params });
    const meta = body?.metadata;
    if (!meta || meta.result !== 1) throw new ApiError(`WHM ${fn} failed: ${meta?.reason ?? "no metadata in response"}`);
    return body.data ?? {};
  }

  /** UAPI call for one account. Works with a WHM token (through uapi_cpanel) or a cPanel token. */
  async uapi(user: string, module: string, fn: string, params: Params = {}): Promise<any> {
    this.assertAccount(user);
    let result: any;
    if (this.isWhm) {
      const data = await this.whm("uapi_cpanel", {
        "cpanel.user": user,
        "cpanel.module": module,
        "cpanel.function": fn,
        ...params,
      });
      result = data?.uapi;
    } else {
      result = await this.get(`/execute/${encodeURIComponent(module)}/${encodeURIComponent(fn)}`, params);
    }
    if (!result || result.status !== 1) {
      const errs = (result?.errors ?? []).join("; ") || "unknown error";
      throw new ApiError(`${module}::${fn} failed for ${user}: ${errs}`);
    }
    return result.data;
  }

  private async get(path: string, params: Params): Promise<any> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.append(k, String(v));
    const url = `https://${this.cfg.host}:${this.cfg.port}${path}?${qs}`;
    const res = await this.fetchImpl(url, {
      headers: { Authorization: `${this.cfg.auth} ${this.cfg.user}:${this.cfg.token}` },
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ApiError(`HTTP ${res.status} from ${path}${res.status === 401 || res.status === 403 ? " (check CPANEL_USER, CPANEL_TOKEN and CPANEL_AUTH)" : ""}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new ApiError(`Non-JSON response from ${path} (wrong port or CPANEL_AUTH?)`);
    }
  }
}
