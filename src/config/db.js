const { Pool } = require('pg');

// Pool = a group of reusable DB connections (efficient)
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 3000,
      connectionTimeoutMillis: 2000
    })
  : new Pool({
      host: process.env.DB_HOST || '127.0.0.1',
      port: process.env.DB_PORT || 5432,
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      max: 10,
      idleTimeoutMillis: 3000,
      connectionTimeoutMillis: 2000
    });

    pool.on('error', (err) => {
      console.error('Unexpected error on idle database client', err.message);
    });

// Create the jobs table (run once)
async function initDB() {
  const client = await pool.connect();
  try {
    // use client everywhere — not pool
    await client.query(`
      CREATE TABLE IF NOT EXISTS jobs (
        id           VARCHAR(100) PRIMARY KEY,
        type         VARCHAR(50)  NOT NULL,
        status       VARCHAR(20)  DEFAULT 'waiting'
                     CHECK (status IN ('waiting','active','completed','failed','dead','delayed','cancelled')),
        priority     INTEGER      DEFAULT 5,
        data         JSONB        NOT NULL,
        attempts     INTEGER      DEFAULT 0,
        max_attempts INTEGER      DEFAULT 3,
        result       JSONB,
        error        TEXT,
        error_stack  TEXT,
        progress     INTEGER      DEFAULT 0,
        created_at   TIMESTAMPTZ  DEFAULT NOW(),
        updated_at   TIMESTAMPTZ  DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        failed_at    TIMESTAMPTZ
      )
    `);
        // Allow 'cancelled' (set by DELETE /api/jobs/:id). CREATE TABLE IF NOT EXISTS
    // won't alter an existing table, so migrate the constraint explicitly.
    await client.query(`ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_status_check`);
    await client.query(`
      ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
      CHECK (status IN ('waiting','active','completed','failed','dead','delayed','cancelled'))
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_jobs_status  ON jobs(status);
      CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_type    ON jobs(type);
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS dlq_jobs (
        id              SERIAL PRIMARY KEY,
        original_job_id VARCHAR(100),
        type            VARCHAR(50),
        data            JSONB,
        error           TEXT,
        error_stack     TEXT,
        attempts        INTEGER,
        failed_at       TIMESTAMPTZ DEFAULT NOW(),
        replayed        BOOLEAN     DEFAULT FALSE,
        replayed_at     TIMESTAMPTZ
      )
    `);
    console.log('[DB] Tables initialised');
  } finally {
    client.release(); // always release
  }
}

async function query(text, params) {
  const start = Date.now();
  const result = await pool.query(text, params);
  if (Date.now() - start > 100)
    console.warn(`[DB] Slow query (${Date.now()-start}ms): ${text.slice(0,60)}`);
  return result;
}

module.exports = { pool, query, initDB };