import sql from '../sql';

// Settled rows (registration AND monitoring) that may carry media — the implicit
// photo-download queue (APP-631 Stage B) and the Offline-data tally. Narrowed to
// the media folders (`/images/`, `/attachments/`) instead of `%http%`, so a plain
// text answer that happens to contain a URL is not pulled in. The caller decides
// per answer what is actually remote.
const REMOTE_MEDIA_WHERE = `
      user = ?
      AND (json LIKE '%/images/%' OR json LIKE '%/attachments/%')
      AND (locallyCreated = 0 OR (submitted = 1 AND syncedAt IS NOT NULL))`;

// Fields a downloaded monitoring round follows from the server when present, in
// all three upsert branches (update / adopt-orphan / insert). Extracted so
// upsertMonitoringByDataId carries one spread instead of three (keeps it within
// the size/complexity budget).
const monitoringMutableFields = ({ administrationId, geo, repeats }) => ({
  ...(administrationId ? { administrationId } : {}),
  ...(geo ? { geo } : {}),
  ...(repeats ? { repeats } : {}),
});

// Upgrade reconciliation (APP-631): a device's own synced rounds predate the
// dataId column and are stored with dataId NULL. On the first full pull, adopt
// one such orphan for this plot+form instead of inserting a downloaded twin, so
// the device never holds more rows than the server. Rounds of a plot share
// uuid+form and the server content overwrites them, so which orphan maps to
// which round is immaterial — only that no duplicate is created.
// Scoped to `user`: AddUser keeps every account's rows in one database, and a
// plot's legacy own round (uuid + form, dataId NULL) may exist under an inactive
// account too. Without the user predicate the active account could adopt — and
// overwrite — that other account's row (APP-631 account isolation).
const findAdoptableMonitoringOrphan = (db, user, uuid, form) =>
  sql.safeGetFirstRow(
    db,
    `SELECT id FROM datapoints
        WHERE user = ? AND uuid = ? AND form = ? AND dataId IS NULL
          AND locallyCreated = 1 AND submitted = 1 AND syncedAt IS NOT NULL
        ORDER BY id ASC LIMIT 1`,
    [user, uuid, form],
    'upsertMonitoringByDataId.adoptOrphan',
  );

// The three upsert writes (APP-631), extracted so upsertMonitoringByDataId stays
// within the size budget (prettier expands each field object to one line each).
// `base` = { jsonVal, name, syncedAtVal, mutable } shared by all three.
const writeExistingMonitoring = (db, id, { jsonVal, name, syncedAtVal, mutable }) =>
  sql.updateRow(
    db,
    'datapoints',
    { id },
    { json: jsonVal, name, syncedAt: syncedAtVal, ...mutable },
  );

// locallyCreated stays 1: this is the device's OWN legacy round, only now stamped
// with its server dataId. Flipping it to 0 would make sweepMonitoringByForm eligible
// to delete the device's only copy if the server later omits that id, breaking D-15a
// ("own submissions are never swept"). Dedup still holds — the next pull finds the row
// by (user, dataId) and updates it in place via writeExistingMonitoring (APP-631 / #649).
const adoptMonitoringRow = (db, id, { dataId, jsonVal, name, syncedAtVal, mutable }) =>
  sql.updateRow(
    db,
    'datapoints',
    { id },
    { dataId, name, json: jsonVal, syncedAt: syncedAtVal, ...mutable },
  );

const insertMonitoringRow = (
  db,
  { dataId, uuid, user, form, name, jsonVal, syncedAtVal, mutable },
) => {
  const now = new Date().toISOString();
  return sql.insertRow(db, 'datapoints', {
    dataId,
    uuid,
    user,
    form,
    name,
    submitted: 1,
    locallyCreated: 0,
    duration: 0,
    createdAt: now,
    submittedAt: now,
    syncedAt: syncedAtVal,
    json: jsonVal,
    ...mutable,
  });
};

// Monitoring / remote-media CRUD (APP-631, APP-649), spread into crudDataPoints.
// Split out of crud-datapoints.js to keep that file within the size budget.
const monitoringMethods = {
  getByDataId: async (db, { user, dataId }) => {
    if (!dataId) {
      return null;
    }
    // dataId (the server FormData.id) is not unique across accounts on a device
    // that has held more than one: each account downloads its own copy. Scope by
    // user when the caller knows it, so a lookup never returns another account's row.
    return sql.getFirstRow(db, 'datapoints', user != null ? { user, dataId } : { dataId });
  },
  /**
   * Upsert a downloaded monitoring datapoint keyed by the server FormData.id
   * (dataId). Monitoring rounds of one plot share uuid AND form, so dataId is
   * the only per-round key (APP-631 OQ-5). Downloaded rows are submitted = 1,
   * locallyCreated = 0, syncedAt = the server's last_updated. Returns the local
   * row id.
   */
  upsertMonitoringByDataId: async (
    db,
    { dataId, uuid, user, form, administrationId, name, geo, json, syncedAt, repeats },
  ) => {
    const jsonVal = json ? JSON.stringify(json).replace(/'/g, "''") : null;
    const syncedAtVal = syncedAt || new Date().toISOString();
    // administration / geo / repeats follow the server in every branch.
    const mutable = monitoringMutableFields({ administrationId, geo, repeats });
    const base = { jsonVal, name, syncedAtVal, mutable };

    // Scope the lookup by (user, dataId): on a multi-account device two accounts
    // can each hold the same server round (same dataId) as their own row, so
    // matching dataId alone would let this account overwrite the other's row.
    const existing = await sql.getFirstRow(db, 'datapoints', { user, dataId });
    if (existing) {
      await writeExistingMonitoring(db, existing.id, base);
      return existing.id;
    }

    const orphan = await findAdoptableMonitoringOrphan(db, user, uuid, form);
    if (orphan) {
      await adoptMonitoringRow(db, orphan.id, { dataId, ...base });
      return orphan.id;
    }

    return insertMonitoringRow(db, { dataId, uuid, user, form, ...base });
  },
  /**
   * Stamp the server FormData.id onto the device's OWN just-uploaded row, in one
   * transaction. A concurrent monitoring pull may have already inserted the
   * downloaded twin for the same (user, dataId) between the POST response and here;
   * the unique (user, dataId) index would then make the stamp throw, so the
   * already-accepted upload is caught as failed and retried. Drop that twin first so
   * the own row takes the dataId and reconciles instead — the next pull refreshes its
   * answers via (user, dataId). locallyCreated is left untouched (APP-631 / #649).
   */
  stampServerId: async (db, id, dataId) =>
    sql.withTransaction(db, async (txDb) => {
      const own = await sql.getFirstRow(txDb, 'datapoints', { id });
      if (own?.user != null) {
        const twin = await sql.getFirstRow(txDb, 'datapoints', { user: own.user, dataId });
        if (twin && twin.id !== id) {
          await sql.deleteRow(txDb, 'datapoints', twin.id);
        }
      }
      const syncedAt = new Date().toISOString();
      return sql.updateRow(txDb, 'datapoints', { id }, { syncedAt, dataId });
    }),
  /**
   * Mark-and-sweep for a monitoring form (APP-631 D-15): after a full re-pull,
   * remove the DOWNLOADED rows (locallyCreated = 0) of this form whose dataId is
   * no longer in the server's set, so server-side deletions propagate. Scoped to
   * locallyCreated = 0 so a device's own unsynced work is never deleted. Returns
   * the swept rows' json strings so the caller can clean orphaned local media.
   */
  sweepMonitoringByForm: async (db, { user, form, keepDataIds = [] }) => {
    if (!form || user == null) {
      return [];
    }
    // Do NOT build `dataId NOT IN (<every seen id>)`: one bound parameter per
    // kept id overflows SQLite's host-parameter limit on a large form (e.g.
    // ~1000 monitoring rounds), the SELECT throws, the sweep is skipped, and
    // the previous generation's rows survive — accumulating on every re-sync.
    // Fetch the form's downloaded rows with a single parameter and filter
    // against a Set in JS instead. Number() both sides so an INTEGER column
    // value never misses a numeric-string keep id.
    const keep = new Set(keepDataIds.map((id) => Number(id)));
    // Scoped by user as well as form: AddUser keeps inactive accounts' downloaded
    // rows in the same database, so a DELETE on `form` alone could wipe another
    // account's history. The active user's keep set only ever sweeps its own rows.
    const rows = await sql.safeExecuteQuery(
      db,
      `SELECT id, dataId, json FROM datapoints
        WHERE user = ? AND form = ? AND locallyCreated = 0 AND dataId IS NOT NULL`,
      [user, form],
      'sweepMonitoringByForm.select',
    );
    const doomed = (rows || []).filter((row) => !keep.has(Number(row.dataId)));
    if (doomed?.length) {
      // No geometry_index cleanup: monitoring downloads never write that index
      // (registration-only, design D-17), so there is nothing to sweep there.
      await sql.withTransaction(db, async (txDb) => {
        await doomed.reduce(async (prev, row) => {
          await prev;
          await sql.deleteRow(txDb, 'datapoints', row.id);
        }, Promise.resolve());
      });
    }
    return (doomed || []).map((r) => r.json);
  },
  // The candidate media rows (registration AND monitoring): see REMOTE_MEDIA_WHERE
  // above. Includes BOTH server-downloaded rows (locallyCreated = 0) AND the
  // user's OWN synced submissions (locallyCreated = 1, syncedAt set): after an
  // upload the local photo files are deleted and a later full sync rewrites the
  // answers to server http URLs, so without this a collector cannot view their
  // own submitted photos offline. Drafts (submitted = 0) and pending uploads
  // (syncedAt NULL) are excluded — their files are still local.
  countRemoteMediaRows: async (db, user) => {
    const res = await sql.safeGetFirstRow(
      db,
      `SELECT COUNT(*) AS total FROM datapoints WHERE ${REMOTE_MEDIA_WHERE}`,
      [user],
      'countRemoteMediaRows',
    );
    return res?.total || 0;
  },
  /**
   * Walk the candidate media rows in keyset batches (id > lastId), invoking
   * `cb(row)` for each. Batched so memory stays flat on a device with thousands
   * of downloaded rows — the whole json set was being loaded into one array
   * before. Keyset (not OFFSET) is stable if a row is deleted between batches.
   */
  eachRemoteMediaRow: async (db, user, cb, batchSize = 200) => {
    const fetchBatch = async (lastId) => {
      const rows = await sql.safeExecuteQuery(
        db,
        `SELECT id, json FROM datapoints
          WHERE ${REMOTE_MEDIA_WHERE} AND id > ?
          ORDER BY id LIMIT ?`,
        [user, lastId, batchSize],
        'eachRemoteMediaRow',
      );
      if (!rows?.length) {
        return;
      }
      await rows.reduce(async (prev, row) => {
        await prev;
        await cb(row);
      }, Promise.resolve());
      if (rows.length === batchSize) {
        await fetchBatch(rows[rows.length - 1].id);
      }
    };
    await fetchBatch(0);
  },
};

export default monitoringMethods;
