-- poof.life PostgreSQL schema
-- Run once on a fresh database (or apply via docker-entrypoint-initdb.d).

-- ── Users ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id                         UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  email                      TEXT          NOT NULL UNIQUE,
  username                   TEXT          NOT NULL UNIQUE,
  password_hash              TEXT          NOT NULL,
  role                       TEXT          NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  tier                       TEXT          NOT NULL DEFAULT 'starter' CHECK (tier IN ('starter', 'standard', 'premium')),
  tier_purchased_at          TIMESTAMPTZ,
  tier_payment_ref           TEXT,
  tier_amount_usd            NUMERIC(10,2),
  -- subscription lifecycle
  subscription_status        TEXT          NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused')),
  tier_expires_at            TIMESTAMPTZ,
  tier_next                  TEXT          CHECK (tier_next IN ('starter','standard','premium')),
  subscription_autopay       BOOLEAN       NOT NULL DEFAULT false,
  subscription_cancelled_at  TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at                 TIMESTAMPTZ
);
-- Upgrade: add tier columns to existing databases
ALTER TABLE users ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'starter' CHECK (tier IN ('starter', 'standard', 'premium'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS tier_purchased_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS tier_payment_ref TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS tier_amount_usd NUMERIC(10,2);
-- Upgrade: add subscription lifecycle columns
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS tier_expires_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS tier_next TEXT CHECK (tier_next IN ('starter','standard','premium'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_autopay BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_cancelled_at TIMESTAMPTZ;
UPDATE users SET tier_expires_at = COALESCE(tier_purchased_at, now()) + INTERVAL '30 days' WHERE tier_expires_at IS NULL;
CREATE INDEX IF NOT EXISTS users_sub_status_expires_idx ON users (subscription_status, tier_expires_at) WHERE subscription_status IN ('active','cancelled');

-- ── Express session storage (managed by connect-pg-simple) ─────────────────────
CREATE TABLE IF NOT EXISTS http_sessions (
  sid     VARCHAR     NOT NULL PRIMARY KEY,
  sess    JSON        NOT NULL,
  expire  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS http_sessions_expire_idx ON http_sessions (expire);

-- ── Sites (replaces test-sites/registry.json) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS sites (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT        NOT NULL UNIQUE,
  port         INTEGER,
  pid          INTEGER,
  status       TEXT        NOT NULL DEFAULT 'local'
                           CHECK (status IN ('local', 'published', 'deleted')),
  vercel_url   TEXT,
  published_at TIMESTAMPTZ,
  app_version  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Upgrade: add published_at to existing databases
ALTER TABLE sites ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
-- Upgrade: add app_version to existing databases
ALTER TABLE sites ADD COLUMN IF NOT EXISTS app_version TEXT;
CREATE INDEX IF NOT EXISTS sites_user_id_idx ON sites (user_id);

-- ── Chat sessions ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chat_sessions (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  site_id        UUID        REFERENCES sites(id) ON DELETE SET NULL,
  event_hint     TEXT,
  state          TEXT        NOT NULL DEFAULT 'idle'
                             CHECK (state IN ('idle', 'planning', 'building', 'revision', 'done')),
  eu_context     TEXT,
  eu_raw_html    TEXT,
  eu_brand_brief JSONB,
  eu_gen_id      INTEGER     NOT NULL DEFAULT 0,
  eu_build_step  TEXT        CHECK (eu_build_step IN ('brand_brief', 'copywriting', 'html')),
  eu_copy_doc    JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Upgrade: add build step tracking to existing databases
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS eu_build_step TEXT CHECK (eu_build_step IN ('brand_brief', 'copywriting', 'html'));
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS eu_copy_doc JSONB;
CREATE INDEX IF NOT EXISTS chat_sessions_user_id_idx ON chat_sessions (user_id);
CREATE INDEX IF NOT EXISTS chat_sessions_updated_at_idx ON chat_sessions (updated_at DESC);

-- ── Chat messages (full conversation history) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS chat_messages (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id UUID        NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role            TEXT        NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content         JSONB       NOT NULL,
  question_data   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_messages_session_idx ON chat_messages (chat_session_id, created_at);

-- ── Image analyses (per chat session; base64 NOT stored here) ─────────────────
CREATE TABLE IF NOT EXISTS image_analyses (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id UUID        NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  filename        TEXT        NOT NULL,
  mime_type       TEXT        NOT NULL DEFAULT 'image/jpeg',
  analysis        JSONB       NOT NULL,
  sort_order      INTEGER     NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS image_analyses_session_idx ON image_analyses (chat_session_id);

-- ── History snapshots (undo support; was session.euHistorySnapshots[]) ─────────
CREATE TABLE IF NOT EXISTS session_snapshots (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id UUID        NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  snapshot_index  INTEGER     NOT NULL,
  eu_history      JSONB       NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (chat_session_id, snapshot_index)
);
CREATE INDEX IF NOT EXISTS session_snapshots_session_idx ON session_snapshots (chat_session_id);

-- ── Site subscriptions (monthly hosting per site) ─────────────────────────────
CREATE TABLE IF NOT EXISTS site_subscriptions (
  id                   UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id              UUID          NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  user_id              UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_usd           NUMERIC(10,2) NOT NULL,
  payment_ref          TEXT          NOT NULL,
  subscribed_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  expires_at           TIMESTAMPTZ   NOT NULL,
  is_test              BOOLEAN       NOT NULL DEFAULT true,
  -- subscription lifecycle
  subscription_status  TEXT          NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused')),
  autopay              BOOLEAN       NOT NULL DEFAULT false,
  cancelled_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS site_subscriptions_site_id_idx ON site_subscriptions(site_id);
CREATE INDEX IF NOT EXISTS site_subscriptions_user_id_idx ON site_subscriptions(user_id);
-- Upgrade: add subscription lifecycle columns to site_subscriptions
ALTER TABLE site_subscriptions ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused'));
ALTER TABLE site_subscriptions ADD COLUMN IF NOT EXISTS autopay BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE site_subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS site_subs_status_expires_idx ON site_subscriptions (subscription_status, expires_at) WHERE subscription_status IN ('active','cancelled');

-- ── Usage tracking (added via applyMigrations / migrate-usage.js) ──────────────
-- See web/db/migrate-usage.js for the full DDL.
-- usage_events: one row per Claude API call (tokens, cost, event_type, model)
-- revision_feedback: user thumbs up/down on each revision (linked to usage_event)
