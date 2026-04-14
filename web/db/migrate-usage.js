/**
 * Migration: adds usage_events and revision_feedback tables.
 *
 * Run once:   node web/db/migrate-usage.js
 *
 * Required env vars:
 *   DATABASE_URL  - PostgreSQL connection string
 */

import { config as dotenvConfig } from "dotenv";
import { fileURLToPath } from "url";
import path from "path";
import { pool } from "./pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: path.join(__dirname, "../.env") });
dotenvConfig({ path: path.join(__dirname, "../../.env") });

const USAGE_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS usage_events (
  id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id  UUID          REFERENCES chat_sessions(id) ON DELETE SET NULL,
  user_id          UUID          REFERENCES users(id) ON DELETE SET NULL,
  model            TEXT          NOT NULL,
  event_type       TEXT          NOT NULL
                                 CHECK (event_type IN (
                                   'conversation_turn',
                                   'image_analysis',
                                   'build_brand_brief',
                                   'build_copywriting',
                                   'build_html_generation',
                                   'revision',
                                   'suggest_more_options'
                                 )),
  input_tokens     INTEGER       NOT NULL DEFAULT 0,
  output_tokens    INTEGER       NOT NULL DEFAULT 0,
  input_cost_usd   NUMERIC(12,8) NOT NULL DEFAULT 0,
  output_cost_usd  NUMERIC(12,8) NOT NULL DEFAULT 0,
  total_cost_usd   NUMERIC(12,8) NOT NULL DEFAULT 0,
  metadata         JSONB,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_events_session_idx ON usage_events (chat_session_id);
CREATE INDEX IF NOT EXISTS usage_events_user_idx    ON usage_events (user_id);
CREATE INDEX IF NOT EXISTS usage_events_type_idx    ON usage_events (event_type);
CREATE INDEX IF NOT EXISTS usage_events_date_idx    ON usage_events (created_at DESC);
`;

const REVISION_FEEDBACK_DDL = `
CREATE TABLE IF NOT EXISTS revision_feedback (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id  UUID        REFERENCES chat_sessions(id) ON DELETE SET NULL,
  user_id          UUID        REFERENCES users(id) ON DELETE SET NULL,
  usage_event_id   UUID        REFERENCES usage_events(id) ON DELETE SET NULL,
  vote             TEXT        NOT NULL CHECK (vote IN ('up', 'down')),
  revision_request TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS revision_feedback_session_idx ON revision_feedback (chat_session_id);
CREATE INDEX IF NOT EXISTS revision_feedback_user_idx    ON revision_feedback (user_id);
`;

try {
  await pool.query(USAGE_EVENTS_DDL);
  console.log("  ✓ usage_events table ready");
  await pool.query(REVISION_FEEDBACK_DDL);
  console.log("  ✓ revision_feedback table ready");
  console.log("\nMigration complete.");
} catch (e) {
  console.error("Migration failed:", e.message);
  process.exit(1);
} finally {
  await pool.end();
}
