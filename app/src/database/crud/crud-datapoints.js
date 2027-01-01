import sql from '../sql';

// Status → WHERE clause for family (registration + its monitoring forms) datapoint queries
// (APP-586). Pending requires locallyCreated = 1 (the user's own unsynced work); Synced counts
// EVERY submission that reached the server, including master data downloaded from the platform
// (v5 feedback: master counts as synced). Keys are fixed, never user input.
const FAMILY_STATUS_SQL = {
  draft: 'dp.submitted = 0',
  pending: 'dp.submitted = 1 AND dp.locallyCreated = 1 AND dp.syncedAt IS NULL',
  synced: 'dp.submitted = 1 AND dp.syncedAt IS NOT NULL',
};

/**
 * Parse the stored answers column. A row can carry NULL (a datapoint whose
 * JSON file was missing on the server when it synced) or a corrupt string;
 * both read as "no answers" rather than crashing the caller.
 */
export const parseAnswers = (raw) => {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  try {
    return JSON.parse(raw.replace(/''/g, "'"));
  } catch (e) {
    return null;
  }
};

const selectDataPointById = async (db, { id }) => {
  const current = await sql.getFirstRow(db, 'datapoints', { id });
  if (!current) {
    return false;
  }
  return {
    ...current,
    json: parseAnswers(current.json),
  };
};

// Settled rows (registration AND monitoring) that may carry media — the implicit
// photo-download queue (APP-631 Stage B) and the Offline-data tally. Narrowed to
// the media folders (`/images/`, `/attachments/`) instead of `%http%`, so a plain
// text answer that happens to contain a URL is not pulled in. The caller decides
// per answer what is actually remote.
const REMOTE_MEDIA_WHERE = `
      user = ?
      AND (json LIKE '%/images/%' OR json LIKE '%/attachments/%')
      AND (locallyCreated = 0 OR (submitted = 1 AND syncedAt IS NOT NULL))`;

const dataPointsQuery = () => ({
  selectDataPointById,
  selectDataPointsByFormAndSubmitted: async (db, { form, submitted, user, uuid }) => {
    const uuidVal = uuid ? { uuid } : {};
    const userVal = user ? { user } : {};
    // Omitting `submitted` returns drafts and submissions together, so the list can
    // filter them client-side instead of re-querying on every checkbox toggle.
    const submittedVal = typeof submitted === 'number' ? { submitted } : {};
    const columns = { form, ...submittedVal, ...userVal, ...uuidVal };
    const rows = await sql.getFilteredRows(db, 'datapoints', { ...columns }, 'id', 'DESC', true);
    return rows;
  },
  selectSubmissionToSync: async (db, limit = null) => {
    const rows = await sql.executeQuery(
      db,
      `SELECT
          datapoints.*,
          forms.formId,
          forms.json AS json_form
        FROM datapoints
        JOIN forms ON datapoints.form = forms.id
        WHERE datapoints.syncedAt IS NULL
          AND datapoints.submitted = 1
        ORDER BY datapoints.createdAt ASC
        ${limit ? `LIMIT ${parseInt(limit, 10)}` : ''}`,
    );
    return rows;
  },
  /**
   * Device-wide count of submissions waiting to upload — the Home sync badge (APP-585).
   * Spans every form, parent and monitoring alike, so it is not a sum of the parent-only
   * card counts.
   */
  countPendingSync: async (db, { user }) => {
    const rows = await sql.executeQuery(
      db,
      `SELECT COUNT(*) AS pending
         FROM datapoints
        WHERE submitted = 1 AND locallyCreated = 1 AND syncedAt IS NULL AND user = ?`,
      [user],
    );
    return rows?.[0]?.pending || 0;
  },
  saveDataPoint: async (
    db,
    {
      uuid,
      form,
      user,
      name,
      geo,
      submitted,
      duration,
      json,
      repeats,
      syncedAt,
      administrationId,
      draftId,
      id,
      locallyCreated,
      submissionKey,
      sendToWeb,
      dataId,
    },
  ) => {
    try {
      const repeatsVal = repeats ? { repeats } : {};
      const submittedAt = submitted ? { submittedAt: new Date().toISOString() } : {};
      const geoVal = geo ? { geo } : {};
      const uuidVal = uuid ? { uuid } : {};
      const syncedAtVal = syncedAt ? { syncedAt } : {};
      const admVal = administrationId ? { administrationId } : {};
      const draftVal = draftId ? { draftId } : {};
      const idVal = id ? { id } : {};
      const locallyCreatedVal =
        locallyCreated !== undefined ? { locallyCreated: locallyCreated === 1 ? 1 : 0 } : {};
      const submissionKeyVal = submissionKey ? { submissionKey } : {};
      // Truthy-only, so an edit can never silently unset the flag.
      const sendToWebVal = sendToWeb ? { sendToWeb: 1 } : {};
      const dataIdVal = dataId ? { dataId } : {};

      const dataToInsert = {
        form,
        user,
        name,
        submitted,
        duration: duration || 0,
        createdAt: new Date().toISOString(),
        json: json ? JSON.stringify(json).replace(/'/g, "''") : null,
        ...geoVal,
        ...submittedAt,
        ...repeatsVal,
        ...uuidVal,
        ...syncedAtVal,
        ...admVal,
        ...draftVal,
        ...idVal,
        ...locallyCreatedVal,
        ...submissionKeyVal,
        ...sendToWebVal,
        ...dataIdVal,
      };

      const res = await sql.insertRow(db, 'datapoints', dataToInsert);
      return res;
    } catch (error) {
      throw new Error(`Error saving datapoint: ${error.message}`);
    }
  },
  updateDataPoint: async (
    db,
    {
      id,
      name,
      geo,
      submitted,
      duration,
      submittedAt,
      syncedAt,
      json,
      repeats,
      locallyCreated,
      submissionKey,
      sendToWeb,
    },
  ) => {
    try {
      const repeatsVal = repeats ? { repeats } : {};
      const submittedVal = submitted !== undefined ? { submitted } : {};
      const syncedAtVal = syncedAt !== undefined ? { syncedAt } : {};
      const locallyCreatedVal =
        locallyCreated !== undefined ? { locallyCreated: locallyCreated === 1 ? 1 : 0 } : {};
      const submissionKeyVal = submissionKey ? { submissionKey } : {};
      // Truthy-only: set-once semantics, matching setSendToWeb.
      const sendToWebVal = sendToWeb ? { sendToWeb: 1 } : {};

      const res = await sql.updateRow(
        db,
        'datapoints',
        { id },
        {
          name,
          geo,
          duration,
          syncedAt,
          submittedAt: submitted && !submittedAt ? new Date().toISOString() : submittedAt,
          json: json ? JSON.stringify(json).replace(/'/g, "''") : null,
          ...submittedVal,
          ...repeatsVal,
          ...syncedAtVal,
          ...locallyCreatedVal,
          ...submissionKeyVal,
          ...sendToWebVal,
        },
      );
      return res;
    } catch (error) {
      throw new Error(`Error updating datapoint: ${error.message}`);
    }
  },
  /**
   * Confirms an upload by stamping syncedAt. Writes only that one column —
   * passing a raw row through updateDataPoint would re-stringify its
   * already-serialised json. locallyCreated is an immutable origin flag and is
   * deliberately NOT touched: a device-created row stays locallyCreated = 1
   * after syncing, so "device data that reached the server" remains queryable.
   *
   * `serverId` (the FormData.id POST /sync returns) is stamped into dataId when
   * given, so a device's own monitoring round can be reconciled with the copy
   * it later downloads instead of duplicating (APP-631 OQ-5). Written only when
   * present, so a row that already has a dataId is never cleared.
   */
  markSynced: async (db, id, serverId = null) => {
    const dataIdVal = serverId ? { dataId: serverId } : {};
    const res = await sql.updateRow(
      db,
      'datapoints',
      { id },
      {
        syncedAt: new Date().toISOString(),
        ...dataIdVal,
      },
    );
    return res;
  },
  saveAsPending: async (db, id) => {
    const res = await sql.updateRow(
      db,
      'datapoints',
      { id },
      {
        syncedAt: null,
      },
    );
    return res;
  },
  /**
   * Writes only the json column. Used to repair answers (e.g. retake a missing
   * photo) without touching syncedAt, so the row stays in the upload queue.
   */
  updateJson: async (db, id, json) => {
    const res = await sql.updateRow(
      db,
      'datapoints',
      { id },
      { json: JSON.stringify(json).replace(/'/g, "''") },
    );
    return res;
  },
  /**
   * Merge a few keys into a row's json, re-reading the current value first so a
   * concurrent write to the row's OTHER keys is preserved. Used by the media
   * drain to write back only the keys it rewrote (local file:// paths / missing
   * markers), rather than a stale whole-answers snapshot that could revert newer
   * answers pulled by a monitoring sync running at the same time.
   */
  mergeAnswers: async (db, id, updates) => {
    if (!updates || !Object.keys(updates).length) {
      return false;
    }
    const row = await sql.getFirstRow(db, 'datapoints', { id });
    // parseAnswers, not a bare JSON.parse: it handles NULL and a corrupt string
    // (returns null) instead of throwing mid-merge and losing the update (#10).
    const current = parseAnswers(row?.json) || {};
    const merged = { ...current, ...updates };
    return sql.updateRow(
      db,
      'datapoints',
      { id },
      { json: JSON.stringify(merged).replace(/'/g, "''") },
    );
  },
  /**
   * Answers for a handful of datapoints, by local row id.
   *
   * GEO-006 D-5 keeps coordinates out of `geometry_index`, so GEO-007 reads them back from here
   * for the 5-50 candidates that survive the bbox filter.
   *
   * **By id, not uuid.** A uuid identifies a plot, not a row: monitoring datapoints inherit
   * their registration's uuid and differ only by `form`, which is what `getMonitoringStats`
   * groups on. Selecting by uuid therefore returned the whole family, and a caller keying the
   * result by uuid kept whichever row came last. A monitoring submission does not prefill the
   * polygon, so the candidate's coordinates went missing and the overlap was never reported —
   * a false pass, in a check that exists to prevent exactly that.
   */
  selectJsonByIds: async (db, ids = []) => {
    if (!ids?.length) {
      return [];
    }
    const placeholders = ids.map(() => '?').join(', ');
    return sql.safeExecuteQuery(
      db,
      `SELECT id, uuid, json FROM datapoints WHERE id IN (${placeholders})`,
      ids,
      'datapoints.selectJsonByIds',
    );
  },
  getByUUID: async (db, { uuid, form }) => {
    const formVal = form ? { form } : {};
    const res = await sql.getFirstRow(db, 'datapoints', { uuid, ...formVal });
    return res;
  },
  updateByUUID: async (db, { uuid, form, json, syncedAt, repeats }) => {
    if (!json || typeof json !== 'object') {
      return false;
    }
    const repeatsVal = repeats ? { repeats } : {};
    const formVal = form ? { form } : {};
    const res = await sql.updateRow(
      db,
      'datapoints',
      { uuid, ...formVal },
      {
        json: JSON.stringify(json).replace(/'/g, "''"),
        syncedAt: syncedAt || new Date().toISOString(),
        ...repeatsVal,
      },
    );
    return res;
  },
  getByDataId: async (db, { dataId }) => {
    if (!dataId) {
      return null;
    }
    return sql.getFirstRow(db, 'datapoints', { dataId });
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
    const existing = await sql.getFirstRow(db, 'datapoints', { dataId });
    const jsonVal = json ? JSON.stringify(json).replace(/'/g, "''") : null;
    if (existing) {
      await sql.updateRow(
        db,
        'datapoints',
        { id: existing.id },
        {
          json: jsonVal,
          name,
          syncedAt: syncedAt || new Date().toISOString(),
          // Match the insert/adopt branches: if the server moved this round to
          // another administration or changed its geo, keep the device in step.
          ...(administrationId ? { administrationId } : {}),
          ...(geo ? { geo } : {}),
          ...(repeats ? { repeats } : {}),
        },
      );
      return existing.id;
    }
    // Upgrade reconciliation: before this feature a device's own synced
    // monitoring rounds were stored with dataId NULL (the column did not exist).
    // On the first full pull they would otherwise be re-inserted as downloaded
    // twins — duplicates, with the originals never swept (the sweep spares
    // locallyCreated = 1). Adopt one such orphan for this plot+form instead:
    // stamp it with the server dataId and turn it into a downloaded row. Rounds
    // of one plot share uuid+form and the server content overwrites it anyway,
    // so which orphan maps to which round does not matter — only that we never
    // create more rows than the server has.
    const orphan = await sql.safeGetFirstRow(
      db,
      `SELECT id FROM datapoints
        WHERE uuid = ? AND form = ? AND dataId IS NULL
          AND locallyCreated = 1 AND submitted = 1 AND syncedAt IS NOT NULL
        ORDER BY id ASC LIMIT 1`,
      [uuid, form],
      'upsertMonitoringByDataId.adoptOrphan',
    );
    if (orphan) {
      await sql.updateRow(
        db,
        'datapoints',
        { id: orphan.id },
        {
          dataId,
          name,
          json: jsonVal,
          locallyCreated: 0,
          syncedAt: syncedAt || new Date().toISOString(),
          ...(administrationId ? { administrationId } : {}),
          ...(geo ? { geo } : {}),
          ...(repeats ? { repeats } : {}),
        },
      );
      return orphan.id;
    }
    return sql.insertRow(db, 'datapoints', {
      dataId,
      uuid,
      user,
      form,
      name,
      submitted: 1,
      locallyCreated: 0,
      duration: 0,
      createdAt: new Date().toISOString(),
      submittedAt: new Date().toISOString(),
      syncedAt: syncedAt || new Date().toISOString(),
      json: jsonVal,
      ...(administrationId ? { administrationId } : {}),
      ...(geo ? { geo } : {}),
      ...(repeats ? { repeats } : {}),
    });
  },
  /**
   * Mark-and-sweep for a monitoring form (APP-631 D-15): after a full re-pull,
   * remove the DOWNLOADED rows (locallyCreated = 0) of this form whose dataId is
   * no longer in the server's set, so server-side deletions propagate. Scoped to
   * locallyCreated = 0 so a device's own unsynced work is never deleted. Returns
   * the swept rows' json strings so the caller can clean orphaned local media.
   */
  sweepMonitoringByForm: async (db, { form, keepDataIds = [] }) => {
    if (!form) {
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
    const rows = await sql.safeExecuteQuery(
      db,
      `SELECT id, dataId, json FROM datapoints
        WHERE form = ? AND locallyCreated = 0 AND dataId IS NOT NULL`,
      [form],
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
  totalSavedData: async (db, formDBId, uuid = null) => {
    try {
      if (uuid) {
        const res = await sql.safeGetFirstRow(
          db,
          'SELECT COUNT(*) AS total FROM datapoints WHERE submitted = ? AND form = ? AND uuid = ?',
          [0, formDBId, uuid],
          'totalSavedData with uuid',
        );
        return res?.total || 0;
      }
      const res = await sql.safeGetFirstRow(
        db,
        'SELECT COUNT(*) AS total FROM datapoints WHERE submitted = ? AND form = ?',
        [0, formDBId],
        'totalSavedData without uuid',
      );
      return res?.total || 0;
    } catch (error) {
      throw new Error(`Error in totalSavedData: ${error.message}`);
    }
  },
  /**
   * Local-only delete.
   *
   * The datapoint's geometry index rows go with it, in the same transaction.
   * GEO-006 D-6 makes `geometry_index` a subset of `datapoints`, and GEO-007 reads a
   * candidate with no answers as drift and refuses to validate at all — so an orphaned
   * index row does not merely linger, it disables overlap checking for that form until
   * the next resync. FR-7.2 has always required this; nothing implemented it.
   */
  deleteDataPoint: async (db, id) => {
    await sql.withTransaction(db, async (txDb) => {
      await sql.safeExecuteQuery(
        txDb,
        'DELETE FROM geometry_index WHERE datapointId = ?',
        [id],
        'datapoints.deleteDataPoint.geometryIndex',
      );
      await sql.deleteRow(txDb, 'datapoints', id);
    });
    return true;
  },
  /**
   * Hand a rejected submission back to the enumerator as a draft.
   *
   * The counterpart to saveAsPending: that one is for transient failures worth retrying,
   * this one for a refusal that retrying can never fix. The same bytes are refused every
   * time, so leaving the row submitted syncs it forever. A draft with no draftId drops
   * out of selectSubmissionToSync, which stops the loop, and appears in the drafts list
   * where the answers can be corrected and submitted again.
   *
   * Writes only `submitted`: updateDataPoint writes name, geo, duration and json
   * unconditionally, so reusing it here would null the submission it is meant to save.
   */
  saveAsDraft: async (db, id) => {
    const res = await sql.updateRow(db, 'datapoints', { id }, { submitted: 0 });
    return res;
  },
  /**
   * How many OTHER datapoints still reference this file URI. Guards the local file
   * cleanup on delete: a shared file must outlive the row being deleted, or the
   * surviving row shows a broken preview.
   */
  countJsonReferences: async (db, uri, excludeId) => {
    // Escape LIKE wildcards in the uri before embedding it: media filenames
    // routinely contain `_` (e.g. file_1749...jpg), and an unescaped `_` matches
    // any character, so a distinct file could be counted as a reference and its
    // local copy then wrongly kept. `\` is the ESCAPE char below.
    const escaped = uri.replace(/[\\%_]/g, '\\$&');
    const res = await sql.safeGetFirstRow(
      db,
      "SELECT COUNT(*) AS total FROM datapoints WHERE id != ? AND json LIKE ? ESCAPE '\\'",
      [excludeId, `%${escaped}%`],
      'countJsonReferences',
    );
    return res?.total || 0;
  },
  /**
   * Per-registration monitoring rollup for the datapoint list. One query per list
   * load, grouped by the registration uuid that monitoring datapoints inherit.
   * parentFormId is the registration form's BACKEND formId, so every monitoring form
   * version is covered. Registration rows never appear: their forms have parentId NULL.
   */
  getMonitoringStats: async (db, parentFormId, user) => {
    const rows = await sql.safeExecuteQuery(
      db,
      `SELECT dp.uuid,
          SUM(CASE WHEN dp.submitted = 0 THEN 1 ELSE 0 END) AS draftCount,
          SUM(CASE WHEN dp.submitted = 1 THEN 1 ELSE 0 END) AS submissionCount,
          -- Created in this app only: a downloaded row's submittedAt is the download time.
          MAX(CASE WHEN dp.submitted = 1 AND dp.locallyCreated = 1 THEN dp.submittedAt END)
            AS lastSubmissionAt
        FROM datapoints dp
        JOIN forms f ON dp.form = f.id
        WHERE f.parentId = ? AND dp.user = ? AND dp.uuid IS NOT NULL
        GROUP BY dp.uuid`,
      [parentFormId, user],
      'getMonitoringStats',
    );
    return rows;
  },
  /**
   * Every unfinished draft in one form family — the registration form plus all of its
   * monitoring forms, across versions. Backs the grouped drafts-only view. The form's
   * json is deliberately excluded: it is large and only needed for the one row the
   * user opens, which crudForms.selectFormById fetches on tap.
   */
  /**
   * Family (registration + all its monitoring forms, across versions) datapoints of one status,
   * as rows grouped by form — backs a Submission status chip on a registration list (APP-586).
   * The form json is excluded (large; only the opened row needs it, via selectFormById).
   */
  getFamilyByStatus: async (db, { formDbId, backendFormId, user, status }) => {
    const statusClause = FAMILY_STATUS_SQL[status] || FAMILY_STATUS_SQL.draft;
    const rows = await sql.safeExecuteQuery(
      db,
      `SELECT dp.*, f.formId AS groupFormId, f.name AS groupName, f.parentId AS groupParentId
        FROM datapoints dp
        JOIN forms f ON dp.form = f.id
        WHERE ${statusClause} AND dp.user = ?
          AND (f.id = ? OR f.parentId = ?)
        ORDER BY f.parentId IS NULL DESC, f.name ASC, dp.createdAt DESC`,
      [user, formDbId, backendFormId],
      'getFamilyByStatus',
    );
    return rows;
  },
  /**
   * Draft / pending / synced totals for one form family in a single pass, for the chip badges —
   * independent of whichever list query is currently loaded.
   */
  countFamilyByStatus: async (db, { formDbId, backendFormId, user }) => {
    const res = await sql.safeGetFirstRow(
      db,
      `SELECT
          SUM(CASE WHEN ${FAMILY_STATUS_SQL.draft} THEN 1 ELSE 0 END) AS draft,
          SUM(CASE WHEN ${FAMILY_STATUS_SQL.pending} THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN ${FAMILY_STATUS_SQL.synced} THEN 1 ELSE 0 END) AS synced
        FROM datapoints dp
        JOIN forms f ON dp.form = f.id
        WHERE dp.user = ? AND (f.id = ? OR f.parentId = ?)`,
      [user, formDbId, backendFormId],
      'countFamilyByStatus',
    );
    return { draft: res?.draft || 0, pending: res?.pending || 0, synced: res?.synced || 0 };
  },
  countSyncedByFormId: async (db, backendFormId) => {
    const res = await sql.safeGetFirstRow(
      db,
      `SELECT COUNT(*) AS total FROM datapoints dp
       INNER JOIN forms f ON dp.form = f.id
       WHERE f.formId = ? AND dp.syncedAt IS NOT NULL`,
      [backendFormId],
      'countSyncedByFormId',
    );
    return res?.total || 0;
  },
  /**
   * The single most-recent completed submission for one plot + monitoring form, for the
   * "Last reported value" hint (APP-606). Matches the family `uuid`, the signed-in `user`,
   * and the backend `formId` — stable across form versions, unlike the local `form` id, so a
   * prior round submitted under an older version still qualifies.
   *
   * "Original submission time" is `submittedAt` for device rows (`locallyCreated = 1`) and
   * `syncedAt` (the server's last_updated) for downloaded rows (APP-481 A18); a downloaded row
   * with no `syncedAt` cannot qualify. Only rows strictly before `cutoff` (now for a new form,
   * the draft's createdAt when reopening) are considered, which also excludes the current
   * submission. Ordered newest-first, ties broken by local row id. Returns the parsed answers
   * map, or null when there is no qualifying row (so the caller shows no hints).
   */
  selectPreviousSubmission: async (db, { uuid, user, backendFormId, cutoff }) => {
    if (!uuid || !user || !backendFormId || !cutoff) {
      return null;
    }
    const rows = await sql.safeExecuteQuery(
      db,
      `SELECT dp.id, dp.json
         FROM datapoints dp
         JOIN forms f ON dp.form = f.id
        WHERE dp.uuid = ?
          AND dp.user = ?
          AND f.formId = ?
          AND dp.submitted = 1
          AND (
            (dp.locallyCreated = 1 AND dp.submittedAt IS NOT NULL AND dp.submittedAt < ?)
            OR (dp.locallyCreated = 0 AND dp.syncedAt IS NOT NULL AND dp.syncedAt < ?)
          )
        ORDER BY CASE WHEN dp.locallyCreated = 1 THEN dp.submittedAt ELSE dp.syncedAt END DESC,
                 dp.id DESC
        LIMIT 1`,
      [uuid, user, backendFormId, cutoff, cutoff],
      'selectPreviousSubmission',
    );
    return parseAnswers(rows?.[0]?.json);
  },
});

const crudDataPoints = dataPointsQuery();

export default crudDataPoints;
