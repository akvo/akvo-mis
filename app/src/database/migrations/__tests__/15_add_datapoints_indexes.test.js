import { makeInMemoryDb, createCrudSchema } from '../../test-helpers/in-memory-db';
import { up, down } from '../15_add_datapoints_indexes';

let db;
beforeEach(() => {
  db = makeInMemoryDb();
  createCrudSchema(db);
});
afterEach(() => db.raw.close());

test('creates indexes and the Submission list query uses them (no full scan)', async () => {
  await up(db);
  // Mirrors selectDataPointsByFormAndSubmitted (form + user + uuid).
  const plan = db.raw
    .prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM datapoints WHERE form = ? AND user = ? AND uuid = ? ORDER BY id DESC',
    )
    .all(2, 7, 'plot-aaaa');
  const detail = plan.map((r) => r.detail).join(' | ');
  expect(detail).toMatch(/USING INDEX idx_datapoints_form_uuid/);
});

test('is idempotent (re-running up does not throw)', async () => {
  await up(db);
  await expect(up(db)).resolves.not.toThrow();
});

test('down drops the indexes', async () => {
  await up(db);
  await down(db);
  const idx = db.raw
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_datapoints%'")
    .all();
  expect(idx).toHaveLength(0);
});
