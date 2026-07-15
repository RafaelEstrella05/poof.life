/**
 * Seed script: creates the admin user and seeds test sites to admin.
 * Run once after applying the schema:
 *   node web/db/seed.js
 *
 * Required env vars:
 *   DATABASE_URL   - PostgreSQL connection string
 *   ADMIN_EMAIL    - admin email (default: admin@example.com)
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

const email = (process.env.ADMIN_EMAIL ?? "admin@example.com").toLowerCase();
const username = process.env.ADMIN_USERNAME ?? "admin";
const password = process.env.ADMIN_PASSWORD;

if (!password) {
  console.error("ADMIN_PASSWORD environment variable is required.");
  process.exit(1);
}

const hash = await bcrypt.hash(password, 12);

let adminId;
const existing = await queryOne(`SELECT id, email FROM users WHERE email = $1 OR username = $2`, [email, username]);
if (existing) {
  adminId = existing.id;
  console.log(`Admin user already exists (${existing.email}). Skipping user creation.`);
} else {
  const user = await queryOne(
    `INSERT INTO users (email, username, password_hash, role, tier, subscription_status)
     VALUES ($1, $2, $3, 'admin', 'premium', 'active') RETURNING id, email, username`,
    [email, username, hash]
  );
  adminId = user.id;
  console.log(`Admin user created: ${user.email} (id: ${user.id})`);
}

// Seed test sites — assign all remaining test-site folders to admin
const TEST_SITES = [
  { name: "competitive-karaoke-night-jpg5w",                                          port: 3013 },
  { name: "fishing-tournament-u0t6z",                                                  port: 3014 },
  { name: "community-soccer-tournament-6phb0",                                         port: 3015 },
  { name: "milestone-first-birthday-celebration-post-event-relive-experience-382xy",  port: 3017 },
  { name: "quinceaera-lk3ct",                                                          port: null },
  { name: "solar-eclipse-watch-party-yamoy",                                           port: null },
  { name: "live-comedy-show-gysyn",                                                    port: null },
  { name: "rock-music-competition-ycprz",                                              port: null },
  { name: "amateur-racecar-tournament-blp1j",                                          port: null },
  { name: "kids-creative-workshop-cvokq",                                              port: null },
  { name: "race-car-show--motorsport-experience-fg7p7",                                port: null },
  { name: "community-festival-urgm5",                                                  port: null },
  { name: "sophisticated-rooftop-sunset-cocktail-party-psvw0",                         port: null },
  { name: "in-person-knit-along-qd0i6",                                                port: null },
];

let seeded = 0;
for (const site of TEST_SITES) {
  const result = await queryOne(
    `INSERT INTO sites (user_id, name, port, status)
     VALUES ($1, $2, $3, 'local')
     ON CONFLICT (name) DO NOTHING
     RETURNING id`,
    [adminId, site.name, site.port]
  );
  if (result) {
    console.log(`  Seeded site: ${site.name}`);
    seeded++;
  } else {
    console.log(`  Site already exists (skipped): ${site.name}`);
  }
}
console.log(`\nSeeded ${seeded}/${TEST_SITES.length} test sites to admin.`);

await pool.end();
