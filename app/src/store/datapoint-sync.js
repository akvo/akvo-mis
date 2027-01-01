import { Store } from 'pullstate';

const DatapointSyncState = new Store({
  inProgress: false,
  // Whole-sequence flag owned by SyncService.runSyncSequence (start → finally),
  // unlike inProgress which a single phase clears mid-sequence. The sync button
  // reads this so it stays disabled across ALL phases, including the monitoring
  // pull + photo download that run after registration (APP-649).
  syncing: false,
  progress: 0,
  added: false,
  completed: false,
  syncingFormId: null,
  formProgress: {},
});

export default DatapointSyncState;
