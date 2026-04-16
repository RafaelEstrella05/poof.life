#!/usr/bin/env node
/**
 * Migration: add subscription tier columns to users and create site_subscriptions table.
 * Run once: node web/db/migrate-subscriptions.js
 */
import { config as dotenvConfig } from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: path.join(__dirname, '..', '..', '.env') });
dotenvConfig({ path: path.join(__dirname, '..', '.env') });

import { query } from '../db/pool.js';

async function up() {
  console.log('Running migration: subscriptions…');

  // 1. Add tier columns to users
  await query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'starter'
        CHECK (tier IN ('starter', 'standard', 'premium')),
      ADD COLUMN IF NOT EXISTS tier_purchased_at  TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS tier_payment_ref   TEXT,
      ADD COLUMN IF NOT EXISTS tier_amount_usd    NUMERIC(10,2)
  `);
  console.log('  ✓ users: tier columns added');

  // 2. Monthly hosting subscriptions per site
  await query(`
    CREATE TABLE IF NOT EXISTS site_subscriptions (
      id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
      site_id       UUID          NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      user_id       UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount_usd    NUMERIC(10,2) NOT NULL,
      payment_ref   TEXT          NOT NULL,
      subscribed_at TIMESTAMPTZ   NOT NULL DEFAULT now(),
      expires_at    TIMESTAMPTZ   NOT NULL,
      is_test       BOOLEAN       NOT NULL DEFAULT true
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS site_subscriptions_site_id_idx ON site_subscriptions(site_id)`);
  await query(`CREATE INDEX IF NOT EXISTS site_subscriptions_user_id_idx ON site_subscriptions(user_id)`);
  console.log('  ✓ site_subscriptions table created');

  console.log('Migration complete.');
  process.exit(0);
}

up().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
