-- poof.life PostgreSQL schema
-- Fresh install: drop schema and recreate before running.
-- No ALTER TABLE — everything defined here from scratch.

-- ── Users ──────────────────────────────────────────────────────────────────────
CREATE TABLE users (
  id                         UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  email                      TEXT          NOT NULL UNIQUE,
  username                   TEXT          NOT NULL UNIQUE,
  password_hash              TEXT          NOT NULL,
  role                       TEXT          NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  tier                       TEXT          NOT NULL DEFAULT 'starter' CHECK (tier IN ('starter', 'standard', 'premium')),
  tier_purchased_at          TIMESTAMPTZ,
  tier_payment_ref           TEXT,
  tier_amount_usd            NUMERIC(10,2),
  subscription_status        TEXT          NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused')),
  tier_expires_at            TIMESTAMPTZ,
  tier_next                  TEXT          CHECK (tier_next IN ('starter','standard','premium')),
  subscription_autopay       BOOLEAN       NOT NULL DEFAULT false,
  subscription_cancelled_at  TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at                 TIMESTAMPTZ
);
CREATE INDEX users_sub_status_expires_idx ON users (subscription_status, tier_expires_at) WHERE subscription_status IN ('active','cancelled');

-- ── Email verification (pending signups before account creation) ───────────────
CREATE TABLE email_verification_tokens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email       TEXT        NOT NULL UNIQUE,
  code        TEXT        NOT NULL,
  data        JSONB       NOT NULL,
  attempts    INTEGER     NOT NULL DEFAULT 0,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Express session storage (managed by connect-pg-simple) ─────────────────────
CREATE TABLE http_sessions (
  sid     VARCHAR     NOT NULL PRIMARY KEY,
  sess    JSON        NOT NULL,
  expire  TIMESTAMPTZ NOT NULL
);
CREATE INDEX http_sessions_expire_idx ON http_sessions (expire);

-- ── Sites ─────────────────────────────────────────────────────────────────────
CREATE TABLE sites (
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
CREATE INDEX sites_user_id_idx ON sites (user_id);

-- ── Chat sessions ──────────────────────────────────────────────────────────────
CREATE TABLE chat_sessions (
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
CREATE INDEX chat_sessions_user_id_idx ON chat_sessions (user_id);
CREATE INDEX chat_sessions_updated_at_idx ON chat_sessions (updated_at DESC);

-- ── Chat messages ─────────────────────────────────────────────────────────────
CREATE TABLE chat_messages (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id UUID        NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role            TEXT        NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content         JSONB       NOT NULL,
  question_data   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX chat_messages_session_idx ON chat_messages (chat_session_id, created_at);

-- ── Image analyses ────────────────────────────────────────────────────────────
CREATE TABLE image_analyses (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id UUID        NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  filename        TEXT        NOT NULL,
  mime_type       TEXT        NOT NULL DEFAULT 'image/jpeg',
  analysis        JSONB       NOT NULL,
  sort_order      INTEGER     NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX image_analyses_session_idx ON image_analyses (chat_session_id);

-- ── History snapshots ─────────────────────────────────────────────────────────
CREATE TABLE session_snapshots (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id UUID        NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  snapshot_index  INTEGER     NOT NULL,
  eu_history      JSONB       NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (chat_session_id, snapshot_index)
);
CREATE INDEX session_snapshots_session_idx ON session_snapshots (chat_session_id);

-- ── Site subscriptions ────────────────────────────────────────────────────────
CREATE TABLE site_subscriptions (
  id                   UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id              UUID          NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  user_id              UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_usd           NUMERIC(10,2) NOT NULL,
  payment_ref          TEXT          NOT NULL,
  subscribed_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  expires_at           TIMESTAMPTZ   NOT NULL,
  is_test              BOOLEAN       NOT NULL DEFAULT true,
  subscription_status  TEXT          NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','paused')),
  autopay              BOOLEAN       NOT NULL DEFAULT false,
  cancelled_at         TIMESTAMPTZ
);
CREATE INDEX site_subscriptions_site_id_idx ON site_subscriptions(site_id);
CREATE INDEX site_subscriptions_user_id_idx ON site_subscriptions(user_id);
CREATE INDEX site_subs_status_expires_idx ON site_subscriptions (subscription_status, expires_at) WHERE subscription_status IN ('active','cancelled');

-- ── Usage events ──────────────────────────────────────────────────────────────
CREATE TABLE usage_events (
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
CREATE INDEX usage_events_session_idx ON usage_events (chat_session_id);
CREATE INDEX usage_events_user_idx    ON usage_events (user_id);
CREATE INDEX usage_events_type_idx    ON usage_events (event_type);
CREATE INDEX usage_events_date_idx    ON usage_events (created_at DESC);

-- ── Revision feedback ─────────────────────────────────────────────────────────
CREATE TABLE revision_feedback (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id  UUID        REFERENCES chat_sessions(id) ON DELETE SET NULL,
  user_id          UUID        REFERENCES users(id) ON DELETE SET NULL,
  usage_event_id   UUID        REFERENCES usage_events(id) ON DELETE SET NULL,
  vote             TEXT        NOT NULL CHECK (vote IN ('up', 'down')),
  revision_request TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX revision_feedback_session_idx ON revision_feedback (chat_session_id);
CREATE INDEX revision_feedback_user_idx    ON revision_feedback (user_id);
