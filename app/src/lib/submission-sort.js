// Native Date, not moment: this runs once per row for the list sort key, and
// moment's parse was ~5 calls/row — the main cost of opening a 500+ row list.
// DB timestamps are ISO 8601, which Date parses reliably.
export const toMs = (x) => {
  const ms = x ? new Date(x).getTime() : 0;
  return Number.isNaN(ms) ? 0 : ms;
};

/**
 * "Latest first" sort key for a datapoint row. Must match the date getMeta shows — createdAt for
 * local rows, syncedAt for downloaded/master rows — not the raw createdAt: a downloaded row's
 * createdAt is its download time, so sorting on it left the Synced/Pending/Draft family lists
 * looking unsorted while All sorted correctly (#602). Registrations also rise by their newest
 * monitoring submission (`lastMonitoringAt`).
 */
export const activityTimestamp = (row, lastMonitoringAt = null) => {
  const regMs = row.locallyCreated
    ? toMs(row.submittedAt) || toMs(row.createdAt)
    : toMs(row.syncedAt) || toMs(row.createdAt);
  return Math.max(regMs, toMs(lastMonitoringAt));
};
