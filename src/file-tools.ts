import { z } from "zod";
import type { Client } from "./client.js";
import { BOTH, optUser, resolveUser, type ToolDef } from "./tools.js";
import { confirm, guarded } from "./write-tools.js";
import { domain } from "./validate.js";

const MAX_READ = 1024 * 1024;

/** Path inside the account's home directory, e.g. "public_html/.htaccess". No "..", no absolute paths. */
export const relPath = z
  .string()
  .max(1024)
  .transform((s) => s.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, ""))
  .refine((s) => !s.startsWith("/") && !s.split("/").includes("..") && !/[\x00-\x1f]/.test(s), "Use a path relative to the account's home folder, without '..'");

const split = (p: string) => {
  const i = p.lastIndexOf("/");
  return { dir: i < 0 ? "" : p.slice(0, i), file: i < 0 ? p : p.slice(i + 1) };
};

async function fileInfo(c: Client, user: string, path: string) {
  return c.uapi(user, "Fileman", "get_file_information", { path, show_hidden: 1, include_permissions: 1 }).catch(() => null);
}

export const fileTools: ToolDef[] = [
  {
    name: "list_files",
    title: "List files",
    description: "Files and folders in a folder of an account, with size, date and permissions. Path is relative to the account's home, e.g. 'public_html'.",
    level: "read",
    auth: BOTH,
    input: { path: relPath.default("").describe("Folder relative to home; empty for home itself"), user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const rows = await c.uapi(user, "Fileman", "list_files", { dir: a.path || ".", show_hidden: 1, include_mime: 0, include_permissions: 1 });
      const items = (rows ?? []).map((f: any) => ({ name: f.file, type: f.type, size: +f.size, modified: new Date(f.mtime * 1000).toISOString().slice(0, 16).replace("T", " "), perms: f.nicemode }));
      return { user, path: a.path || "~", count: items.length, items: items.slice(0, 500), note: items.length > 500 ? "Only the first 500 entries are shown." : undefined };
    },
  },
  {
    name: "read_file",
    title: "Read text file",
    description: "Read a text file of an account (up to 1 MB), e.g. 'public_html/.htaccess' or 'public_html/wp-config.php'. Config files can contain passwords; treat the output with care.",
    level: "read",
    auth: BOTH,
    input: { path: relPath, user: optUser, domain: domain.optional() },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const info = await fileInfo(c, user, a.path);
      if (!info) throw new Error(`File not found: ${a.path}`);
      if (info.type !== "file") throw new Error(`${a.path} is a ${info.type}, not a file. Use list_files.`);
      if (+info.size > MAX_READ) throw new Error(`${a.path} is ${Math.round(+info.size / 1024)} KB; read_file reads up to 1 MB.`);
      const { dir, file } = split(a.path);
      const r = await c.uapi(user, "Fileman", "get_file_content", { dir: dir || ".", file });
      return { user, path: a.path, size: +info.size, content: r.content };
    },
  },
  {
    name: "write_file",
    title: "Write text file",
    description:
      "Create or replace a text file of an account (e.g. fix .htaccess or .env). If the file existed, the old version is kept next to it as <name>.bak-<date> first, so the change can be undone.",
    level: "write",
    auth: BOTH,
    input: {
      path: relPath,
      content: z.string().max(MAX_READ).describe("Full new content of the file"),
      user: optUser,
      domain: domain.optional(),
    },
    async run(c, a) {
      const user = await resolveUser(c, a);
      const { dir, file } = split(a.path);
      if (!file) throw new Error("Give a file path, not a folder.");
      const info = await fileInfo(c, user, a.path);
      let backup: string | undefined;
      if (info) {
        if (info.type !== "file") throw new Error(`${a.path} is a ${info.type}, not a file.`);
        if (+info.size > MAX_READ) throw new Error(`${a.path} is larger than 1 MB; not replacing it.`);
        const old = await c.uapi(user, "Fileman", "get_file_content", { dir: dir || ".", file });
        backup = `${file}.bak-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;
        await c.uapi(user, "Fileman", "save_file_content", { dir: dir || ".", file: backup, content: old.content });
      }
      await c.uapi(user, "Fileman", "save_file_content", { dir: dir || ".", file, content: a.content });
      return { user, path: a.path, created: !info, bytes: Buffer.byteLength(a.content), backup: backup ? (dir ? `${dir}/${backup}` : backup) : undefined };
    },
  },
  {
    name: "delete_file",
    title: "Delete file or folder (to trash)",
    description:
      "Move one file or folder of an account into ~/.trash-mcp (with a date suffix), where it can be moved back. First call is a dry-run. Needs SSH.",
    level: "destructive",
    auth: ["whm"],
    ssh: true,
    input: { path: relPath, user: optUser, domain: domain.optional(), confirm_code: confirm },
    async run(c, a) {
      const user = await resolveUser(c, a);
      c.assertAccount(user);
      const top = a.path.split("/")[0];
      if (!a.path || (a.path === top && ["public_html", "mail", "etc", "ssl", "logs", "tmp", ".trash-mcp", ".cpanel", ".cagefs"].includes(top))) {
        throw new Error(`Refusing to remove '${a.path || "~"}': it is a cPanel system folder.`);
      }
      if (!c.hasSsh) throw new Error("delete_file needs SSH (set CPANEL_SSH_KEY). cPanel's own trash API moves more than the one path, so it is not used.");
      return guarded(
        `delete_file:${user}:${a.path}`,
        a.confirm_code,
        async () => {
          const info = await fileInfo(c, user, a.path);
          if (!info) throw new Error(`Not found: ${a.path}`);
          let items: number | undefined;
          if (info.type === "dir") items = ((await c.uapi(user, "Fileman", "list_files", { dir: a.path, show_hidden: 1 })) ?? []).length;
          return { user, path: a.path, type: info.type, size: +info.size, items_inside: items, note: "Will be moved to ~/.trash-mcp, not erased." };
        },
        async () => {
          // The path travels as a positional argument ($1), never inside the script text.
          const out = await c.sshAs(user, [
            "bash", "-c",
            'set -e; cd "$HOME"; [ -e "$1" ] || [ -L "$1" ] || { echo "missing"; exit 3; }; mkdir -p .trash-mcp; d=".trash-mcp/$(basename -- "$1").$(date +%Y%m%d-%H%M%S)"; mv -- "$1" "$d"; echo "$d"',
            "_", a.path,
          ]);
          return { user, path: a.path, moved_to: out.trim() };
        },
      );
    },
  },
];
