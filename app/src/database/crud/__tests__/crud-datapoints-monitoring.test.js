/**
 * Real-SQL tests for the full monitoring sync crud (APP-631, mobile Task 2). These run the
 * ACTUAL SQL against in-memory SQLite (better-sqlite3), so they catch dedup/sweep bugs.
 *
 * Invariants under test:
 *  - A downloaded monitoring row is keyed by the server id (dataId), so two rounds of the same
 *    plot (shared uuid + form) are DISTINCT rows — not collapsed.
 *  - Re-upserting the same dataId updates in place (no duplicate on re-sync).
 *  - Mark-and-sweep deletes downloaded rows the server no longer has, KEEPS rows still present,
 *    and never touches locallyCreated = 1 (the device's own work) or NULL-dataId rows.
 *  - markSynced stamps the server id into dataId (so a device's own synced round reconciles).
 *  - eachRemoteMediaRow / countRemoteMediaRows walk downloaded rows (registration + monitoring)
 *    with http media, in keyset batches.
 */
import { makeInMemoryDb, createCrudSchema } from '../../test-helpers/in-memory-db';
import crudDataPoints from '../crud-datapoints';

let db;
const USER = 7;
const REG_FORM = 1; // local forms.id of the registration form
const MON_FORM = 2; // local forms.id of the monitoring (child) form
const PLOT_UUID = 'plot-aaaa';

const seedForms = () => {
  db.raw.exec(`
    INSERT INTO forms (id, formId, parentId, latest, name) VALUES
      (${REG_FORM}, 1001, NULL, 1, 'Registration'),
      (${MON_FORM}, 1002, 1001, 1, 'Monitoring');
  `);
};

const upsertRound = (dataId, name, answers = { 101: 'x' }) =>
  crudDataPoints.upsertMonitoringByDataId(db, {
    dataId,
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    administrationId: 19,
    name,
    json: answers,
    syncedAt: '2026-11-30T08:00:00Z',
  });

const countMonitoringRows = async () =>
  (await db.getFirstAsync(`SELECT COUNT(*) AS c FROM datapoints WHERE form = ${MON_FORM}`)).c;

beforeEach(() => {
  db = makeInMemoryDb();
  createCrudSchema(db);
  seedForms();
});

afterEach(() => {
  db.raw.close();
});

test('two rounds of one plot are distinct rows, keyed by dataId', async () => {
  await upsertRound(5001, 'Round 1');
  await upsertRound(5002, 'Round 2');
  expect(await countMonitoringRows()).toBe(2);

  const r1 = await crudDataPoints.getByDataId(db, { dataId: 5001 });
  const r2 = await crudDataPoints.getByDataId(db, { dataId: 5002 });
  expect(r1.uuid).toBe(PLOT_UUID);
  expect(r2.uuid).toBe(PLOT_UUID);
  expect(r1.form).toBe(MON_FORM);
  expect(r1.id).not.toBe(r2.id);
  // Downloaded rows: submitted + not locally created.
  expect(r1.submitted).toBe(1);
  expect(r1.locallyCreated).toBe(0);
});

test('re-upserting the same dataId updates in place (no duplicate)', async () => {
  await upsertRound(5001, 'Round 1', { 101: 'old' });
  const firstId = (await crudDataPoints.getByDataId(db, { dataId: 5001 })).id;

  await upsertRound(5001, 'Round 1 edited', { 101: 'new' });
  expect(await countMonitoringRows()).toBe(1);

  const row = await crudDataPoints.getByDataId(db, { dataId: 5001 });
  expect(row.id).toBe(firstId);
  expect(row.name).toBe('Round 1 edited');
  expect(JSON.parse(row.json)[101]).toBe('new');
});

test('mark-and-sweep removes server-deleted rounds, keeps the rest', async () => {
  await upsertRound(5001, 'Round 1');
  await upsertRound(5002, 'Round 2');
  await upsertRound(5003, 'Round 3');

  // Server now only reports 5001 and 5003 — 5002 was deleted server-side.
  const swept = await crudDataPoints.sweepMonitoringByForm(db, {
    user: USER,
    form: MON_FORM,
    keepDataIds: [5001, 5003],
  });

  expect(swept.length).toBe(1);
  expect(await crudDataPoints.getByDataId(db, { dataId: 5002 })).toBeFalsy();
  expect(await crudDataPoints.getByDataId(db, { dataId: 5001 })).toBeTruthy();
  expect(await crudDataPoints.getByDataId(db, { dataId: 5003 })).toBeTruthy();
});

test('sweeps a previous generation at scale (keep set larger than any SQL param limit)', async () => {
  // Regression: the user regenerated server data, so the device holds a previous
  // generation of downloaded rounds (old dataIds) plus the current one. A large
  // `dataId NOT IN (<every seen id>)` used to overflow SQLite's host-parameter
  // limit and throw, skipping the sweep — the old generation then accumulated on
  // every re-sync (923 = 500 current + 423 orphans). The sweep must handle a
  // keep set far larger than that limit and remove exactly the orphans.
  const orphanIds = Array.from({ length: 423 }, (_, i) => 100000 + i);
  await orphanIds.reduce(async (p, id) => {
    await p;
    await upsertRound(id, `orphan-${id}`);
  }, Promise.resolve());
  const currentIds = Array.from({ length: 1001 }, (_, i) => 900000 + i);
  await currentIds.reduce(async (p, id) => {
    await p;
    await upsertRound(id, `current-${id}`);
  }, Promise.resolve());
  expect(await countMonitoringRows()).toBe(1424);

  const swept = await crudDataPoints.sweepMonitoringByForm(db, {
    user: USER,
    form: MON_FORM,
    keepDataIds: currentIds,
  });

  expect(swept.length).toBe(423);
  expect(await countMonitoringRows()).toBe(1001);
  expect(await crudDataPoints.getByDataId(db, { dataId: 100000 })).toBeFalsy();
  expect(await crudDataPoints.getByDataId(db, { dataId: 900000 })).toBeTruthy();
});

test('empty keep set sweeps every downloaded row of the form', async () => {
  await upsertRound(5001, 'Round 1');
  await upsertRound(5002, 'Round 2');
  await crudDataPoints.sweepMonitoringByForm(db, { user: USER, form: MON_FORM, keepDataIds: [] });
  expect(await countMonitoringRows()).toBe(0);
});

test('sweep never deletes locally-created rows or NULL-dataId rows', async () => {
  // A device-created monitoring round (locallyCreated = 1, no dataId yet).
  await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'My unsynced round',
    submitted: 1,
    locallyCreated: 1,
    json: { 101: 'mine' },
  });
  // A downloaded round that the server still has.
  await upsertRound(5001, 'Downloaded');

  // Sweep with a keep set that does NOT include anything.
  await crudDataPoints.sweepMonitoringByForm(db, { user: USER, form: MON_FORM, keepDataIds: [] });

  // The local row survives (locallyCreated = 1); the downloaded one is swept.
  const rows = await db.getAllAsync(`SELECT * FROM datapoints WHERE form = ${MON_FORM}`);
  expect(rows.length).toBe(1);
  expect(rows[0].locallyCreated).toBe(1);
  expect(rows[0].name).toBe('My unsynced round');
});

test('markSynced stamps the server id into dataId when provided', async () => {
  const localId = await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Mine',
    submitted: 1,
    locallyCreated: 1,
    json: { 101: 'v' },
  });
  await crudDataPoints.markSynced(db, localId, 9999);
  const row = await crudDataPoints.selectDataPointById(db, { id: localId });
  expect(row.dataId).toBe(9999);
  expect(row.syncedAt).toBeTruthy();
});

test('markSynced reconciles a downloaded twin raced in by a concurrent pull', async () => {
  // The unique (user, dataId) index (migration 14) is what turns the race into a
  // hard failure, so the regression needs it present.
  db.raw.exec('CREATE UNIQUE INDEX idx_dp_user_dataId ON datapoints (user, dataId);');

  // The device's own just-uploaded round, dataId not yet stamped.
  const ownId = await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Mine',
    submitted: 1,
    locallyCreated: 1,
    json: { 101: 'v' },
  });
  // A concurrent monitoring pull downloaded the same server round (dataId 8888)
  // between the POST response and markSynced.
  await upsertRound(8888, 'Downloaded twin');
  const twinId = (await crudDataPoints.getByDataId(db, { user: USER, dataId: 8888 })).id;

  // Without twin-removal this throws on the unique index and the accepted upload is
  // retried. It must reconcile: stamp the own row, drop the twin.
  await crudDataPoints.markSynced(db, ownId, 8888);

  const own = await crudDataPoints.selectDataPointById(db, { id: ownId });
  expect(own.dataId).toBe(8888);
  expect(own.locallyCreated).toBe(1); // still the device's own row
  expect(await crudDataPoints.selectDataPointById(db, { id: twinId })).toBe(false);
  const dupes = await db.getAllAsync(
    'SELECT id FROM datapoints WHERE user = ? AND dataId = ?',
    USER,
    8888,
  );
  expect(dupes.length).toBe(1);
});

test('a pre-existing own synced round (dataId NULL) is adopted on first pull, not duplicated', async () => {
  // A round submitted + synced by a PRIOR app version: own row, synced, no
  // dataId (the column did not exist then).
  const ownId = await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Legacy round',
    submitted: 1,
    locallyCreated: 1,
    json: { 101: 'v' },
  });
  await crudDataPoints.markSynced(db, ownId); // syncedAt set, dataId stays NULL

  // The first full pull returns that same round from the server (with its id).
  await upsertRound(6001, 'Legacy round');

  // Adopted in place: still ONE row, now stamped with the server id (instead of a
  // second, duplicate downloaded twin).
  expect(await countMonitoringRows()).toBe(1);
  const row = await crudDataPoints.selectDataPointById(db, { id: ownId });
  expect(row.dataId).toBe(6001);
  // locallyCreated STAYS 1 — it is still the device's own round. Flipping it to 0
  // would expose it to the sweep: if the server later omits this dataId, the only
  // copy would be deleted (D-15a: own submissions are never swept).
  expect(row.locallyCreated).toBe(1);
  await crudDataPoints.sweepMonitoringByForm(db, { user: USER, form: MON_FORM, keepDataIds: [] });
  expect(await crudDataPoints.selectDataPointById(db, { id: ownId })).toBeTruthy();
});

test('adoption consumes one orphan per round; extra server rounds insert new rows', async () => {
  // One legacy orphan, two server rounds for the same plot.
  const ownId = await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Legacy',
    submitted: 1,
    locallyCreated: 1,
    json: { 101: 'v' },
  });
  await crudDataPoints.markSynced(db, ownId);

  await upsertRound(6001, 'Round A');
  await upsertRound(6002, 'Round B');

  // One adopted, one inserted — exactly two rows, no duplicate of the orphan.
  expect(await countMonitoringRows()).toBe(2);
  const adopted = await crudDataPoints.selectDataPointById(db, { id: ownId });
  expect([6001, 6002]).toContain(adopted.dataId);
  expect(adopted.locallyCreated).toBe(1); // still the device's own round
});

// Drain the keyset iterator into a flat array for assertions.
const collectRemoteMediaRows = async (user) => {
  const rows = [];
  await crudDataPoints.eachRemoteMediaRow(db, user, (row) => {
    rows.push(row);
  });
  return rows;
};

test('eachRemoteMediaRow returns downloaded rows (registration + monitoring) with http media', async () => {
  // Downloaded monitoring row WITH a remote photo.
  await upsertRound(5001, 'With photo', {
    101: 'text',
    310: 'https://example.com/images/well.jpg',
  });
  // Downloaded row with only a local file (already fetched) — excluded.
  await upsertRound(5002, 'Local only', { 310: 'file:///local/well.jpg' });
  // Downloaded REGISTRATION row with http media — now INCLUDED: registration
  // photos need offline caching too, not just monitoring ones.
  await crudDataPoints.saveDataPoint(db, {
    uuid: 'reg-uuid',
    user: USER,
    form: REG_FORM,
    name: 'Reg',
    submitted: 1,
    locallyCreated: 0,
    json: { 9: 'https://example.com/images/reg.jpg' },
  });

  const rows = await collectRemoteMediaRows(USER);
  expect(rows.length).toBe(2);
  expect(await crudDataPoints.countRemoteMediaRows(db, USER)).toBe(2);
  const values = rows.flatMap((r) => Object.values(JSON.parse(r.json)));
  expect(values).toContain('https://example.com/images/well.jpg');
  expect(values).toContain('https://example.com/images/reg.jpg');
});

test('eachRemoteMediaRow walks every row across multiple keyset batches', async () => {
  // Seed more rows than one batch so the recursive fetchBatch has to page.
  await Array.from({ length: 5 }).reduce(async (prev, _unused, i) => {
    await prev;
    await upsertRound(7000 + i, `Batch ${i}`, {
      310: `https://example.com/images/b${i}.jpg`,
    });
  }, Promise.resolve());

  const seen = [];
  await crudDataPoints.eachRemoteMediaRow(
    db,
    USER,
    (row) => {
      seen.push(row.id);
    },
    2, // tiny batch → forces ≥3 pages
  );
  expect(seen.length).toBe(5);
  // Strictly ascending ids (keyset id > lastId), no row repeated or skipped.
  expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  expect(new Set(seen).size).toBe(5);
});

test('eachRemoteMediaRow includes the user own synced submissions, not drafts or pending', async () => {
  // Own submission, synced, now holding server http media (local originals are
  // deleted after upload and a later sync rewrites the answers to server URLs).
  // Without this it can never be viewed offline again.
  const syncedId = await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Mine synced',
    submitted: 1,
    locallyCreated: 1,
    json: { 310: 'https://example.com/images/mine.jpg' },
  });
  await crudDataPoints.markSynced(db, syncedId, 7777);

  // A draft (submitted = 0) — excluded.
  await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Draft',
    submitted: 0,
    locallyCreated: 1,
    json: { 310: 'https://example.com/images/draft.jpg' },
  });

  // A pending upload (own, submitted, NOT yet synced) — excluded; files still local.
  await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Pending',
    submitted: 1,
    locallyCreated: 1,
    json: { 310: 'https://example.com/images/pending.jpg' },
  });

  const rows = await collectRemoteMediaRows(USER);
  const values = rows.flatMap((r) => Object.values(JSON.parse(r.json)));
  expect(values).toContain('https://example.com/images/mine.jpg');
  expect(values).not.toContain('https://example.com/images/draft.jpg');
  expect(values).not.toContain('https://example.com/images/pending.jpg');
});

test('mergeAnswers rewrites only the given keys, preserving a concurrent update to others', async () => {
  const id = await crudDataPoints.saveDataPoint(db, {
    uuid: PLOT_UUID,
    user: USER,
    form: MON_FORM,
    name: 'Row',
    submitted: 1,
    locallyCreated: 0,
    json: { 101: 'original', 310: 'https://example.com/images/a.jpg' },
  });
  // A concurrent writer corrects a NON-media answer after the media drain read
  // its snapshot but before it writes back.
  await crudDataPoints.updateJson(db, id, {
    101: 'corrected',
    310: 'https://example.com/images/a.jpg',
  });
  // The drain merges only the media key it rewrote.
  await crudDataPoints.mergeAnswers(db, id, { 310: 'file:///local/a.jpg' });

  const row = await crudDataPoints.selectDataPointById(db, { id });
  // selectDataPointById returns json already parsed.
  expect(row.json['310']).toBe('file:///local/a.jpg'); // media rewritten
  expect(row.json['101']).toBe('corrected'); // concurrent update NOT clobbered
});

describe('account isolation (AddUser keeps every account in one database)', () => {
  const OTHER = 8; // a second, inactive account on the same device
  const OTHER_MON_FORM = 3; // that account's own local row for the same backend form

  const seedOtherForm = () => {
    db.raw.exec(
      `INSERT INTO forms (id, formId, parentId, latest, name, userId)
         VALUES (${OTHER_MON_FORM}, 1002, 1001, 1, 'Monitoring', ${OTHER});`,
    );
  };

  const upsertRoundFor = (user, form, dataId, name, answers = { 101: 'x' }) =>
    crudDataPoints.upsertMonitoringByDataId(db, {
      dataId,
      uuid: PLOT_UUID,
      user,
      form,
      administrationId: 19,
      name,
      json: answers,
      syncedAt: '2026-11-30T08:00:00Z',
    });

  test('two accounts each hold their OWN row for the same server round (same dataId)', async () => {
    seedOtherForm();
    // Both accounts download the same server round (dataId 6000) for the same plot.
    await upsertRound(6000, 'Active copy'); // USER / MON_FORM
    await upsertRoundFor(OTHER, OTHER_MON_FORM, 6000, 'Other copy');

    // Distinct rows, one per account — the lookup scoped by (user, dataId) means
    // the second upsert inserts rather than overwriting the first account's row.
    const mine = await crudDataPoints.getByDataId(db, { user: USER, dataId: 6000 });
    const theirs = await crudDataPoints.getByDataId(db, { user: OTHER, dataId: 6000 });
    expect(mine.id).not.toBe(theirs.id);
    expect(mine.name).toBe('Active copy');
    expect(theirs.name).toBe('Other copy');
  });

  test('re-upsert is scoped to the account (never overwrites the other account row)', async () => {
    seedOtherForm();
    await upsertRound(6000, 'Active copy', { 101: 'mine' });
    await upsertRoundFor(OTHER, OTHER_MON_FORM, 6000, 'Other copy', { 101: 'theirs' });

    await upsertRound(6000, 'Active edited', { 101: 'mine2' }); // active account re-syncs

    const mine = await crudDataPoints.getByDataId(db, { user: USER, dataId: 6000 });
    const theirs = await crudDataPoints.getByDataId(db, { user: OTHER, dataId: 6000 });
    expect(JSON.parse(mine.json)[101]).toBe('mine2');
    expect(JSON.parse(theirs.json)[101]).toBe('theirs'); // untouched
  });

  test('sweep never deletes another account downloaded rows', async () => {
    seedOtherForm();
    await upsertRoundFor(OTHER, OTHER_MON_FORM, 7000, 'Other round');
    await upsertRound(5001, 'Active round');

    // The active account sweeps its own form with an empty keep set.
    await crudDataPoints.sweepMonitoringByForm(db, { user: USER, form: MON_FORM, keepDataIds: [] });

    expect(await crudDataPoints.getByDataId(db, { user: OTHER, dataId: 7000 })).toBeTruthy();
    expect(await crudDataPoints.getByDataId(db, { user: USER, dataId: 5001 })).toBeFalsy();
  });

  test('adoption never consumes another account legacy orphan', async () => {
    seedOtherForm();
    // The OTHER account has a legacy own synced round (dataId NULL) for this plot.
    const otherId = await crudDataPoints.saveDataPoint(db, {
      uuid: PLOT_UUID,
      user: OTHER,
      form: OTHER_MON_FORM,
      name: 'Other legacy',
      submitted: 1,
      locallyCreated: 1,
      json: { 101: 'theirs' },
    });
    await crudDataPoints.markSynced(db, otherId); // syncedAt set, dataId stays NULL

    // The ACTIVE account's first pull returns a round for the same plot.
    await upsertRound(6001, 'Active round');

    // The other account's legacy row is untouched (not adopted); the active
    // account inserted its own downloaded row.
    const other = await crudDataPoints.selectDataPointById(db, { id: otherId });
    expect(other.dataId).toBeFalsy();
    expect(other.locallyCreated).toBe(1);
    expect(await crudDataPoints.getByDataId(db, { user: USER, dataId: 6001 })).toBeTruthy();
  });
});
