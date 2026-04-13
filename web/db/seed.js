/**
 * Seed script: creates the admin user from environment variables.
 * Run once after applying the schema:
 *   node web/db/seed.js
 *
 * Required env vars (in .env or environment):
 *   DATABASE_URL   - PostgreSQL connection string
 *   ADMIN_EMAIL    - admin email (default: admin@poof.life)
 *   ADMIN_USERNAME - admin username (default: admin)
 *   ADMIN_PASSWORD - admin password (required)
 */

import { config as dotenvConfig } from "dotenv";
import { fileURLToPath } from "url";
import path from "path";
import bcrypt from "bcryptjs";
import { pool, query, queryOne } from "./pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: path.join(__dirname, "../.env") });
dotenvConfig({ path: path.join(__dirname, "../../.env") });

const email = (process.env.ADMIN_EMAIL ?? "admin@poof.life").toLowerCase();
const username = process.env.ADMIN_USERNAME ?? "admin";
const password = process.env.ADMIN_PASSWORD;

if (!password) {
  console.error("ADMIN_PASSWORD environment variable is required.");
  process.exit(1);
}

const hash = await bcrypt.hash(password, 12);

const existing = await queryOne(`SELECT id, email FROM users WHERE email = $1 OR username = $2`, [email, username]);
if (existing) {
  console.log(`Admin user already exists (${existing.email}). Skipping seed.`);
} else {
  const user = await queryOne(
    `INSERT INTO users (email, username, password_hash, role)
     VALUES ($1, $2, $3, 'admin') RETURNING id, email, username`,
    [email, username, hash]
  );
  console.log(`Admin user created: ${user.email} (id: ${user.id})`);
}

await pool.end();
