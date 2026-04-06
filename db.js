/**
 * db.js — SQLite database layer for image analyses.
 *
 * Uses Node.js's built-in node:sqlite (Node >= 22.5) — no native build needed.
 *
 * Designed for easy migration to Postgres/MySQL:
 *   - All queries use standard SQL (no SQLite-specific syntax)
 *   - JSON stored as TEXT  →  use JSONB in Postgres, JSON type in MySQL
 *   - AUTOINCREMENT IDs    →  swap for SERIAL / UUID as needed
 *   - DatabaseSync calls   →  replace with pg / mysql2 query wrappers
 *
 * Public API:
 *   getAnalyzedFilepaths()  → Set<string>
 *   upsertAnalysis(data)    → void
 *   getAllSites()            → string[]
 *   getImagesBySite(id)     → Row[]
 *   getAllImages()           → Row[]
 *   close()                 → void
 */

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DB_PATH = path.join(__dirname, 'images.db');

// Increment this when adding a new migration entry below.
const CURRENT_SCHEMA_VERSION = 1; // eslint-disable-line no-unused-vars

let _db = null;

// ---------------------------------------------------------------------------
// Connection (lazy singleton)
// ---------------------------------------------------------------------------

function db() {
  if (!_db) {
    _db = new DatabaseSync(DB_PATH);
    // WAL mode gives better concurrent read performance
    _db.exec("PRAGMA journal_mode = WAL");
    _db.exec("PRAGMA foreign_keys = ON");
    migrate(_db);
  }
  return _db;
}

// ---------------------------------------------------------------------------
// Schema migrations
// ---------------------------------------------------------------------------

function migrate(conn) {
  // Always-safe: create the migration tracking table first
  conn.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const appliedVersions = new Set(
    conn.prepare('SELECT version FROM schema_migrations').all().map(r => r.version)
  );

  for (const [version, sql] of getMigrations()) {
    if (appliedVersions.has(version)) continue;

    // Run each migration in a transaction so partial failures roll back cleanly
    conn.exec('BEGIN');
    try {
      conn.exec(sql);
      conn.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
      conn.exec('COMMIT');
    } catch (err) {
      conn.exec('ROLLBACK');
      throw err;
    }

    console.log(`  [db] Applied migration v${version}`);
  }
}

/**
 * Add future schema changes here as new [version, sql] entries.
 * Never modify existing entries — always add new ones.
 */
function getMigrations() {
  return [
    [
      1,
      `
      -- Main analysis table.
      -- description + metadata are TEXT/JSON for DB portability.
      -- In Postgres: ALTER COLUMN description TYPE JSONB USING description::jsonb
      CREATE TABLE IF NOT EXISTS image_analyses (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id      TEXT    NOT NULL,
        filename     TEXT    NOT NULL,
        filepath     TEXT    NOT NULL UNIQUE,
        width        INTEGER,
        height       INTEGER,
        orientation  TEXT    CHECK(orientation IN ('portrait', 'landscape', 'square')),
        aspect_ratio REAL,
        file_size_kb REAL,
        analyzed_at  TEXT    NOT NULL DEFAULT (datetime('now')),
        description  TEXT    NOT NULL DEFAULT '{}',
        metadata     TEXT    NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_analyses_site_id  ON image_analyses(site_id);
      CREATE INDEX IF NOT EXISTS idx_analyses_filepath ON image_analyses(filepath);
      `,
    ],
    // Example future migration:
    // [2, `ALTER TABLE image_analyses ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`],
  ];
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Returns a Set of all filepaths already stored in the DB. */
export function getAnalyzedFilepaths() {
  return new Set(
    db()
      .prepare('SELECT filepath FROM image_analyses')
      .all()
      .map(r => r.filepath)
  );
}

/**
 * Insert or update a single image analysis record.
 *
 * @param {object} data
 * @param {string} data.site_id
 * @param {string} data.filename
 * @param {string} data.filepath       - absolute path on disk
 * @param {number} [data.width]
 * @param {number} [data.height]
 * @param {string} [data.orientation]  - 'portrait' | 'landscape' | 'square'
 * @param {number} [data.aspect_ratio]
 * @param {number} [data.file_size_kb]
 * @param {object} data.description    - structured vision output (will be JSON-serialized)
 * @param {object} [data.metadata]     - extra fields for future use
 */
export function upsertAnalysis(data) {
  const {
    site_id,
    filename,
    filepath,
    width = null,
    height = null,
    orientation = null,
    aspect_ratio = null,
    file_size_kb = null,
    description,
    metadata = {},
  } = data;

  db()
    .prepare(
      `
      INSERT INTO image_analyses
        (site_id, filename, filepath, width, height, orientation, aspect_ratio,
         file_size_kb, description, metadata, analyzed_at)
      VALUES
        (@site_id, @filename, @filepath, @width, @height, @orientation, @aspect_ratio,
         @file_size_kb, @description, @metadata, datetime('now'))
      ON CONFLICT(filepath) DO UPDATE SET
        site_id      = excluded.site_id,
        filename     = excluded.filename,
        width        = excluded.width,
        height       = excluded.height,
        orientation  = excluded.orientation,
        aspect_ratio = excluded.aspect_ratio,
        file_size_kb = excluded.file_size_kb,
        description  = excluded.description,
        metadata     = excluded.metadata,
        analyzed_at  = excluded.analyzed_at
    `
    )
    .run({
      site_id,
      filename,
      filepath,
      width,
      height,
      orientation,
      aspect_ratio,
      file_size_kb,
      description: JSON.stringify(description),
      metadata: JSON.stringify(metadata),
    });
}

/** Returns all distinct site IDs in alphabetical order. */
export function getAllSites() {
  return db()
    .prepare('SELECT DISTINCT site_id FROM image_analyses ORDER BY site_id')
    .all()
    .map(r => r.site_id);
}

/** Returns all analyses for one site, with JSON columns parsed into objects. */
export function getImagesBySite(site_id) {
  return db()
    .prepare('SELECT * FROM image_analyses WHERE site_id = ? ORDER BY filename')
    .all(site_id)
    .map(parseJsonColumns);
}

/** Returns all analyses across every site, with JSON columns parsed. */
export function getAllImages() {
  return db()
    .prepare('SELECT * FROM image_analyses ORDER BY site_id, filename')
    .all()
    .map(parseJsonColumns);
}

/** Close the database connection. Call this before process exit. */
export function close() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseJsonColumns(row) {
  return {
    ...row,
    description: safeJsonParse(row.description, {}),
    metadata: safeJsonParse(row.metadata, {}),
  };
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
