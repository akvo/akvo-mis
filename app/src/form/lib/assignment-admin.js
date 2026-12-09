import { crudForms } from '../../database/crud';
import cascades from '../../lib/cascades';

/**
 * The first assigned administration id found across the user's stored forms, or null.
 *
 * The app stores no user administration of its own, but every administration cascade question
 * carries the assignment's admin ids in `source.parent_id` (see the backend
 * WebFormDetailSerializer.get_source). The assignment is per-user, so any form with an
 * administration cascade yields the same ids; the first id is the enumerator's administration.
 */
export const findAssignmentAdmId = (forms = []) =>
  forms
    .flatMap((f) => (f?.json ? JSON.parse(f.json)?.question_group || [] : []))
    .flatMap((qg) => qg?.question || [])
    .map((q) => q?.source)
    .find((s) => s?.file === 'administrator.sqlite' && s?.parent_id?.length)?.parent_id?.[0] ??
  null;

/**
 * The enumerator's assigned administration name, used to name an otherwise-untitled
 * registration like the web frontend does (`<admin> - MMM YYYY`, see Forms.jsx). Resolves the
 * leaf name from administrator.sqlite via its own short-lived connection, leaving the app's
 * SQLite connection untouched. Returns null when no assigned form has an administration
 * cascade, which the caller falls back to the plain "Untitled".
 */
export const getAssignmentAdmName = async (db) => {
  const forms = await crudForms.getMyForms(db);
  const admId = findAssignmentAdmId(forms);
  if (!admId) {
    return null;
  }
  const node = await cascades.loadDataSource({ file: 'administrator.sqlite' }, admId);
  return node?.name || null;
};
