import pg from 'pg';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('[db] Unexpected pool error:', err.message);
});

/**
 * Run a parameterized query, return all rows.
 * @param {string} text
 * @param {any[]} [params]
 * @returns {Promise<any[]>}
 */
export async function query(text, params) {
  const client = await pool.connect();
  try {
    const result = await client.query(text, params);
    return result.rows;
  } finally {
    client.release();
  }
}

/**
 * Run a query expected to return at most one row.
 * Returns the row or null.
 * @param {string} text
 * @param {any[]} [params]
 * @returns {Promise<any|null>}
 */
export async function queryOne(text, params) {
  const rows = await query(text, params);
  return rows[0] ?? null;
}
