/**
 * The datetime-local helpers read and write the viewer's own wall-clock time: Mark implemented's actual times typed
 * in India (UTC+05:30) or New York are stored as the instant the engineer meant, not shifted by the offset.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { fromLocalInput, toLocalInput } from './format';

const before = process.env.TZ;
afterAll(() => {
  if (before === undefined) delete process.env.TZ;
  else process.env.TZ = before;
});

describe('datetime-local helpers', () => {
  for (const [tz, wall] of [['Asia/Kolkata', '2026-12-16T15:30'], ['America/New_York', '2026-12-16T05:00'], ['UTC', '2026-12-16T10:00']] as const) {
    it(`show and read back local time in ${tz}`, () => {
      process.env.TZ = tz;
      const instant = '2026-12-16T10:00:00.000Z';
      expect(toLocalInput(instant)).toBe(wall);
      expect(fromLocalInput(wall)).toBe(instant);
      expect(fromLocalInput(toLocalInput(new Date(instant)))).toBe(instant);
    });
  }
  it('empty and invalid values', () => {
    expect(toLocalInput(null)).toBe('');
    expect(toLocalInput('not a date')).toBe('');
    expect(fromLocalInput('')).toBeNull();
  });
});
