import { makeInMemoryDb, createCrudSchema } from '../../test-helpers/in-memory-db';
import { up, down } from '../17_add_dataId_unique_index';

let db;
beforeEach(() => {
  db = makeInMemoryDb();
  createCrudSchema(db);
});
afterEach(() => db.raw.close());

const insert = (id, dataId) =>
  db.raw.prepare('INSERT INTO datapoints (id, dataId) VALUES (?, ?)').run(id, dataId);

test('collapses pre-existing duplicate dataId rows, keeping the lowest id', async () => {
  insert(1, 500); // kept (lowest id for dataId 500)
  insert(2, 500); // dropped
  insert(3, 501); // kept
  await up(db);
  const rows = db.raw.prepare('SELECT id FROM datapoints ORDER BY id').all();
  expect(rows.map((r) => r.id)).toEqual([1, 3]);
});

test('keeps every NULL-dataId row (legacy / device-own) — NULLs are distinct', async () => {
  insert(1, null);
  insert(2, null);
  insert(3, 700);
  await up(db);
  expect(db.raw.prepare('SELECT COUNT(*) AS n FROM datapoints').get().n).toBe(3);
});

test('the unique index then rejects a duplicate dataId insert', async () => {
  insert(1, 900);
  await up(db);
  expect(() => insert(2, 900)).toThrow(/UNIQUE/);
  // NULLs stay insertable (device rounds not yet reconciled).
  expect(() => insert(3, null)).not.toThrow();
});

test('is idempotent and down drops the index', async () => {
  await up(db);
  await expect(up(db)).resolves.not.toThrow();
  await down(db);
  const idx = db.raw
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_datapoints_dataId'")
    .all();
  expect(idx).toHaveLength(0);
});
