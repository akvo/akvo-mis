import sql from '../sql';

/**
 * The datapoints table had no indexes, so every submission list ran a full
 * table scan over every datapoint on the device (thousands of rows) — the
 * "Fetching data" spinner on opening a monitoring list with ~1000 rounds.
 *
 * - (form, uuid): the Submission list query (WHERE form = ? AND user = ? AND
 *   uuid = ?), plus getByUUID, sweepMonitoringByForm and count-by-form, which
 *   all filter on `form` (the index prefix).
 * - (uuid): getMonitoringStats / countFamilyByStatus / getFamilyByStatus on the
 *   registration list, which group and filter by the registration uuid.
 *
 * CREATE INDEX IF NOT EXISTS keeps it idempotent (migrations must be re-runnable).
 */
const up = async (db) => {
  await db.execAsync(`
    CREATE INDEX IF NOT EXISTS idx_datapoints_form_uuid ON datapoints (form, uuid);
    CREATE INDEX IF NOT EXISTS idx_datapoints_uuid ON datapoints (uuid);
  `);
};

const down = async (db) => {
  await db.execAsync(`
    DROP INDEX IF EXISTS idx_datapoints_form_uuid;
    DROP INDEX IF EXISTS idx_datapoints_uuid;
  `);
};

export { up, down };
