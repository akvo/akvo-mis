import { makeInMemoryDb, createCrudSchema } from '../../test-helpers/in-memory-db';
import { up, down } from '../14_add_monitoring_sync_schema';

let db;
beforeEach(() => {
  db = makeInMemoryDb();
  createCrudSchema(db);
  // createCrudSchema omits `config` (no crud test needs it); this migration adds a
  // config column, and in production config exists well before migration 14.
  db.raw.exec('CREATE TABLE config (id INTEGER PRIMARY KEY);');
});
afterEach(() => db.raw.close());

const indexNames = () =>
  db.raw
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_datapoints%'")
    .all()
    .map((r) => r.name);

const insert = (id, user, dataId) =>
  db.raw
    .prepare('INSERT INTO datapoints (id, user, dataId) VALUES (?, ?, ?)')
    .run(id, user, dataId);

test('adds the monitoring-sync schema: dataId, read indexes, config column, unique index', async () => {
  await up(db);

  const dpCols = db.raw
    .prepare('PRAGMA table_info(datapoints)')
    .all()
    .map((c) => c.name);
  expect(dpCols).toContain('dataId');

  const flag = db.raw
    .prepare('PRAGMA table_info(config)')
    .all()
    .find((c) => c.name === 'downloadMediaOnSync');
  expect(flag).toBeTruthy();
  expect(String(flag.dflt_value)).toMatch(/1/); // default on

  expect(indexNames()).toEqual(
    expect.arrayContaining([
      'idx_datapoints_form_uuid',
      'idx_datapoints_uuid',
      'idx_datapoints_user_dataId',
    ]),
  );
});

test('the Submission list query uses the (form, uuid) index (no full scan)', async () => {
  await up(db);
  const plan = db.raw
    .prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM datapoints WHERE form = ? AND user = ? AND uuid = ? ORDER BY id DESC',
    )
    .all(2, 7, 'plot-aaaa');
  const detail = plan.map((r) => r.detail).join(' | ');
  expect(detail).toMatch(/USING INDEX idx_datapoints_form_uuid/);
});

test('the unique index rejects a within-account duplicate but allows it across accounts', async () => {
  await up(db);
  insert(1, 7, 900);
  // Same account + same server round: a true duplicate is rejected.
  expect(() => insert(2, 7, 900)).toThrow(/UNIQUE/);
  // Another account's OWN copy of the same server round is allowed.
  expect(() => insert(3, 8, 900)).not.toThrow();
  // NULL dataId (legacy / not-yet-reconciled) stays distinct and insertable.
  expect(() => insert(4, 7, null)).not.toThrow();
});

test('is idempotent (re-running up does not throw)', async () => {
  await up(db);
  await expect(up(db)).resolves.not.toThrow();
});

test('down is irreversible (throws)', () => {
  expect(() => down()).toThrow(/irreversible/);
});
