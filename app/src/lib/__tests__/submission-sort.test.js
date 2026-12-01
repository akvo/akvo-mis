import { toMs, activityTimestamp } from '../submission-sort';

const ms = (iso) => new Date(iso).getTime();

describe('toMs', () => {
  it('returns 0 for empty/invalid and ms for valid dates', () => {
    expect(toMs(null)).toBe(0);
    expect(toMs(undefined)).toBe(0);
    expect(toMs('not-a-date')).toBe(0);
    expect(toMs('2026-03-01T00:00:00Z')).toBe(ms('2026-03-01T00:00:00Z'));
  });
});

describe('activityTimestamp (#602)', () => {
  it('local rows use submittedAt, falling back to createdAt', () => {
    expect(
      activityTimestamp({
        locallyCreated: 1,
        submittedAt: '2026-05-01T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
      }),
    ).toBe(ms('2026-05-01T00:00:00Z'));
    expect(
      activityTimestamp({
        locallyCreated: 1,
        submittedAt: null,
        createdAt: '2026-01-01T00:00:00Z',
      }),
    ).toBe(ms('2026-01-01T00:00:00Z'));
  });

  it('downloaded rows use syncedAt (the displayed date), not the createdAt download time', () => {
    // The bug: sorting a downloaded row by its createdAt (download time) instead of syncedAt.
    expect(
      activityTimestamp({
        locallyCreated: 0,
        syncedAt: '2022-01-17T00:00:00Z',
        createdAt: '2026-11-30T00:00:00Z',
      }),
    ).toBe(ms('2022-01-17T00:00:00Z'));
  });

  it('a registration rises to its newest monitoring submission', () => {
    expect(
      activityTimestamp(
        {
          locallyCreated: 1,
          submittedAt: '2026-02-01T00:00:00Z',
          createdAt: '2026-02-01T00:00:00Z',
        },
        '2026-09-01T00:00:00Z',
      ),
    ).toBe(ms('2026-09-01T00:00:00Z'));
  });
});
