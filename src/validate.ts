import { z } from "zod";

// cPanel usernames: lowercase letters and digits, starting with a letter, max 16 chars.
export const username = z
  .string()
  .regex(/^[a-z][a-z0-9]{0,15}$/, "Invalid cPanel username (lowercase letters and digits, max 16)");

export const domain = z
  .string()
  .transform((s) => s.trim().toLowerCase().replace(/\.$/, ""))
  .pipe(
    z
      .string()
      .max(253)
      .regex(/^(?=.{1,253}$)(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/, "Invalid domain name"),
  );

export const limit = z.number().int().min(1).max(500).default(50);
