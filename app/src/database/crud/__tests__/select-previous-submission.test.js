/**
 * Real-SQL tests for selectPreviousSubmission (APP-606) — the "Last reported value" lookup.
 * Runs the ACTUAL SQL against in-memory SQLite so the JOIN, the cross-version match, the
 * computed original-submission-time ordering and the cutoff are all exercised, not mocked.
 */
import Database from 'better-sqlite3';
import crudDataPoints from '../crud-datapoints';

const makeDb = () => {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE forms (
      id INTEGER PRIMARY KEY, formId INTEGER, parentId INTEGER, name TEXT
    );
    CREATE TABLE datapoints (
      id INTEGER PRIMARY KEY, form INTEGER, user INTEGER, submitted INTEGER,
      submittedAt TEXT, syncedAt TEXT, locallyCreated INTEGER, uuid TEXT, json TEXT
    );
  `);
  return {
    raw,
    execAsync: async (s) => raw.exec(s),
    runAsync: async (s, ...p) => raw.prepare(s).run(...p),
    getAllAsync: async (s, ...p) => raw.prepare(s).all(...p),
    getFirstAsync: async (s, ...p) => raw.prepare(s).get(...p) ?? null,
  };
};

const UUID = 'plot-1';
const CUTOFF = '2026-06-01T00:00:00Z';

let db;

const addForm = (id, formId, parentId = 10) =>
  db.raw
    .prepare('INSERT INTO forms (id, formId, parentId, name) VALUES (?,?,?,?)')
    .run(id, formId, parentId, 'Monitoring');

const addDp = ({
  id,
  form,
  user = 1,
  submitted = 1,
  submittedAt = null,
  syncedAt = null,
  locallyCreated = 1,
  uuid = UUID,
  answers = { 123: id },
}) =>
  db.raw
    .prepare(
      `INSERT INTO datapoints (id, form, user, submitted, submittedAt, syncedAt, locallyCreated, uuid, json)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      form,
      user,
      submitted,
      submittedAt,
      syncedAt,
      locallyCreated,
      uuid,
      JSON.stringify(answers),
    );

const run = (over = {}) =>
  crudDataPoints.selectPreviousSubmission(db, {
    uuid: UUID,
    user: 1,
    backendFormId: 200,
    cutoff: CUTOFF,
    ...over,
  });

beforeEach(() => {
  db = makeDb();
  addForm(2, 200); // local form 2 == backend formId 200 (the monitoring form)
});

it('returns null when there is no prior submission', async () => {
  expect(await run()).toBeNull();
});

it('parses and returns the answers of the single most-recent completed row', async () => {
  addDp({ id: 1, form: 2, submittedAt: '2026-01-01T00:00:00Z', answers: { 123: 'old' } });
  addDp({ id: 2, form: 2, submittedAt: '2026-03-01T00:00:00Z', answers: { 123: 'new' } });
  expect(await run()).toEqual({ 123: 'new' });
});

it('matches the same monitoring form across versions (by backend formId)', async () => {
  // A second local form row, different local id, SAME backend formId 200 — an older version.
  addForm(5, 200);
  addDp({ id: 1, form: 5, submittedAt: '2026-02-01T00:00:00Z', answers: { 123: 'old-version' } });
  expect(await run()).toEqual({ 123: 'old-version' });
});

it('skips drafts and rows at/after the cutoff (the current submission)', async () => {
  addDp({ id: 1, form: 2, submitted: 0, submittedAt: '2026-05-01T00:00:00Z' }); // draft
  addDp({ id: 2, form: 2, submittedAt: '2026-07-01T00:00:00Z' }); // after cutoff
  expect(await run()).toBeNull();
});

it('includes a completed row still waiting to sync (pending)', async () => {
  addDp({ id: 1, form: 2, submittedAt: '2026-02-01T00:00:00Z', syncedAt: null, locallyCreated: 1 });
  expect(await run()).toEqual({ 123: 1 });
});

it('preserves repeat-index answer keys so repeatable fields match by index (D-6)', async () => {
  addDp({
    id: 1,
    form: 2,
    submittedAt: '2026-02-01T00:00:00Z',
    answers: { 123: 'a', '123-1': 'b', '123-2': 'c' },
  });
  expect(await run()).toEqual({ 123: 'a', '123-1': 'b', '123-2': 'c' });
});

it('orders a downloaded row by syncedAt and excludes one with no syncedAt', async () => {
  // Downloaded rows carry download time in submittedAt; only syncedAt is the true submit time.
  addDp({
    id: 1,
    form: 2,
    locallyCreated: 0,
    submittedAt: '2026-05-20T00:00:00Z',
    syncedAt: '2026-01-01T00:00:00Z',
    answers: { 123: 'downloaded' },
  });
  // Device row submitted later than the downloaded row's syncedAt → it should win.
  addDp({
    id: 2,
    form: 2,
    locallyCreated: 1,
    submittedAt: '2026-03-01T00:00:00Z',
    answers: { 123: 'device' },
  });
  // A downloaded row with no syncedAt cannot qualify at all.
  addDp({ id: 3, form: 2, locallyCreated: 0, submittedAt: '2026-04-01T00:00:00Z', syncedAt: null });
  expect(await run()).toEqual({ 123: 'device' });
});

it('breaks ties on local row id (newest id wins)', async () => {
  addDp({ id: 1, form: 2, submittedAt: '2026-02-01T00:00:00Z', answers: { 123: 'first' } });
  addDp({ id: 2, form: 2, submittedAt: '2026-02-01T00:00:00Z', answers: { 123: 'second' } });
  expect(await run()).toEqual({ 123: 'second' });
});

it('scopes to the signed-in user and the plot uuid', async () => {
  addDp({ id: 1, form: 2, user: 2, submittedAt: '2026-02-01T00:00:00Z' }); // other user
  addDp({ id: 2, form: 2, uuid: 'other-plot', submittedAt: '2026-02-01T00:00:00Z' }); // other plot
  expect(await run()).toBeNull();
});
