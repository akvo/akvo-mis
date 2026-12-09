export const mockResultSet = { rowsAffected: 1 };

export const mockExecuteSql = jest.fn((query, params, successCallback) => {
  if (query.startsWith('SELECT')) {
    successCallback(null, { rows: { length: 0, _array: [] } });
  } else {
    successCallback(null, mockResultSet);
  }
});

const mockTransaction = jest.fn((transactionFunction) => {
  transactionFunction({
    executeSql: mockExecuteSql,
  });
});

export const openDatabase = jest.fn(() => ({
  transaction: mockTransaction,
  close: jest.fn(),
}));

/**
 * The connection provided by SQLiteProvider. Components that only pass it to a crud helper
 * (which the test mocks separately) need nothing more than a stable object. It must be the
 * same object on every render, as on device: effects that depend on `db` re-run otherwise.
 */
const mockDbContext = {};
export const useSQLiteContext = jest.fn(() => mockDbContext);

export const openDatabaseAsync = jest.fn(() =>
  Promise.resolve({
    execAsync: jest.fn(() => Promise.resolve()),
    closeAsync: jest.fn(() => Promise.resolve()),
  }),
);
