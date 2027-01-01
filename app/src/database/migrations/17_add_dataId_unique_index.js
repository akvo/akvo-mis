/**
 * `upsertMonitoringByDataId` looks a row up by `dataId` on every downloaded
 * monitoring round, but migration 15 indexed only (form, uuid) and (uuid) — so
 * that lookup was a full table scan. On a form with ~1000 rounds the Stage-A
 * loop became O(N^2) (a scan per row), and because nothing enforced uniqueness
 * two overlapping syncs could each miss and each insert the same dataId.
 *
 * A UNIQUE index fixes both: the lookup is now a b-tree probe, and a duplicate
 * insert is rejected at the database instead of silently doubling the row.
 * SQLite treats NULLs as distinct in a UNIQUE index, so legacy rows and the
 * device's own not-yet-reconciled rounds (dataId NULL) are unaffected.
 *
 * CREATE ... IF NOT EXISTS keeps the migration re-runnable.
 */
const up = async (db) => {
  // A device that synced before this index could already hold duplicate dataId
  // rows (the very bug this index prevents). A UNIQUE index cannot build over
  // them, so collapse duplicates first: keep the lowest local id (the original /
  // the device's own adopted round, created earliest) and drop the rest.
  // Downloaded rows are reconstructable from the server on the next sync, and
  // rows kept have syncedAt set, so no unsynced local work is lost.
  await db.execAsync(`
    DELETE FROM datapoints
     WHERE dataId IS NOT NULL
       AND id NOT IN (
         SELECT MIN(id) FROM datapoints WHERE dataId IS NOT NULL GROUP BY dataId
       );
  `);
  await db.execAsync(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_datapoints_dataId ON datapoints (dataId);',
  );
};

const down = async (db) => {
  await db.execAsync('DROP INDEX IF EXISTS idx_datapoints_dataId;');
};

export { up, down };
