import { useCallback, useEffect, useRef } from 'react';
import * as Network from 'expo-network';
import { useSQLiteContext } from 'expo-sqlite';
import * as Sentry from '@sentry/react-native';
import { BuildParamsState, DatapointSyncState, UIState, UserState } from '../store';
import { backgroundTask } from '../lib';
import { refreshStorageWarning } from '../lib/submission-fallback';
import {
  formsOwingFullPull,
  markFormGeometryComplete,
  markFormGeometryReady,
} from '../lib/geometry-index-writer';
import crudJobs from '../database/crud/crud-jobs';
import { crudConfig, crudDataPoints, crudForms, crudSyncQueue } from '../database/crud';
import {
  completeDatapointSync,
  downloadDatapointsJson,
  fetchFormDatapointsPageByPage,
  geometryIndexNeedsFullPull,
  recordGeometryTotal,
} from '../lib/sync-datapoints';
import { downloadDatapointMedia, syncMonitoringDatapoints } from '../lib/sync-monitoring';
import {
  jobStatus,
  MAX_ATTEMPT,
  SYNC_DATAPOINT_JOB_NAME,
  SYNC_FORM_SUBMISSION_TASK_NAME,
  SYNC_STATUS,
} from '../lib/constants';

/**
 * This sync only works in the foreground service
 */
const SyncService = () => {
  const isOnline = UIState.useState((s) => s.online);
  const syncInterval = BuildParamsState.useState((s) => s.dataSyncInterval);
  const syncInSecond = parseInt(syncInterval, 10) * 1000;
  const userId = UserState.useState((s) => s.id);
  const db = useSQLiteContext();
  const syncLockRef = useRef(false);
  const onSyncLockRef = useRef(false);
  const onSyncDirtyRef = useRef(false);
  const syncFailureCount = useRef(0);
  // Guards the fire-and-forget media download so a second sync does not start a
  // concurrent pass. The downloads are idempotent (skip files already on disk),
  // so this only avoids wasted work, not corruption.
  const mediaDownloadRef = useRef(false);

  const onSync = useCallback(async () => {
    if (onSyncLockRef.current) {
      // A trigger (instant submit / interval tick) arrived mid-run. Record it so
      // this run re-raises once it finishes, instead of the new row waiting for
      // the next interval.
      onSyncDirtyRef.current = true;
      return;
    }
    onSyncLockRef.current = true;
    try {
      let activeJob = await crudJobs.getActiveJob(db, SYNC_FORM_SUBMISSION_TASK_NAME);
      const pendingToSync = await crudDataPoints.selectSubmissionToSync(db, 1);
      // if pendingToSync exists but activeJob is null then create new one
      if (!activeJob && pendingToSync?.length) {
        await crudJobs.addJob(db, {
          user: userId,
          type: SYNC_FORM_SUBMISSION_TASK_NAME,
          status: jobStatus.PENDING,
        });

        activeJob = await crudJobs.getActiveJob(db, SYNC_FORM_SUBMISSION_TASK_NAME);
      }

      // No pending data → clean up the job
      if (!pendingToSync?.length && activeJob) {
        await crudJobs.deleteJob(db, activeJob.id);
        return;
      }

      if (!activeJob) {
        return;
      }

      // Check network constraints
      const settings = await crudConfig.getConfig(db);
      const { type: networkType } = await Network.getNetworkStateAsync();
      if (settings?.syncWifiOnly && networkType !== Network.NetworkStateType.WIFI) {
        return;
      }

      // Stale job detection: if ON_PROGRESS, it may be stuck (app crashed)
      if (activeJob.status === jobStatus.ON_PROGRESS) {
        if (activeJob.attempt >= MAX_ATTEMPT) {
          await crudJobs.deleteJob(db, activeJob.id);
          UIState.update((s) => {
            s.statusBar = {
              type: SYNC_STATUS.failed,
              bgColor: '#ec003f',
              icon: 'alert',
            };
          });
        } else {
          await crudJobs.updateJob(db, activeJob.id, {
            status: jobStatus.PENDING,
            attempt: activeJob.attempt + 1,
          });
          UIState.update((s) => {
            s.statusBar = {
              type: SYNC_STATUS.re_sync,
              bgColor: '#d97706',
              icon: 'repeat',
            };
          });
        }
        return;
      }

      // Zombie job: PENDING with retries exhausted is never executed but
      // still blocks new jobs from being created — delete it so the next
      // sync tick starts fresh with attempt 0
      if (activeJob.status === jobStatus.PENDING && activeJob.attempt >= MAX_ATTEMPT) {
        await crudJobs.deleteJob(db, activeJob.id);
        return;
      }

      // PENDING → execute sync
      if (activeJob.status === jobStatus.PENDING && activeJob.attempt < MAX_ATTEMPT) {
        UIState.update((s) => {
          s.statusBar = {
            type: SYNC_STATUS.on_progress,
            bgColor: '#2563eb',
            icon: 'sync',
          };
        });
        await crudJobs.updateJob(db, activeJob.id, {
          status: jobStatus.ON_PROGRESS,
        });
        await backgroundTask.syncFormSubmission(db, activeJob);
      }
    } finally {
      onSyncLockRef.current = false;
      if (onSyncDirtyRef.current) {
        // A submit landed while this run held the lock. Re-raise through the same
        // instant path (lock is free now) so it uploads without waiting. Runs in a
        // microtask after the await, so this bump is top-level, not reentrant.
        onSyncDirtyRef.current = false;
        UIState.update((s) => {
          s.instantSync += 1;
        });
      }
    }
  }, [db, userId]);

  useEffect(() => {
    if (!syncInSecond || !isOnline) {
      return;
    }
    const syncTimer = setInterval(() => {
      onSync()
        .then(() => {
          syncFailureCount.current = 0;
        })
        .catch((err) => {
          syncFailureCount.current += 1;
          const count = syncFailureCount.current;
          if (count === 1 || count % 10 === 0) {
            Sentry.withScope((scope) => {
              scope.setTag('component', 'SyncService');
              scope.setTag('trigger', 'interval');
              scope.setExtra('consecutiveFailures', count);
              scope.setExtra('syncIntervalMs', syncInSecond);
              Sentry.captureException(err);
            });
          }
        });
    }, syncInSecond);

    // eslint-disable-next-line consistent-return
    return () => clearInterval(syncTimer);
  }, [syncInSecond, isOnline, onSync]);

  // Instant sync: FormPage bumps UIState.instantSync after a successful submit.
  // Reuses onSync() (lock, WiFi-only gate, retries, status bar). Offline is left
  // to the interval fallback, which resumes when connectivity returns.
  useEffect(() => {
    const unsub = UIState.subscribe(
      (s) => s.instantSync,
      () => {
        if (!isOnline) {
          return;
        }
        onSync().catch((err) => {
          Sentry.withScope((scope) => {
            scope.setTag('component', 'SyncService');
            scope.setTag('trigger', 'instant');
            Sentry.captureException(err);
          });
        });
      },
    );
    return () => {
      unsub();
    };
  }, [isOnline, onSync]);

  const onSyncDataPoint = useCallback(async () => {
    const SYNC_PAGE_SIZE = 100;
    const activeJob = await crudJobs.getActiveJob(db, SYNC_DATAPOINT_JOB_NAME);

    DatapointSyncState.update((s) => {
      s.added = false;
      s.inProgress = !!activeJob;
      s.syncingFormId = null;
      s.formProgress = {};
    });

    if (!activeJob) {
      return;
    }

    // Stale job detection: if ON_PROGRESS, it may be stuck (app was killed mid-sync)
    if (activeJob.status === jobStatus.ON_PROGRESS) {
      if (activeJob.attempt >= MAX_ATTEMPT) {
        await crudJobs.deleteJob(db, activeJob.id);
        DatapointSyncState.update((s) => {
          s.inProgress = false;
          s.progress = 0;
          s.syncingFormId = null;
          s.formProgress = {};
        });
        return;
      }
      // Reset to PENDING so the queue can resume
      await crudJobs.updateJob(db, activeJob.id, {
        status: jobStatus.PENDING,
        attempt: activeJob.attempt + 1,
      });
    }

    if (activeJob.status !== jobStatus.PENDING && activeJob.status !== jobStatus.ON_PROGRESS) {
      return;
    }
    if (activeJob.attempt >= MAX_ATTEMPT) {
      await crudJobs.deleteJob(db, activeJob.id);
      DatapointSyncState.update((s) => {
        s.inProgress = false;
        s.progress = 0;
        s.syncingFormId = null;
        s.formProgress = {};
      });
      return;
    }

    await crudJobs.updateJob(db, activeJob.id, {
      status: jobStatus.ON_PROGRESS,
    });

    UIState.update((s) => {
      s.statusBar = {
        type: SYNC_STATUS.on_progress,
        bgColor: '#2563eb',
        icon: 'sync',
      };
    });

    try {
      /**
       * Asked once for the whole run: readiness is only allowed to flip after a pull that
       * ignored the backend cursor, so the answer decides both what we request and whether
       * the finish step may set the flag (GEO-006 D-4).
       */
      const needsFullGeometry = await geometryIndexNeedsFullPull(db);

      // Get registration forms from local SQLite
      const registrationForms = await crudForms.selectLatestFormVersion(db, {
        user: activeJob.user,
      });

      if (!registrationForms?.length) {
        await crudJobs.deleteJob(db, activeJob.id);
        DatapointSyncState.update((s) => {
          s.inProgress = false;
          s.progress = 0;
        });
        return;
      }

      /**
       * Decided per form, before the quick-check: a form assigned after readiness flipped owes a
       * full pull even when every other form is current, and the quick-check must not retire the
       * job over it. Forms mid-pull keep the mode they started in (see `formsOwingFullPull`).
       */
      const resumingIds = new Set(
        (await crudSyncQueue.getIncompleteForms(db)).map((row) => row.formId),
      );
      const fullForms = await formsOwingFullPull(
        db,
        registrationForms.map((form) => form.formId),
        resumingIds,
      );

      // Quick check: if queue has completed entries and all local counts match, skip
      const hasEntries = await crudSyncQueue.hasEntries(db);
      const hasIncomplete = hasEntries ? await crudSyncQueue.hasIncomplete(db) : false;

      if (hasEntries && !hasIncomplete) {
        const queueForms = await crudSyncQueue.getAllProgress(db);
        const formIds = Object.keys(queueForms);
        let hasNewData = false;

        await formIds.reduce(async (prev, fId) => {
          await prev;
          const localCount = await crudDataPoints.countSyncedByFormId(db, Number(fId));
          if (localCount !== queueForms[fId].total) {
            hasNewData = true;
          }
        }, Promise.resolve());

        /**
         * The shortcut is only safe once the index is proven. A complete queue with no new
         * datapoints still means an empty index on a device that has migrated but never done a
         * full pull, and taking the shortcut there retired the job and left readiness at 0
         * forever. When a full pull is owed, fall through and do the sync.
         */
        if (!hasNewData && !fullForms.size) {
          await crudJobs.deleteJob(db, activeJob.id);
          DatapointSyncState.update((s) => {
            s.inProgress = false;
            s.progress = 0;
            s.syncingFormId = null;
            s.formProgress = {};
          });
          return;
        }
      }

      // Build initial formProgress from queue (for resume)
      let allProgress = await crudSyncQueue.getAllProgress(db);
      DatapointSyncState.update((s) => {
        s.formProgress = { ...allProgress };
      });

      // Calculate global totals from queue (completed forms)
      let totalCount = 0;
      let globalProcessed = 0;
      let hasErrors = false;
      Object.keys(allProgress).forEach((fId) => {
        totalCount += allProgress[fId].total;
        globalProcessed += allProgress[fId].processed;
      });

      // Process each registration form one at a time
      await registrationForms.reduce(async (previousFormPromise, regForm) => {
        await previousFormPromise;
        const { formId } = regForm;

        // Check queue for resume state
        const queueRow = await crudSyncQueue
          .getIncompleteForms(db)
          .then((rows) => rows.find((r) => r.formId === formId));

        // Resume from last incomplete page, or start from page 1 for fresh/complete forms
        const startPage = queueRow ? queueRow.lastPage + 1 : 1;

        // Signal which form is now syncing
        DatapointSyncState.update((s) => {
          s.syncingFormId = formId;
        });

        // Fresh cache for THIS form only
        const formCache = new Map();
        let formItemsProcessed = queueRow ? allProgress[formId]?.processed || 0 : 0;
        let formComplete = false;
        let formHasErrors = false;
        const formFull = fullForms.has(formId);

        await fetchFormDatapointsPageByPage(
          formId,
          async (pageData, page, totalPage, total, complete, geometryTotal) => {
            formComplete = complete === true;
            await recordGeometryTotal(db, formId, geometryTotal);
            // On first page response: upsert queue with actual API totals
            if (page === startPage) {
              await crudSyncQueue.upsertQueue(db, [
                {
                  formId,
                  totalPage,
                  totalData: total,
                },
              ]);

              // Update totalCount with fresh data
              if (!allProgress[formId]) {
                totalCount += total;
              } else if (allProgress[formId].total !== total) {
                totalCount += total - allProgress[formId].total;
              }

              DatapointSyncState.update((s) => {
                if (!s.formProgress[formId]) {
                  s.formProgress[formId] = { total, processed: 0 };
                }
                s.formProgress[formId].total = total;
              });
            }

            // Download each datapoint on this page
            let pageHasErrors = false;
            await pageData.reduce(async (prev, item) => {
              await prev;
              try {
                await downloadDatapointsJson(
                  db,
                  {
                    url: item.url,
                    formId: item.form_id,
                    administrationId: item.administration_id,
                    lastUpdated: item.last_updated,
                    geometry: item.geometry,
                    name: item.name,
                    isComplete: complete === true,
                  },
                  activeJob.user,
                  formCache,
                );
              } catch (error) {
                pageHasErrors = true;
                hasErrors = true;
                formHasErrors = true;
                Sentry.captureMessage(`Error downloading datapoint JSON for URL ${item.url}`);
                Sentry.captureException(error);
              }

              formItemsProcessed += 1;
              globalProcessed += 1;

              // Update progress — capped at 100%
              DatapointSyncState.update((s) => {
                s.progress =
                  totalCount > 0 ? Math.min((globalProcessed / totalCount) * 100, 100) : 0;
                if (!s.formProgress[formId]) {
                  s.formProgress[formId] = { total: 0, processed: 0 };
                }
                s.formProgress[formId].processed = formItemsProcessed;
              });
            }, Promise.resolve());

            // Only advance page if all items succeeded — failed pages retry
            if (!pageHasErrors) {
              await crudSyncQueue.updateLastPage(db, formId, page);
            }
          },
          startPage,
          SYNC_PAGE_SIZE,
          formFull,
        );

        /**
         * One completion sweep per form, after its last page — not one per datapoint.
         * `isComplete` is true for every item on the final page, so running the sweep inside
         * the per-datapoint writer issued a full `UPDATE ... WHERE formId = ?` a hundred times
         * over, each in its own transaction (GEO-006, fixed 2026-09-23).
         */
        if (formComplete) {
          await markFormGeometryComplete(db, formId);
        }
        // Only a full pull that reached the last page with every item stored proves the form.
        if (formFull && formComplete && !formHasErrors) {
          await markFormGeometryReady(db, formId);
        }

        // Clear cache for this form to free memory
        formCache.clear();

        // Refresh allProgress after form completes
        allProgress = await crudSyncQueue.getAllProgress(db);

        // Refresh Home page counts after each form completes
        UIState.update((s) => {
          s.refreshPage = true;
        });
      }, Promise.resolve());

      if (!hasErrors) {
        /**
         * All forms done without errors — readiness flag, backend cursor, queue, then the job.
         * A throw here falls to the outer catch, which keeps the job PENDING for the next tick:
         * retiring it while the finish step is outstanding leaves `geometryIndexReady` at 0
         * with no path back to it.
         */
        await completeDatapointSync(db, activeJob, { full: needsFullGeometry });
      } else {
        // Some items failed — keep job pending for retry, queue preserves progress
        await crudJobs.updateJob(db, activeJob.id, {
          status: jobStatus.PENDING,
          attempt: activeJob.attempt + 1,
          info: 'Some datapoint downloads failed',
        });
      }

      DatapointSyncState.update((s) => {
        s.inProgress = false;
        s.progress = 0;
        s.syncingFormId = null;
        s.formProgress = {};
      });
    } catch (error) {
      // Queue persists for resume on next sync attempt
      DatapointSyncState.update((s) => {
        s.inProgress = false;
        s.progress = 0;
        s.syncingFormId = null;
        s.formProgress = {};
      });
      await crudJobs.updateJob(db, activeJob.id, {
        status: jobStatus.PENDING,
        attempt: activeJob.attempt + 1,
        info: String(error),
      });
    }
  }, [db]);

  // Phase 3 (APP-631): full monitoring datapoint sync + offline photos. Runs
  // after registration download, independent and non-blocking — any failure is
  // swallowed to Sentry so it never fails the sequence or the geometry phase.
  const onSyncMonitoring = useCallback(async () => {
    try {
      DatapointSyncState.update((s) => {
        s.syncingFormId = null;
        s.formProgress = {};
      });
      await syncMonitoringDatapoints(db, userId, {
        onFormStart: (formId) => {
          DatapointSyncState.update((s) => {
            s.syncingFormId = formId;
            if (!s.formProgress[formId]) {
              s.formProgress[formId] = { total: 0, processed: 0 };
            }
          });
        },
        onFormProgress: (formId, processed, total) => {
          DatapointSyncState.update((s) => {
            s.formProgress[formId] = { total, processed };
          });
        },
      });
      // Stage B: photos/attachments for offline viewing. Fire-and-forget — the
      // media tail can be minutes on a large monitoring set, and the display now
      // resolves a downloaded file on its own (APP-649), so blocking the sync on
      // it only pins the UI for no benefit. Resumable + idempotent: anything this
      // pass does not finish is retried by the next sync and the OS background
      // task. Guarded so overlapping syncs do not run concurrent passes.
      if (!mediaDownloadRef.current) {
        mediaDownloadRef.current = true;
        downloadDatapointMedia(db, userId)
          .catch((error) => Sentry.captureException(error))
          .finally(() => {
            mediaDownloadRef.current = false;
          });
      }
    } catch (error) {
      Sentry.captureException(error);
    } finally {
      DatapointSyncState.update((s) => {
        s.syncingFormId = null;
        s.formProgress = {};
      });
    }
  }, [db, userId]);

  const runSyncSequence = useCallback(async () => {
    if (syncLockRef.current) {
      return;
    }
    syncLockRef.current = true;

    try {
      // Prevent premature success statusBar from syncFormSubmission. `syncing`
      // spans the whole sequence (cleared only in finally); `inProgress` is a
      // per-phase flag that Phase 2 clears before the monitoring pull.
      DatapointSyncState.update((s) => {
        s.inProgress = true;
        s.syncing = true;
      });

      // Phase 1: Upload submitted datapoints
      UIState.update((s) => {
        s.statusBar = {
          type: SYNC_STATUS.on_progress,
          bgColor: '#2563eb',
          icon: 'cloud-upload',
          syncPhase: 'uploading',
        };
      });
      try {
        await onSync();
      } catch (error) {
        Sentry.captureException(error);
      }

      // Phase 2: Download all datapoints from server
      UIState.update((s) => {
        s.statusBar = {
          type: SYNC_STATUS.on_progress,
          bgColor: '#2563eb',
          icon: 'cloud-download',
          syncPhase: 'downloading',
        };
      });
      try {
        await onSyncDataPoint();
      } catch (error) {
        Sentry.captureException(error);
      }

      // Phase 3: Download monitoring datapoints (full sync) + photos (APP-631)
      UIState.update((s) => {
        s.statusBar = {
          type: SYNC_STATUS.on_progress,
          bgColor: '#2563eb',
          icon: 'cloud-download',
          syncPhase: 'downloading',
        };
      });
      try {
        await onSyncMonitoring();
      } catch (error) {
        Sentry.captureException(error);
      }

      // Uploaded photos are deleted on success, so this is the moment a low-storage
      // warning can legitimately stand down — and what makes "sync now to free
      // space" visibly true rather than just advice.
      await refreshStorageWarning();

      // All phases complete
      UIState.update((s) => {
        s.isManualSynced = false;
        s.refreshPage = true;
        s.statusBar = {
          type: SYNC_STATUS.success,
          bgColor: '#16a34a',
          icon: 'checkmark-done',
        };
      });
    } finally {
      syncLockRef.current = false;
      // Always clears, even if a phase threw — so the button can never strand
      // in the "syncing" state (fixes the stuck spinner on a second tap).
      DatapointSyncState.update((s) => {
        s.syncing = false;
      });
    }
  }, [onSync, onSyncDataPoint, onSyncMonitoring]);

  useEffect(() => {
    const unsubsDataSync = DatapointSyncState.subscribe(
      (s) => s.added,
      (added) => {
        if (added) {
          runSyncSequence();
        }
      },
    );

    return () => {
      unsubsDataSync();
    };
  }, [runSyncSequence]);

  return null;
};

export default SyncService;
