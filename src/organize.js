import { listImages, listFolders, createFolderIfNotExists, renameFile, deleteFile, uploadFile, getFileStat, listFileNames, uploadJsonToFolder } from './pcloud.js';
import { clearMapphoIndex, bulkPutMapphoIndex, putMapphoIndexEntry, deleteMapphoIndexEntry, getAllMapphoIndex } from './db.js';
import { hasDate } from './dayrange.js';
import { renameEmbeddingHash } from './embeddingalias.js';
import { renameFacesEntry, removeFacesEntry } from './faces.js';
import { renameFlagEntry, removeFlagEntry } from './flags.js';
import { renameLocationsEntry, removeLocationsEntry } from './locations.js';
import { scheduleUpload } from './syncmanager.js';
import { updateMarkerName } from './map.js';
import { log } from './log.js';

const ROOT_NAME = 'Photos';

export function normHash(h) {
  return h != null ? String(h) : null;
}

const UNKNOWN_DATE_FOLDER = 'Unknown';

let _rootFolderId    = null;
let _unknownFolderId = null;
const _yearFolders   = new Map(); // 'YYYY' -> folderid
const _monthFolders  = new Map(); // 'YYYY-MM' -> folderid
const _nameCounters  = new Map(); // 'YYYY-MM-DD_HH-MM-SS' -> next N to try

// organizeFile and syncMapphoOnEdit both pick names from / mutate
// _takenNames and _nameCounters, which isn't safe if two calls run at once.
// This used to be the caller's responsibility (see processFile in main.js,
// which serialized its own concurrent workers around organizeFile) but now
// that bulk geotag can also run edits concurrently — and any other caller
// might in the future — every caller needs the same protection. Simplest to
// guarantee it here once, so no caller has to know or remember to do it
// themselves.
let _organizeLock = Promise.resolve();
async function withOrganizeLock(fn) {
  const prev = _organizeLock;
  let release;
  _organizeLock = new Promise(r => { release = r; });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

// ── Hash index ────────────────────────────────────────────────────────────────

const HASH_INDEX_FILENAME = 'hash-index.json';

const _hashMap    = new Map(); // hash → { fileid, folderid, name }
const _takenNames = new Set(); // filenames currently in Photos/
let _hashDirty    = false;
let _indexReady   = false;

// ── Folder helpers ────────────────────────────────────────────────────────────

export async function getMapphoMonthFolder(rootFolderId, ts) {
  const d    = new Date(ts);
  const yyyy = String(d.getFullYear());
  const mm   = String(d.getMonth() + 1).padStart(2, '0');

  let yearId = _yearFolders.get(yyyy);
  if (yearId == null) {
    yearId = await createFolderIfNotExists(rootFolderId, yyyy);
    _yearFolders.set(yyyy, yearId);
  }
  const key = `${yyyy}-${mm}`;
  let monthId = _monthFolders.get(key);
  if (monthId == null) {
    monthId = await createFolderIfNotExists(yearId, mm);
    _monthFolders.set(key, monthId);
  }
  return monthId;
}

async function getMapphoUnknownFolder(rootFolderId) {
  if (_unknownFolderId == null) {
    _unknownFolderId = await createFolderIfNotExists(rootFolderId, UNKNOWN_DATE_FOLDER);
  }
  return _unknownFolderId;
}

export async function getMapphoRoot() {
  if (_rootFolderId != null) return _rootFolderId;
  _rootFolderId = await createFolderIfNotExists(0, ROOT_NAME);
  return _rootFolderId;
}

export async function findMapphoRootIfExists() {
  if (_rootFolderId != null) return _rootFolderId;
  try {
    const folders = await listFolders(0);
    const found = folders.find(f => f.name === ROOT_NAME);
    if (found) _rootFolderId = found.folderid;
    return _rootFolderId;
  } catch {
    return null;
  }
}

// ── Name helpers ──────────────────────────────────────────────────────────────

function fmtBase(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

// Photos/-relative folder path for a timestamp, e.g. '2024/03' — mirrors the
// folder structure getMapphoMonthFolder creates. Used for faces.json paths.
function monthPathOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function extOf(name) {
  const m = name.match(/\.[^.]+$/);
  return m ? m[0].toLowerCase() : '';
}

const _folderNames = new Map(); // folderid → Set of names actually in it

// Renaming onto an existing name silently replaces that file on pCloud, so
// names are checked against the destination's real contents too, not just the
// index: files added outside the app, or sharing a content hash with another,
// aren't in it. Listed once per folder and session; throws if it can't be.
async function namesInFolder(folderId) {
  let names = _folderNames.get(folderId);
  if (!names) {
    names = new Set(await listFileNames(folderId));
    _folderNames.set(folderId, names);
  }
  return names;
}

function nextName(ts, ext, inFolder) {
  const base = fmtBase(ts);
  let n = _nameCounters.get(base) ?? 1;
  let name;
  do { name = `${base}_${n}${ext}`; n++; } while (_takenNames.has(name) || inFolder.has(name));
  _nameCounters.set(base, n);
  return name;
}

function nextNameForUnknown(originalName, ext, inFolder) {
  const base = originalName.replace(/\.[^.]+$/, '') || 'photo';
  let name = `${base}${ext}`;
  let n = 1;
  while (_takenNames.has(name) || inFolder.has(name)) { name = `${base}_${n}${ext}`; n++; }
  return name;
}

// ── Hash index management ─────────────────────────────────────────────────────

async function listPhotosFolder(rootFolderId, onProgress) {
  const entries = [];
  // strict: a folder that fails to list must fail the whole index — a partial
  // one would report names as free that aren't.
  for await (const item of listImages(rootFolderId, null, { strict: true })) {
    if (!item.hash) continue;
    entries.push({ hash: normHash(item.hash), fileid: item.fileid, folderid: item.parentfolderid, name: item.name });
    if (entries.length % 50 === 0) onProgress?.(entries.length);
  }
  return entries;
}

// Loads the hash index from IDB (instant, no network) or, when that's empty or
// forceRebuild is set, from a full Photos/ listing. The previous index stays in
// place until the new one is completely read. hash-index.json is only a backup
// for the tools/ scripts and is never read back: older builds could upload a
// truncated one. Must run inside withOrganizeLock.
async function loadIndexLocked(rootFolderId = null, onProgress = null, { forceRebuild = false, localOnly = false } = {}) {
  let entries = forceRebuild ? [] : await getAllMapphoIndex();
  if (!entries.length) {
    if (localOnly) return;
    entries = await listPhotosFolder(rootFolderId ?? await getMapphoRoot(), onProgress);
    await clearMapphoIndex();
    await bulkPutMapphoIndex(entries);
    _hashDirty = true;
    log('HashIndex', `built ${entries.length} entries from Photos/ listing`);
  } else {
    log('HashIndex', `loaded ${entries.length} entries from IDB`);
  }
  _hashMap.clear();
  _takenNames.clear();
  for (const e of entries) {
    _hashMap.set(e.hash, { fileid: e.fileid, folderid: e.folderid, name: e.name });
    _takenNames.add(e.name);
  }
  _indexReady = true;
  onProgress?.(entries.length);
}

export function loadOrganizeIndex(rootFolderId, onProgress, opts) {
  return withOrganizeLock(() => loadIndexLocked(rootFolderId, onProgress, opts));
}

// Loads the index if this session hasn't yet. Everything that edits, imports
// or organizes a photo needs it, and most sessions never run a scan. Edits
// call this before their first remote write, so a failure here leaves the
// photo untouched.
export async function ensureOrganizeIndex() {
  if (_indexReady) return;
  await withOrganizeLock(async () => { if (!_indexReady) await loadIndexLocked(); });
}

// Schedules a pCloud upload of the hash index. No-op if nothing changed.
// The upload runs on the next syncmanager tick or when flushAll() is called.
export function flushOrganizeIndex() {
  if (!_hashDirty) return;
  scheduleUpload('hashindex', async () => {
    const rootFolderId = await getMapphoRoot();
    const entries = [..._hashMap.entries()].map(([hash, v]) => ({ hash, ...v }));
    const json = JSON.stringify({ version: 1, entries });
    await uploadJsonToFolder(rootFolderId, HASH_INDEX_FILENAME, json);
    _hashDirty = false;
    log('HashIndex', `flushed ${entries.length} entries`);
  });
}

// Resets per-scan folder/name caches without touching the hash index.
export function resetOrganizeState() {
  _yearFolders.clear();
  _monthFolders.clear();
  _nameCounters.clear();
  _folderNames.clear();
  _unknownFolderId = null;
}

// Fast check: is this hash already represented in Photos/?
// Use as a pre-lock guard in processFile to skip the serialize queue for known duplicates.
export function isHashOrganized(hash) {
  return hash != null && _hashMap.has(hash);
}

// Organizes one file into Photos/YYYY/MM/ with a date-based name.
// Returns the new name on success, null if already organized or doesn't qualify.
export async function organizeFile(record, rootFolderId) {
  return withOrganizeLock(() => _organizeFileLocked(record, rootFolderId));
}

async function _organizeFileLocked(record, rootFolderId) {
  const hash = record.hash;

  // Double-check inside the lock (another concurrent processFile may have just organized this hash)
  if (hash && _hashMap.has(hash)) return null;

  const dated = hasDate(record.ts);
  const hasGps  = record.lat != null;

  const folderId = dated
    ? await getMapphoMonthFolder(rootFolderId, record.ts)
    : await getMapphoUnknownFolder(rootFolderId);

  const inFolder = await namesInFolder(folderId);
  const name = dated
    ? nextName(record.ts, extOf(record.name), inFolder)
    : nextNameForUnknown(record.name, extOf(record.name), inFolder);

  await renameFile(record.fileid, { tofolderid: folderId, toname: name });

  _takenNames.add(name);
  inFolder.add(name);
  if (hash) {
    _hashMap.set(hash, { fileid: record.fileid, folderid: folderId, name });
    _hashDirty = true;
    await putMapphoIndexEntry({ hash, fileid: record.fileid, folderid: folderId, name });
  }
  return name;
}

// Uploads a brand-new file (not previously on pCloud at all — e.g. a photo
// shared into Mappho from the device) straight into Photos/YYYY/MM with a
// date-based name. Mirrors _organizeFileLocked's folder/name-picking exactly,
// but *uploads* the bytes instead of renaming an existing fileid (there
// isn't one until the upload gives us one), and — since that also means the
// hash isn't known until after the upload settles — stats the new file and
// records the hash-index entry itself, all inside the one lock, rather than
// making the caller reach back into this module's private _hashMap/
// _hashDirty state for a second step.
export async function importNewFile({ buf, filename, ts }) {
  return withOrganizeLock(() => _importNewFileLocked({ buf, filename, ts }));
}

async function _importNewFileLocked({ buf, filename, ts }) {
  if (!_indexReady) await loadIndexLocked();
  const rootFolderId = await getMapphoRoot();
  const dated = hasDate(ts);

  const folderId = dated
    ? await getMapphoMonthFolder(rootFolderId, ts)
    : await getMapphoUnknownFolder(rootFolderId);

  const inFolder = await namesInFolder(folderId);
  const wanted = dated
    ? nextName(ts, extOf(filename), inFolder)
    : nextNameForUnknown(filename, extOf(filename), inFolder);

  const fileid = await uploadFile(folderId, wanted, buf, { renameIfExists: true });
  const { hash: rawHash, name = wanted } = await getFileStat(fileid).catch(() => ({}));
  _takenNames.add(name);
  inFolder.add(name);

  const hash = normHash(rawHash);
  // pCloud's hash can only be known after uploading, so an identical photo is
  // detected here and the new copy removed — once the existing one is
  // confirmed to still be there.
  const existing = hash && _hashMap.get(hash);
  if (existing && existing.fileid !== fileid && await getFileStat(existing.fileid).then(() => true, () => false)) {
    await deleteFile(fileid);
    _takenNames.delete(name);
    inFolder.delete(name);
    return { fileid: existing.fileid, name: existing.name, hash, duplicate: true };
  }
  if (hash) {
    _hashMap.set(hash, { fileid, folderid: folderId, name });
    _hashDirty = true;
    await putMapphoIndexEntry({ hash, fileid, folderid: folderId, name });
  }
  return { fileid, name, hash };
}

// If the file isn't already tracked in Photos/, organizes it there now.
// Used after geotagging orphan photos so they survive a Photos/ rebuild scan.
// Returns the new organized name, or null if already in Photos or on failure.
export async function ensureInPhotos(record) {
  const h = normHash(record.hash);
  try {
    await ensureOrganizeIndex();
    if (h && _hashMap.has(h)) return null; // already tracked
    const rootFolderId = await getMapphoRoot();
    return await organizeFile(record, rootFolderId);
  } catch (e) {
    log('ensureInPhotos', e.message);
    return null;
  }
}

// Removes a file's entry from the hash index when the file is deleted.
// Without this, a re-added identical file would be silently skipped by scan.
export async function removeOrganizedEntry(fileid) {
  return withOrganizeLock(() => _removeOrganizedEntryLocked(fileid));
}

async function _removeOrganizedEntryLocked(fileid) {
  // IDB only: the file is already gone, so a fresh listing couldn't find it.
  if (!_indexReady) await loadIndexLocked(null, null, { localOnly: true });
  let foundHash = null;
  let foundName = null;
  for (const [hash, entry] of _hashMap) {
    if (entry.fileid === fileid) { foundHash = hash; foundName = entry.name; break; }
  }
  if (!foundHash) return;
  _hashMap.delete(foundHash);
  if (foundName) _takenNames.delete(foundName);
  _hashDirty = true;
  await deleteMapphoIndexEntry(foundHash);
  await removeFacesEntry(foundHash).catch(e => log('Faces remove error', e.message));
  await removeFlagEntry(foundHash).catch(e => log('Flags remove error', e.message));
  await removeLocationsEntry(foundHash).catch(e => log('Locations remove error', e.message));
  flushOrganizeIndex();
}

// ── Edit-time sync ─────────────────────────────────────────────────────────────
// Called after a content-mutating edit (geotag/fix-date/photo edit). If the
// pre-edit hash was already in Photos/, refresh that slot without waiting for
// the next scan, and keep the faces database keyed to the new hash/name.
// `newName` is the actual filename the caller gave newFileid when it differs
// from the indexed one (HEIC→JPEG conversions upload x.jpg in place of x.heic).
export async function syncMapphoOnEdit(opts) {
  return withOrganizeLock(() => _syncMapphoOnEditLocked(opts));
}

async function _syncMapphoOnEditLocked({ oldHash, newFileid, newHash, ts, newName = null }) {
  oldHash = normHash(oldHash);
  newHash = normHash(newHash);
  if (!oldHash) return;

  try {
    if (!_indexReady) await loadIndexLocked();
    const existing = _hashMap.get(oldHash);
    if (!existing) return;

    const rootFolderId = await getMapphoRoot();
    const dated = hasDate(ts);
    const monthFolderId = dated
      ? await getMapphoMonthFolder(rootFolderId, ts)
      : await getMapphoUnknownFolder(rootFolderId);

    if (monthFolderId === existing.folderid && newHash === oldHash
        && (newName == null || newName === existing.name)) return existing.name;

    if (monthFolderId === existing.folderid) {
      // Same folder, content changed (GPS injected or EXIF date updated).
      // overwriteFile deleted existing.fileid and uploaded newFileid to the same
      // folder, so newFileid is already correctly placed. Do NOT try to delete
      // existing.fileid here — it is already gone, and if pCloud returns success
      // for a re-delete, the subsequent copyFile call would create an untracked
      // duplicate and leave newFileid un-indexed.
      const keptName = newName ?? existing.name;
      await deleteMapphoIndexEntry(oldHash);
      _hashMap.delete(oldHash);
      // newHash can be null when the post-edit stat failed; hash is the store's
      // keyPath, so a put would throw. Dropping the entry is safe — the next
      // index rebuild re-adds the file from the Photos/ listing.
      if (newHash) {
        await putMapphoIndexEntry({ hash: newHash, fileid: newFileid, folderid: monthFolderId, name: keptName });
        _hashMap.set(newHash, { fileid: newFileid, folderid: monthFolderId, name: keptName });
      }
      if (keptName !== existing.name) {
        _takenNames.delete(existing.name);
        _takenNames.add(keptName);
      }
      _hashDirty = true;
      flushOrganizeIndex();
      await renameFacesEntry(oldHash, { newHash, name: keptName })
        .catch(e => log('Faces sync error', e.message));
      await renameFlagEntry(oldHash, { newHash, name: keptName })
        .catch(e => log('Flags sync error', e.message));
      await renameLocationsEntry(oldHash, { newHash, name: keptName })
        .catch(e => log('Locations sync error', e.message));
      renameEmbeddingHash(oldHash, newHash);
      return keptName;
    } else {
      // Different folder — move to the correct month and give it a date-based name.
      //
      // For JPEG/HEIC: overwriteFile deleted existing.fileid before uploading newFileid,
      // so existing.fileid is already gone.  We move newFileid to the target folder.
      // For MP4: the file is never replaced (newFileid === existing.fileid), so we
      // rename the file in place.  In that case we must not attempt a separate delete.
      const ext = extOf(newName ?? existing.name);
      const inFolder = await namesInFolder(monthFolderId);
      const keepName = newName ?? existing.name;
      const targetName = dated ? nextName(ts, ext, inFolder)
        : inFolder.has(keepName) ? nextNameForUnknown(keepName, ext, inFolder)
        : keepName;
      const fileToMove = newFileid !== existing.fileid ? newFileid : existing.fileid;
      await renameFile(fileToMove, { tofolderid: monthFolderId, toname: targetName });
      if (newFileid !== existing.fileid) {
        try { await deleteFile(existing.fileid); } catch {}
      }
      _takenNames.delete(existing.name);
      _takenNames.add(targetName);
      inFolder.add(targetName);
      await deleteMapphoIndexEntry(oldHash);
      _hashMap.delete(oldHash);
      if (newHash) {
        await putMapphoIndexEntry({ hash: newHash, fileid: newFileid, folderid: monthFolderId, name: targetName });
        _hashMap.set(newHash, { fileid: newFileid, folderid: monthFolderId, name: targetName });
      }
      _hashDirty = true;
      flushOrganizeIndex();
      const facesPath = `${dated ? monthPathOf(ts) : UNKNOWN_DATE_FOLDER}/${targetName}`;
      await renameFacesEntry(oldHash, { newHash, name: targetName, path: facesPath })
        .catch(e => log('Faces sync error', e.message));
      await renameFlagEntry(oldHash, { newHash, name: targetName, path: facesPath })
        .catch(e => log('Flags sync error', e.message));
      await renameLocationsEntry(oldHash, { newHash, name: targetName, path: facesPath })
        .catch(e => log('Locations sync error', e.message));
      renameEmbeddingHash(oldHash, newHash);
      return targetName;
    }
  } catch (e) {
    log('Mappho sync error', e.message);
    return null;
  }
}
