import sql from '../sql';

/**
 * APP-631 full monitoring sync: the server FormData.id, stored so downloaded
 * monitoring rows can be deduped and mark-and-swept per round. `uuid + form`
 * cannot distinguish rounds of the same plot (they share both), and the local
 * PK deliberately is NOT the server id (id-space collision, see
 * sync-datapoints downloadDatapointsJson). Nullable, no back-fill: legacy rows
 * and locally-created-not-yet-synced rows keep dataId NULL and the sweep only
 * touches downloaded (locallyCreated = 0) rows, so NULL rows are safe.
 */
const tableName = 'datapoints';
const fieldName = 'dataId';
const fieldType = 'INTEGER';

const up = async (db) => {
  await sql.addNewColumn(db, tableName, fieldName, fieldType);
};

// Adding a nullable column has no meaningful rollback; dropColumn would risk
// every datapoint (DROP TABLE + RENAME with no wrapping transaction). Ship a
// new forward migration instead.
const down = () => {
  throw new Error(
    'Migration 14 is irreversible. To remove dataId, create a new forward migration.',
  );
};

export { up, down };
