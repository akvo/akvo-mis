import moment from 'moment';

export const toMs = (x) => {
  const ms = x ? moment(x).valueOf() : 0;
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
