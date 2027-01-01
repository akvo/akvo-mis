import sql from '../sql';

/**
 * APP-631 full monitoring sync — the whole mobile schema it needs, as ONE
 * migration. Consolidated from the separate steps 14–17 because the feature had
 * not shipped (main stops at migration 13), so no device ever ran them
 * individually and there is no intermediate upgrade path to preserve. A field
 * device goes 13 → 14 directly.
 *
 * It adds, in order:
 *  1. datapoints.dataId (server FormData.id) — the per-round key for dedup +
 *     mark-and-sweep. `uuid + form` cannot distinguish rounds of one plot (they
 *     share both), and the local PK is deliberately NOT the server id (id-space
 *     collision, see sync-datapoints downloadDatapointsJson). Nullable, no
 *     back-fill: legacy and locally-created-not-yet-synced rows stay NULL and the
 *     sweep only touches downloaded (locallyCreated = 0) rows.
 *  2. datapoints indexes (form, uuid) and (uuid) — the Submission list, getByUUID,
 *     sweepMonitoringByForm, getMonitoringStats etc. otherwise scan the whole
 *     table (the "Fetching data" spinner on a ~1000-round monitoring list).
 *  3. config.downloadMediaOnSync — the auto photo-download toggle (default on).
 *  4. UNIQUE (user, dataId) on datapoints — makes the upsert lookup a b-tree probe
 *     and blocks a within-account duplicate round. Scoped by user, NOT dataId
 *     alone: AddUser keeps every account's rows in one database and dataId is the
 *     SERVER id, so two accounts may each hold their own copy of the same round; a
 *     global unique index would reject the second copy. No dedup pass is needed —
 *     dataId is created (all NULL) in step 1 of this same migration, so there are
 *     no non-NULL values to collide when the index is built, and SQLite treats
 *     NULLs as distinct in a UNIQUE index.
 *
 * Every statement is IF NOT EXISTS / addNewColumn-guarded, so it is re-runnable.
 */
const up = async (db) => {
  await sql.addNewColumn(db, 'datapoints', 'dataId', 'INTEGER');
  await db.execAsync(`
    CREATE INDEX IF NOT EXISTS idx_datapoints_form_uuid ON datapoints (form, uuid);
    CREATE INDEX IF NOT EXISTS idx_datapoints_uuid ON datapoints (uuid);
  `);
  await sql.addNewColumn(db, 'config', 'downloadMediaOnSync', 'TINYINT DEFAULT 1');
  await db.execAsync(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_datapoints_user_dataId ON datapoints (user, dataId);',
  );
};

const down = () => {
  throw new Error(
    'Migration 14 is irreversible. To change the monitoring-sync schema, add a new forward migration.',
  );
};

export { up, down };
