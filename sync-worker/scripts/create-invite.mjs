#!/usr/bin/env node
// Creates an invite code straight in D1 — how the first (owner) account gets
// in, since nobody can make invites in the app yet. Prints the code once; only
// its SHA-256 is stored.
//
//   node scripts/create-invite.mjs                 owner invite, 7 days, remote D1
//   node scripts/create-invite.mjs --role user --note "Lan" --days 3
//   node scripts/create-invite.mjs --local         the local dev database
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const role = opt("role", "owner");
if (!["owner", "user"].includes(role)) throw new Error("--role must be owner or user");
const days = Math.min(30, Math.max(1, Number(opt("days", "7"))));
const note = opt("note", role === "owner" ? "first owner" : "").replace(/'/g, "''").slice(0, 80);
const where = args.includes("--local") ? "--local" : "--remote";

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
let code = "";
while (code.length < 10) for (const b of randomBytes(20)) if (b < 248 && code.length < 10) code += ALPHABET[b % 31];
const hash = createHash("sha256").update(code).digest("hex");
const now = Date.now();
const sql =
  `INSERT INTO invite (id, code_hash, note, role, created_at, expires_at) VALUES ` +
  `('${randomUUID()}', '${hash}', '${note}', '${role}', ${now}, ${now + days * 86_400_000});`;

// Through a file: a Windows shell would split a --command argument at its spaces.
const dir = mkdtempSync(join(tmpdir(), "pntome-invite-"));
const file = join(dir, "invite.sql");
writeFileSync(file, sql);
try {
  execFileSync("npx", ["wrangler", "d1", "execute", "pntome", where, `--file="${file}"`], {
    stdio: ["ignore", "ignore", "inherit"],
    shell: process.platform === "win32",
    env: { ...process.env, CI: "true" },
  });
} catch {
  console.error("\nCould not write the invite to D1 (see the wrangler error above).");
  process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\nInvite (${role}, ${days} days, single use): ${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}\n`);
