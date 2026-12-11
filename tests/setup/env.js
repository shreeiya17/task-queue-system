// Always point tests at local Docker containers. Assigned unconditionally, so a
// REDIS_URL or DATABASE_URL from your shell or .env (for example a Railway one)
// can never be used by the tests.
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6380';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgres://taskuser:taskpassword@127.0.0.1:5433/taskqueue_test';

const local = h => ['127.0.0.1', 'localhost'].includes(h);
const db = new URL(process.env.DATABASE_URL);
const redis = new URL(process.env.REDIS_URL);
if (!local(db.hostname) || !local(redis.hostname) || !db.pathname.endsWith('_test')) {
  throw new Error('Tests must run against local Redis and a local *_test database');
}