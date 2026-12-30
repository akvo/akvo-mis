import sql from '../sql';

const tableName = 'config';
const fieldName = 'downloadMediaOnSync';

// APP-649: let the user defer photo/attachment download. Default 1 (ON) keeps the
// current behaviour — existing installs keep downloading media during sync.
const up = async (db) => {
  await sql.addNewColumn(db, tableName, fieldName, 'TINYINT DEFAULT 1');
};

const down = () => {
  throw new Error(
    'Migration 16 is irreversible. To remove downloadMediaOnSync, create a new forward migration.',
  );
};

export { up, down };
