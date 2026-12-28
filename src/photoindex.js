import { uploadJsonToFolder, downloadJsonFile, statByPath, isNotFoundError } from './pcloud.js';
import { getMapphoRoot } from './organize.js';
import { getAllCached, bulkPutCached } from './db.js';
import { scheduleUpload } from './syncmanager.js';
import { isVideo } from './mp4.js';
import { log } from './log.js';

const FILENAME       = 'index.json';
const INCOMPLETE_KEY = 'mappho_cache_incomplete';

// Set while index.json may hold photos the local cache doesn't (cache erased,
// a rebuild that hasn't finished, a restore that failed). No backup is
// uploaded in that state — it would replace the full index with a partial one.
// Persisted, since the app can be killed mid-rebuild.
export function isCacheIncomplete() { return localStorage.getItem(INCOMPLETE_KEY) === '1'; }
export function setCacheIncomplete(on) {
  if (on) localStorage.setItem(INCOMPLETE_KEY, '1');
  else localStorage.removeItem(INCOMPLETE_KEY);
}

// Schedules a pCloud upload of all cache entries.
// The upload runs on the next syncmanager tick or when flushAll() is called.
export function flushPhotoIndex(rootFolderId = null) {
  scheduleUpload('photoindex', async () => {
    // Checked when the upload runs, not when it's scheduled: the cache may
    // have been erased in between.
    if (isCacheIncomplete()) { log('PhotoIndex', 'local cache is incomplete — keeping the existing backup'); return; }
    const all = await getAllCached();
    // Again, in case an erase/rebuild started while the cache was being read.
    if (isCacheIncomplete()) return;
    const entries = all.map(({ fileid, name, lat, lng, ts, hash, rotation, ignored }) =>
      ({ fileid, name, lat, lng, ts, hash, rotation, ...(ignored ? { ignored: 1 } : {}) }));
    const folderId = rootFolderId ?? await getMapphoRoot();
    await uploadJsonToFolder(folderId, FILENAME, JSON.stringify({ version: 1, entries }));
    log('PhotoIndex', `saved ${entries.length} entries`);
  });
}

// Restores photos missing from the local cache out of Photos/index.json;
// records already in the cache are newer and left alone. Used when the cache is
// empty or incomplete. Returns the number of entries added.
export async function loadPhotoIndex() {
  try {
    const meta = await statByPath(`/Photos/${FILENAME}`);
    const data = await downloadJsonFile(meta.fileid);
    if (!Array.isArray(data?.entries)) throw new Error('malformed index.json');
    const have    = new Set((await getAllCached()).map(r => r.fileid));
    const missing = data.entries.filter(e => !have.has(e.fileid))
      // Same clean-up as db.js's version 12 migration, for older backups.
      .map(e => (e.ts < 0 && isVideo(e.name) ? { ...e, ts: null } : e));
    await bulkPutCached(missing);
    setCacheIncomplete(false);
    log('PhotoIndex', `restored ${missing.length} of ${data.entries.length} entries`);
    return missing.length;
  } catch (e) {
    // No backup exists → nothing to protect. Anything else → don't let a
    // near-empty cache overwrite a backup we simply failed to read.
    setCacheIncomplete(!isNotFoundError(e));
    log('PhotoIndex', `load failed: ${e.message}`);
    return 0;
  }
}
