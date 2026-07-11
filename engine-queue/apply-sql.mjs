#!/usr/bin/env node
// apply-sql.mjs — run a .sql file against the antfarm-queue Postgres DB from
// the terminal, so you never open the Supabase web SQL editor for this project.
//
// The DB connection string (which contains your db password) is read from
// engine-queue/.queue-db-url (gitignored) or the ANTFARM_QUEUE_DB_URL env var.
// The password NEVER lives in this file or in your shell history.
//
// Usage:  node ~/Desktop/antfarm/engine-queue/apply-sql.mjs sql/005_audit.sql
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));

function connString() {
  if (process.env.ANTFARM_QUEUE_DB_URL) return process.env.ANTFARM_QUEUE_DB_URL.trim();
  const f = path.join(here, ".queue-db-url");
  if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").trim();
  console.error(
    "No DB connection string found.\n" +
      "Create engine-queue/.queue-db-url containing your antfarm-queue Postgres URI,\n" +
      "or set ANTFARM_QUEUE_DB_URL. Get the URI from Supabase > Settings > Database > Connection string (URI)."
  );
  process.exit(1);
}

const rel = process.argv[2];
if (!rel) {
  console.error("Usage: node apply-sql.mjs <path-to.sql>  (path relative to engine-queue/ or absolute)");
  process.exit(1);
}
const sqlPath = path.isAbsolute(rel) ? rel : path.join(here, rel);
if (!fs.existsSync(sqlPath)) {
  console.error("SQL file not found: " + sqlPath);
  process.exit(1);
}
const sql = fs.readFileSync(sqlPath, "utf8");

const { Client } = pg;
const client = new Client({ connectionString: connString() });
try {
  await client.connect();
  await client.query(sql);
  console.log("Applied " + path.basename(sqlPath) + " OK.");
} catch (e) {
  console.error("Failed: " + e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
