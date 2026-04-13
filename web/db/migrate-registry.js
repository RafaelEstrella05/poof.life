/**
 * One-time migration: imports existing test-sites/registry.json entries
 * into the PostgreSQL `sites` table, assigned to the admin user.
 *
 * Run once after seeding the admin user:
 *   node web/db/migrate-registry.js
 *
 * Required env vars:
 *   DATABASE_URL  - PostgreSQL connection string
 *   TEST_SITES_DIR (optional) - path to test-sites dir (default: ../../test-sites)
 */

import { config as dotenvConfig } from "dotenv";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import { pool, query, queryOne } from "./pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: path.join(__dirname, "../.env") });
dotenvConfig({ path: path.join(__dirname, "../../.env") });

const TEST_SITES_DIR = process.env.TEST_SITES_DIR ?? path.join(__dirname, "../../test-sites");
const REGISTRY_FILE = path.join(TEST_SITES_DIR, "registry.json");

if (!fs.existsSync(REGISTRY_FILE)) {
  console.log("No registry.json found. Nothing to migrate.");
  await pool.end();
  process.exit(0);
}

const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf-8"));
const sites = registry?.sites ?? [];

if (!sites.length) {
  console.log("Registry is empty. Nothing to migrate.");
  await pool.end();
  process.exit(0);
}

// Find the admin user
const admin = await queryOne(`SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1`);
if (!admin) {
  console.error("No admin user found. Run 'node web/db/seed.js' first.");
  await pool.end();
  process.exit(1);
}

let migrated = 0;
let skipped = 0;

for (const site of sites) {
  if (!site.name) { skipped++; continue; }
  try {
    await query(
      `INSERT INTO sites (user_id, name, port, pid, status, created_at)
       VALUES ($1, $2, $3, $4, 'local', $5)
       ON CONFLICT (name) DO NOTHING`,
      [
        admin.id,
        site.name,
        site.port ?? null,
        site.pid ?? null,
        site.createdAt ? new Date(site.createdAt) : new Date(),
      ]
    );
    migrated++;
    console.log(`  ✓ ${site.name}`);
  } catch (e) {
    console.error(`  ✗ ${site.name}: ${e.message}`);
    skipped++;
  }
}

console.log(`\nMigration complete: ${migrated} sites imported, ${skipped} skipped.`);
await pool.end();
