#!/usr/bin/env node
/**
 * Migration: add subscription lifecycle columns to users and site_subscriptions.
 * Run once: node web/db/migrate-subscription-billing.js
 */
import { config as dotenvConfig } from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: path.join(__dirname, '..', '..', '.env') });
dotenvConfig({ path: path.join(__dirname, '..', '.env') });

import { query } from '../db/pool.js';

async function up() {
  console.log('Running migration: subscription-billing…');

  // 1. Subscription lifecycle columns on users
  await query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS subscription_status       TEXT NOT NULL DEFAULT 'active'
        CHECK (subscription_status IN ('active','cancelled','paused')),
      ADD COLUMN IF NOT EXISTS tier_expires_at           TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS tier_next                 TEXT
        CHECK (tier_next IN ('starter','standard','premium')),
      ADD COLUMN IF NOT EXISTS subscription_autopay      BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS subscription_cancelled_at TIMESTAMPTZ
  `);
  console.log('  ✓ users: subscription columns added');

  // 2. Backfill tier_expires_at for existing users
  await query(`
    UPDATE users
    SET tier_expires_at = COALESCE(tier_purchased_at, now()) + INTERVAL '30 days'
    WHERE tier_expires_at IS NULL
  `);
  console.log('  ✓ users: tier_expires_at backfilled');

  // 3. Subscription status + autopay on site_subscriptions
  await query(`
    ALTER TABLE site_subscriptions
      ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'active'
        CHECK (subscription_status IN ('active','cancelled','paused')),
      ADD COLUMN IF NOT EXISTS autopay             BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS cancelled_at        TIMESTAMPTZ
  `);
  console.log('  ✓ site_subscriptions: subscription columns added');

  // 4. Performance indexes
  await query(`
    CREATE INDEX IF NOT EXISTS users_sub_status_expires_idx
      ON users (subscription_status, tier_expires_at)
      WHERE subscription_status IN ('active','cancelled')
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS site_subs_status_expires_idx
      ON site_subscriptions (subscription_status, expires_at)
      WHERE subscription_status IN ('active','cancelled')
  `);
  console.log('  ✓ indexes created');

  console.log('Migration complete.');
  process.exit(0);
}

up().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
