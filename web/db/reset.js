/**
 * Reset script: drops all data and recreates the schema from scratch.
 * Run this before seed.js when starting fresh:
 *   node web/db/reset.js
 *   node web/db/seed.js
 *
 * WARNING: This destroys all data in the database.
 */

import { config as dotenvConfig } from "dotenv";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import { pool, query } from "./pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: path.join(__dirname, "../.env") });
dotenvConfig({ path: path.join(__dirname, "../../.env") });

console.log("Dropping schema...");
await query("DROP SCHEMA public CASCADE");
await query("CREATE SCHEMA public");
console.log("Schema dropped.");

const schemaPath = path.join(__dirname, "schema.sql");
const schemaSql = fs.readFileSync(schemaPath, "utf8");

console.log("Applying schema...");
await query(schemaSql);
console.log("Schema applied.");

await pool.end();
console.log("Done. Run `node web/db/seed.js` next to create the admin user and seed test sites.");
