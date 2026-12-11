export type Mode = "read" | "write" | "destructive";
export type AuthKind = "whm" | "cpanel";

export interface Config {
  host: string;
  port: number;
  user: string;
  token: string;
  auth: AuthKind;
  mode: Mode;
  /** Empty means every account the token can see. */
  accounts: string[];
  insecureTls: boolean;
  /** Optional root SSH for things the API can not do (memory, shell type, wp-cli, malware scanner). */
  ssh?: { host: string; port: number; user: string; key: string };
}

const MODES: Mode[] = ["read", "write", "destructive"];

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const host = (env.CPANEL_HOST ?? "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const user = (env.CPANEL_USER ?? "").trim();
  const token = (env.CPANEL_TOKEN ?? "").trim();
  const auth = (env.CPANEL_AUTH ?? "whm").trim().toLowerCase() as AuthKind;
  const mode = (env.CPANEL_MODE ?? "read").trim().toLowerCase() as Mode;

  const missing = [["CPANEL_HOST", host], ["CPANEL_USER", user], ["CPANEL_TOKEN", token]]
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) throw new Error(`Missing environment variable(s): ${missing.join(", ")}`);
  if (auth !== "whm" && auth !== "cpanel") throw new Error("CPANEL_AUTH must be 'whm' or 'cpanel'");
  if (!MODES.includes(mode)) throw new Error("CPANEL_MODE must be 'read', 'write' or 'destructive'");
  if (!/^[A-Za-z0-9.-]+(:\d+)?$/.test(host)) throw new Error("CPANEL_HOST must be a hostname or IP, e.g. server.example.com");
  if (/[\s\x00-\x1f\x7f]/.test(token)) throw new Error("CPANEL_TOKEN contains whitespace or control characters");

  const [hostname, portStr] = host.split(":");
  const port = Number(env.CPANEL_PORT ?? portStr ?? (auth === "whm" ? 2087 : 2083));

  const accounts = (env.CPANEL_ACCOUNTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    host: hostname,
    port,
    user,
    token,
    auth,
    mode,
    accounts,
    insecureTls: ["1", "true", "yes"].includes((env.CPANEL_INSECURE_TLS ?? "").toLowerCase()),
    ssh: env.CPANEL_SSH_KEY?.trim()
      ? {
          host: (env.CPANEL_SSH_HOST ?? hostname).trim(),
          port: Number(env.CPANEL_SSH_PORT ?? 22),
          user: (env.CPANEL_SSH_USER ?? "root").trim(),
          key: env.CPANEL_SSH_KEY.trim(),
        }
      : undefined,
  };
}

export function modeAllows(mode: Mode, level: Mode): boolean {
  return MODES.indexOf(mode) >= MODES.indexOf(level);
}
