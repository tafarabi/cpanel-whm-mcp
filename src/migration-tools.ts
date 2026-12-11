import { z } from "zod";
import type { Client } from "./client.js";
import type { ToolDef } from "./tools.js";
import { username } from "./validate.js";
import { confirm, issueCode, takeCode } from "./write-tools.js";

const SLOW = 600_000;
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Transfer session id, as migrate_accounts returned it");

export const migrationTools: ToolDef[] = [
  {
    name: "migrate_accounts",
    title: "Migrate accounts from another cPanel server",
    description:
      "Copy cPanel accounts from another server into this one (WHM Transfer Tool, root only). First call connects to the other server, " +
      "analyzes it and returns the accounts with sizes and any name or domain conflicts, plus a confirm code and transfer_session_id. " +
      "Second call with those two starts the copy. Existing local accounts are never overwritten. The source server is not changed.",
    level: "write",
    auth: ["whm"],
    input: {
      accounts: z.array(username).min(1).max(50).describe("Usernames on the source server"),
      host: z.string().regex(/^[A-Za-z0-9.-]+$/).max(253).optional().describe("Source server hostname or IP (first call)"),
      ssh_port: z.number().int().min(1).max(65535).default(22),
      ssh_user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).default("root"),
      sshkey_name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().describe("Name of a key in WHM, Manage root's SSH Keys (preferred over a password)"),
      password: z.string().min(1).max(256).optional().describe("SSH password of ssh_user on the source (only if no key)"),
      transfer_session_id: sessionId.optional().describe("From the first call"),
      confirm_code: confirm,
    },
    async run(c, a) {
      a.accounts.forEach((u: string) => c.assertAccount(u));
      const list = [...a.accounts].sort().join(",");

      if (!a.confirm_code) {
        if (!a.host) throw new Error("Give host (and sshkey_name or password) for the first call.");
        if (!a.sshkey_name && !a.password) throw new Error("Give sshkey_name (recommended) or password for the source server.");
        const created = await c.whm(
          "create_remote_root_transfer_session",
          { remote_server_type: "auto", host: a.host, port: a.ssh_port, user: a.ssh_user, sshkey_name: a.sshkey_name, password: a.password, transfer_threads: 2, restore_threads: 2, unrestricted_restore: 0 },
          SLOW,
        );
        const id = created.transfer_session_id;
        const an = await c.whm("retrieve_transfer_session_remote_analysis", { transfer_session_id: id }, SLOW);
        const remote: any[] = an.items?.accounts ?? [];
        const localUsers = an.local?.users ?? {};
        const localDomains = an.local?.domains ?? {};
        const hasDomain = (d: string) => (Array.isArray(localDomains) ? localDomains.includes(d) : !!localDomains[d]);
        const missing = a.accounts.filter((u: string) => !remote.some((r) => r.user === u));
        if (missing.length) throw new Error(`Not found on ${a.host}: ${missing.join(", ")}. Session ${id} was created but nothing is queued.`);
        return {
          dry_run: true,
          transfer_session_id: id,
          from: a.host,
          accounts: a.accounts.map((u: string) => {
            const r = remote.find((x) => x.user === u);
            const conflict = localUsers[u] ? "username exists here" : hasDomain(r.domain) ? "domain exists here" : null;
            return { user: u, domain: r.domain, size_mb: Math.round((r.bytesused ?? 0) / 1048576), owner: r.owner, conflict };
          }),
          confirm_code: issueCode(`migrate:${id}:${list}`),
          next: "Nothing was copied yet. Accounts with a conflict will fail rather than overwrite. Show this to the user; if they agree, call again with transfer_session_id, the same accounts and confirm_code.",
        };
      }

      if (!a.transfer_session_id) throw new Error("Give transfer_session_id from the first call together with confirm_code.");
      takeCode(a.confirm_code, `migrate:${a.transfer_session_id}:${list}`);
      for (const u of a.accounts) {
        await c.whm("enqueue_transfer_item", { transfer_session_id: a.transfer_session_id, module: "AccountRemoteRoot", user: u, localuser: u }, SLOW);
      }
      const started = await c.whm("start_transfer_session", { transfer_session_id: a.transfer_session_id }, SLOW);
      return { transfer_session_id: a.transfer_session_id, started: true, pid: started.pid, note: "Follow progress with migration_status." };
    },
  },
  {
    name: "migration_status",
    title: "Migration progress",
    description: "State of a transfer session and the last lines of its log.",
    level: "read",
    auth: ["whm"],
    input: { transfer_session_id: sessionId, lines: z.number().int().min(5).max(200).default(40) },
    async run(c, a) {
      const st = await c.whm("get_transfer_session_state", { transfer_session_id: a.transfer_session_id });
      const log = await c.whm("fetch_transfer_session_log", { transfer_session_id: a.transfer_session_id, logfile: "master.log" }).catch(() => null);
      const text = String(log?.log ?? "").replace(/\x1b\[[0-9;]*m/g, "");
      return { transfer_session_id: a.transfer_session_id, state: st.state_name, log_tail: text.split("\n").filter(Boolean).slice(-a.lines).join("\n") };
    },
  },
];
