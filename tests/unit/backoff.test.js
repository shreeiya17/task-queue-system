const { calculateBackoffDelay } = require('../../src/utils/backoff');

describe('calculateBackoffDelay', () => {
  test.each([0, 1, 2, 3])('attempt %i stays within 20 percent of base * 2^attempt', attempt => {
    const nominal = 1000 * 2 ** attempt;
    for (let i = 0; i < 1000; i++) {
      const d = calculateBackoffDelay(attempt);
      expect(d).toBeGreaterThanOrEqual(nominal * 0.8);
      expect(d).toBeLessThanOrEqual(nominal * 1.2);
    }
  });

  test('is capped at 30 seconds', () => {
    expect(calculateBackoffDelay(10)).toBeLessThanOrEqual(30000);
  });

  test('jitter really varies the delay', () => {
    const samples = new Set(Array.from({ length: 50 }, () => calculateBackoffDelay(2)));
    expect(samples.size).toBeGreaterThan(1);
  });

  test('with zero jitter the delay is exactly exponential', () => {
    expect(calculateBackoffDelay(3, 1000, 0)).toBe(8000);
  });
});