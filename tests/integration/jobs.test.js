const express = require('express');
const request = require('supertest');

const { connection } = require('../../src/config/redis');
const { pool, query, initDB } = require('../../src/config/db');
const { taskQueue, dlqQueue } = require('../../src/queues/taskQueue');
const { PRIORITY, JOB_TYPES } = require('../../src/config/constants');
const jobRoutes = require('../../src/routes/jobs');

// Build the app from the real router without importing src/server.js,
// which starts listening and polling as soon as it is required.
const app = express();
app.use(express.json());
app.use('/api/jobs', jobRoutes);

const VALID_TYPE = Object.values(JOB_TYPES)[0];

// Unique per run, so reruns never collide with leftovers in a shared dev database.
const RUN = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const createdIds = [];

async function createJob(body) {
  const res = await request(app).post('/api/jobs').send(body);
  if (res.body.jobId) createdIds.push(res.body.jobId);
  return res;
}

beforeAll(async () => {
  await initDB();
});

afterAll(async () => {
  const ids = [...new Set(createdIds)];
  for (const id of ids) {
    try {
      const job = await taskQueue.getJob(id);
      if (job) await job.remove();
    } catch (_) { /* job may already be gone */ }
  }
  if (ids.length) {
    await query('DELETE FROM jobs WHERE id = ANY($1)', [ids]);
  }
  await taskQueue.close();
  await dlqQueue.close();
  await connection.quit();
  await pool.end();
});

describe('POST /api/jobs', () => {
  test('rejects an invalid job type', async () => {
    const res = await request(app)
      .post('/api/jobs')
      .send({ type: 'not-a-real-type', data: { run: RUN } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid type/);
  });

  test('rejects a missing data payload', async () => {
    const res = await request(app).post('/api/jobs').send({ type: VALID_TYPE });
    expect(res.status).toBe(400);
  });

  test('rejects a non-object data payload', async () => {
    const res = await request(app)
      .post('/api/jobs')
      .send({ type: VALID_TYPE, data: 'just a string' });
    expect(res.status).toBe(400);
  });

  test('creates a job and persists it with default priority', async () => {
    const res = await createJob({ type: VALID_TYPE, data: { run: RUN, case: 'create' } });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.jobId).toBe('string');

    const saved = await request(app).get(`/api/jobs/${res.body.jobId}`);
    expect(saved.status).toBe(200);
    expect(saved.body.type).toBe(VALID_TYPE);
    expect(saved.body.status).toBe('waiting');
    expect(saved.body.priority).toBe(PRIORITY.NORMAL);
  });

  test('stores a custom priority', async () => {
    const res = await createJob({
      type: VALID_TYPE,
      data: { run: RUN, case: 'priority' },
      priority: PRIORITY.HIGH,
    });
    expect(res.status).toBe(201);

    const saved = await request(app).get(`/api/jobs/${res.body.jobId}`);
    expect(saved.body.priority).toBe(PRIORITY.HIGH);

    const queued = await taskQueue.getJob(res.body.jobId);
    expect(queued.opts.priority).toBe(PRIORITY.HIGH);
  });

  test('applies the requested delay to the queued job', async () => {
    const res = await createJob({
      type: VALID_TYPE,
      data: { run: RUN, case: 'delay' },
      delayMs: 60000,
    });
    expect(res.status).toBe(201);

    const queued = await taskQueue.getJob(res.body.jobId);
    expect(queued.opts.delay).toBe(60000);
  });
});

describe('idempotent deduplication', () => {
  test('identical payloads produce the same job id and a single database row', async () => {
    const body = { type: VALID_TYPE, data: { run: RUN, case: 'dedupe' } };

    const first = await createJob(body);
    const second = await createJob(body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.jobId).toBe(first.body.jobId);

    const { rows } = await query('SELECT COUNT(*) AS n FROM jobs WHERE id = $1', [
      first.body.jobId,
    ]);
    expect(parseInt(rows[0].n, 10)).toBe(1);
  });

  test('different payloads produce different job ids', async () => {
    const a = await createJob({ type: VALID_TYPE, data: { run: RUN, case: 'diff-a' } });
    const b = await createJob({ type: VALID_TYPE, data: { run: RUN, case: 'diff-b' } });
    expect(a.body.jobId).not.toBe(b.body.jobId);
  });

  test('a custom idempotencyKey becomes the job id and wins over the payload', async () => {
    const key = `idem-${RUN}`;

    const first = await createJob({
      type: VALID_TYPE,
      data: { run: RUN, case: 'key-1' },
      idempotencyKey: key,
    });
    const second = await createJob({
      type: VALID_TYPE,
      data: { run: RUN, case: 'key-2' },
      idempotencyKey: key,
    });

    expect(first.body.jobId).toBe(key);
    expect(second.body.jobId).toBe(key);
  });
});

describe('GET /api/jobs/:id', () => {
  test('returns 404 for an unknown job', async () => {
    const res = await request(app).get(`/api/jobs/does-not-exist-${RUN}`);
    expect(res.status).toBe(404);
  });
});

describe('GET /api/jobs/stats', () => {
  test('returns numeric counts for every status', async () => {
    const res = await request(app).get('/api/jobs/stats');
    expect(res.status).toBe(200);
    for (const key of ['waiting', 'active', 'completed', 'failed', 'delayed', 'dlq']) {
      expect(typeof res.body[key]).toBe('number');
    }
  });
});

describe('GET /api/jobs', () => {
  test('lists jobs filtered by type and includes a newly created job', async () => {
    const created = await createJob({ type: VALID_TYPE, data: { run: RUN, case: 'list' } });

    const res = await request(app).get(`/api/jobs?type=${VALID_TYPE}&limit=100`);
    expect(res.status).toBe(200);
    expect(res.body.jobs.map(j => j.id)).toContain(created.body.jobId);
  });

  test('respects the limit and echoes paging values', async () => {
    const res = await request(app).get('/api/jobs?limit=1&page=1');
    expect(res.status).toBe(200);
    expect(res.body.jobs.length).toBeLessThanOrEqual(1);
    expect(res.body.limit).toBe(1);
    expect(res.body.page).toBe(1);
  });
});

describe('DELETE /api/jobs/:id', () => {
  test('cancels a job: removes it from the queue and marks it cancelled', async () => {
    const created = await createJob({ type: VALID_TYPE, data: { run: RUN, case: 'cancel' } });
    const id = created.body.jobId;

    const res = await request(app).delete(`/api/jobs/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const saved = await request(app).get(`/api/jobs/${id}`);
    expect(saved.body.status).toBe('cancelled');

    const queued = await taskQueue.getJob(id);
    expect(queued).toBeFalsy();
  });
});

describe('POST /api/jobs/dlq/:id/replay', () => {
  test('returns 404 for an unknown dead-letter job', async () => {
    const res = await request(app).post('/api/jobs/dlq/999999999/replay');
    expect(res.status).toBe(404);
  });
});