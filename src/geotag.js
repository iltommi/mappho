import { parseDateFromFilename, injectGPS, heicToJpeg, fetchHeicExifForPreserve, injectExif } from './exif.js';
import { deleteRecord, deleteOrphan, putCached, getCached, findClosestGeotagged } from './db.js';
import { hasDate } from './dayrange.js';
import { downloadFullFile, overwriteFile, uploadFile, deleteFile, getFileStat } from './pcloud.js';
import { enterPinDropMode, exitPinDropMode, flyToAndPlacePin, addMarker, removeMarker } from './map.js';
import { syncMapphoOnEdit, ensureInPhotos, ensureOrganizeIndex } from './organize.js';
import { isVideo } from './mp4.js';
import { setVideoMetaEntry } from './videometa.js';
import { flushPhotoIndex } from './photoindex.js';
import { viewOpened, viewClosed } from './nav.js';
import { searchLocation } from './geocode.js';
import { log } from './log.js';
import { createStepProgress, createEditQueue, trackSave } from './editqueue.js';

const bar        = document.getElementById('pin-drop-bar');
const hintEl     = document.getElementById('pin-drop-hint');
const saveBtn    = document.getElementById('pin-drop-save');
const cancelBtn  = document.getElementById('pin-drop-cancel');
const searchInput = document.getElementById('pin-drop-search');
const searchBtn   = document.getElementById('pin-drop-search-btn');
const resultsEl   = document.getElementById('pin-drop-results');
const skipExistingLabel = document.getElementById('pin-drop-skip-existing-label');
const skipExistingBox   = document.getElementById('pin-drop-skip-existing');

let _statusFn = null;
export function setGeotagStatusFn(fn) { _statusFn = fn; }

// Drives the app's top progress bar (0–100) while re-uploading an edited
// photo. Optional — falls back to a plain upload with no progress if unset.
let _progressFn = null;
export function setGeotagProgressFn(fn) { _progressFn = fn; }

const { setStep, withUploadProgress, setBulkMode } = createStepProgress(() => _progressFn);

async function doSearch() {
  const q = searchInput.value.trim();
  if (!q) return;
  searchBtn.disabled = true;
  searchBtn.textContent = '⏳';
  resultsEl.innerHTML = '';
  try {
    const results = await searchLocation(q);
    if (!results.length) {
      resultsEl.textContent = 'No results found.';
    } else {
      for (const r of results) {
        const btn = document.createElement('button');
        btn.className = 'pin-drop-result-btn';
        btn.textContent = r.label;
        btn.addEventListener('click', () => {
          flyToAndPlacePin(r.lat, r.lng);
          resultsEl.innerHTML = '';
          searchInput.value = r.label.split(',')[0].trim();
        });
        resultsEl.appendChild(btn);
      }
    }
  } catch (e) {
    resultsEl.textContent = `Error: ${e.message}`;
  } finally {
    searchBtn.disabled = false;
    searchBtn.textContent = '🔍';
  }
}

searchBtn.addEventListener('click', doSearch);
searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });

let mode          = null; // 'single' | 'bulk'
let pendingPhoto  = null;
let pendingPhotos = null;
let pendingLatLng = null;
let onDone        = null;
let saving        = false; // a single-photo save is uploading; the bar can't be closed

function fmtDelta(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60)   return `${s}s`;
  const m = Math.floor(s / 60), ss = s % 60;
  if (m < 60)   return `${m}m ${ss}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export async function startGeotagging(photo, callback) {
  mode          = 'single';
  pendingPhoto  = photo;
  pendingPhotos = null;
  pendingLatLng = null;
  onDone        = callback;

  // Resolve a timestamp to compare with geotagged photos
  const ts = hasDate(photo.ts) ? photo.ts : parseDateFromFilename(photo.name);

  let initialPin = null;
  let hint       = 'Tap map to place pin';

  if (ts) {
    const closest = await findClosestGeotagged(ts);
    if (closest) {
      initialPin = { lat: closest.lat, lng: closest.lng };
      pendingLatLng = initialPin;
      const delta  = fmtDelta(closest.delta);
      const before = ts < closest.ts ? 'before' : 'after';
      hint = `Nearest: ${closest.name} · ${delta} ${before}`;
    }
  }

  hintEl.textContent  = hint;
  saveBtn.disabled    = pendingLatLng === null;
  saveBtn.textContent = '💾 Save';
  bar.style.display   = 'flex';
  document.body.classList.add('action-bar-open');
  viewOpened('pindrop', { close: cancelPinDrop }); // back = Cancel

  enterPinDropMode({
    initialPin,
    onPlace: ({ lat, lng }) => {
      if (saving) return;
      pendingLatLng    = { lat, lng };
      saveBtn.disabled = false;
    },
  });
}

// Places one pin and applies it to every photo in `photos` on save.
// `callback` receives { success, count, failed }.
export async function startBulkGeotagging(photos, callback) {
  mode          = 'bulk';
  pendingPhoto  = null;
  pendingPhotos = photos;
  pendingLatLng = null;
  onDone        = callback;

  const countLabel = `${photos.length} photo${photos.length === 1 ? '' : 's'}`;

  // Suggest a starting pin the same way the single-photo flow does — find
  // the geotagged photo closest in time to the selection's median date, so
  // the map isn't left blank for a batch that's obviously from one outing.
  const validTs = photos
    .map(p => hasDate(p.ts) ? p.ts : parseDateFromFilename(p.name))
    .filter(Boolean)
    .sort((a, b) => a - b);
  const ts = validTs.length ? validTs[Math.floor(validTs.length / 2)] : null;

  let initialPin = null;
  let hint = `Tap map to place pin for ${countLabel}`;

  if (ts) {
    const closest = await findClosestGeotagged(ts);
    if (closest) {
      initialPin = { lat: closest.lat, lng: closest.lng };
      pendingLatLng = initialPin;
      const delta  = fmtDelta(closest.delta);
      const before = ts < closest.ts ? 'before' : 'after';
      hint = `Nearest: ${closest.name} · ${delta} ${before} — pin for ${countLabel}`;
    }
  }

  hintEl.textContent  = hint;
  saveBtn.disabled    = pendingLatLng === null;
  saveBtn.textContent = '💾 Save';
  bar.style.display   = 'flex';
  document.body.classList.add('action-bar-open');

  // Only relevant (and only shown) when the selection actually mixes
  // located and unlocated photos — e.g. "Same day" pulled in photos that
  // were already geotagged alongside ones that weren't. Defaults to
  // checked: safer for a selection built by a helper like that, and a
  // no-op for the common case (a Fix-position selection) where nothing in
  // the list has a location yet anyway.
  const hasExisting = photos.some(p => p.lat != null);
  skipExistingLabel.style.display = hasExisting ? 'flex' : 'none';
  skipExistingBox.checked = true;
  viewOpened('pindrop', { close: cancelPinDrop }); // back = Cancel

  enterPinDropMode({
    initialPin,
    onPlace: ({ lat, lng }) => {
      if (saving) return;
      pendingLatLng    = { lat, lng };
      saveBtn.disabled = false;
    },
  });
}

// Thrown when a photo's fileid no longer resolves on pCloud (2009) — distinct
// from a generic failure so callers know the local record has already been
// purged (see purgeAndThrowStale) and there's nothing left to retry.
class StaleFileError extends Error {
  constructor() {
    super('File no longer exists on pCloud');
    this.staleFile = true;
  }
}

// A cached fileid that 404s is permanently gone — pCloud never reuses ids —
// so unlike a transient network failure, retrying the same photo can never
// help. Remove it from the local cache/map now rather than leaving a dead
// entry that will just fail the exact same way forever.
async function purgeAndThrowStale(fileid) {
  removeMarker(fileid);
  await Promise.all([deleteRecord(fileid), deleteOrphan(fileid)]).catch(() => {});
  log('Geotag', `Purged stale record — fileid ${fileid} no longer exists on pCloud`);
  throw new StaleFileError();
}

// Runs `fn` (a call that touches `fileid` on pCloud) and turns a 2009 "file
// not found" into the stale-purge path above; any other error propagates as-is.
async function withStaleCheck(fileid, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e.pcloudResult === 2009) return purgeAndThrowStale(fileid);
    throw e;
  }
}

// Writes `lat, lng` into one photo (EXIF on pCloud for JPEG/HEIC, cache-only
// for MP4), syncs its Photos copy if any, and updates the local cache/map.
async function applyGeotagToPhoto(photo, lat, lng) {
  const { fileid, name, ts } = photo;
  const realTs = hasDate(ts) ? ts : parseDateFromFilename(name);
  const isHeic = /\.heic$/i.test(name);
  const isMP4  = isVideo(name);

  if (isMP4) {
    // Photos opened from the map don't carry a hash; don't lose the cached one.
    const cached   = await getCached(fileid);
    const hash     = photo.hash ?? cached?.hash ?? null;
    const rotation = photo.rotation ?? cached?.rotation ?? null;
    removeMarker(fileid);
    await deleteOrphan(fileid);
    await putCached({ fileid, name, lat, lng, ts: realTs, hash, rotation });
    addMarker({ fileid, name, lat, lng, ts: realTs, rotation });
    await setVideoMetaEntry(fileid, { lat, lng, ts: realTs });
    return { oldFileid: fileid, newFileid: fileid, newName: name, ts: realTs, lat, lng, rotation };
  }

  await ensureOrganizeIndex(); // before any remote write — see its comment

  if (isHeic) {
    setStep('download');
    log('Geotag', `HEIC → JPEG: fetching original EXIF…`);
    const preserveFrom = await withStaleCheck(fileid, () => fetchHeicExifForPreserve(fileid));

    log('Geotag', `Downloading ${name}…`);
    const heicBuf = await withStaleCheck(fileid, () => downloadFullFile(fileid));

    setStep('process');
    log('Geotag', 'Converting to JPEG…');
    const jpegBuf = await heicToJpeg(heicBuf);

    log('Geotag', `Injecting EXIF (${lat.toFixed(5)}, ${lng.toFixed(5)})…`);
    const jpegWithExif = injectExif(jpegBuf, { lat, lng, ts: realTs, resetOrientation: true, preserveFrom });

    let jpegName = name.replace(/\.heic$/i, '.jpg');
    const { parentfolderid, hash: oldHash } = await getFileStat(fileid);

    setStep('upload');
    log('Geotag', `Uploading ${jpegName}…`);
    const newFileid = await withUploadProgress(onProgress => uploadFile(parentfolderid, jpegName, jpegWithExif, { onProgress, renameIfExists: true }));

    // The upload is renamed if a different x.jpg already sat next to x.heic.
    const { hash: newHash, name: uploadedName } = await getFileStat(newFileid).catch(() => ({}));
    jpegName = uploadedName ?? jpegName;

    log('Geotag', `Removing original HEIC…`);
    removeMarker(fileid); // before deleteFile — same race-condition fix as JPEG path
    await deleteFile(fileid);

    await syncMapphoOnEdit({ oldHash, newFileid, newHash, ts: realTs, newName: jpegName });
    const orgName = await ensureInPhotos({ fileid: newFileid, name: jpegName, ts: realTs, hash: newHash ?? null });
    await deleteRecord(fileid);
    await deleteOrphan(fileid);
    await putCached({ fileid: newFileid, name: orgName ?? jpegName, lat, lng, ts: realTs, hash: newHash ?? null });
    addMarker({ fileid: newFileid, name: orgName ?? jpegName, lat, lng, ts: realTs });
    log('Geotag', `Done — HEIC replaced by ${orgName ?? jpegName} (fileid ${newFileid})`);
    return { oldFileid: fileid, newFileid, newName: orgName ?? jpegName, ts: realTs, lat, lng };
  }

  const { hash: oldHash } = await withStaleCheck(fileid, () => getFileStat(fileid));

  setStep('download');
  log('Geotag', `Downloading ${name}…`);
  const buffer = await withStaleCheck(fileid, () => downloadFullFile(fileid));

  setStep('process');
  log('Geotag', `Injecting GPS ${lat.toFixed(5)}, ${lng.toFixed(5)}…`);
  const modified = injectGPS(buffer, lat, lng);

  // Remove before overwrite: overwriteFile deletes the old file first, so the
  // marker would point to a deleted fileid during the upload + syncMapphoOnEdit
  // round-trips, causing popup opens to hit pCloud 2009 and auto-purge the marker.
  removeMarker(fileid);

  setStep('upload');
  log('Geotag', 'Uploading to pCloud…');
  let newFileid;
  try {
    newFileid = await withUploadProgress(onProgress => overwriteFile(fileid, modified, { onProgress }));
  } catch (e) {
    const cached = await getCached(fileid).catch(() => null);
    if (cached?.lat != null) addMarker(cached); // still where it was
    throw e;
  }

  const { hash: newHash } = await getFileStat(newFileid).catch(() => ({}));
  await syncMapphoOnEdit({ oldHash, newFileid, newHash, ts: realTs });
  const orgName = await ensureInPhotos({ fileid: newFileid, name, ts: realTs, hash: newHash ?? null });

  await deleteRecord(fileid);
  await deleteOrphan(fileid);
  await putCached({ fileid: newFileid, name: orgName ?? name, lat, lng, ts: realTs, hash: newHash ?? null });
  addMarker({ fileid: newFileid, name: orgName ?? name, lat, lng, ts: realTs });
  log('Geotag', `Saved — new fileid ${newFileid}${orgName ? ` → organized as ${orgName}` : ''}`);
  return { oldFileid: fileid, newFileid, newName: orgName ?? name, ts: realTs, lat, lng };
}

saveBtn.addEventListener('click', async () => {
  if (!pendingLatLng) return;
  const { lat, lng } = pendingLatLng;

  if (mode === 'bulk') {
    const all = pendingPhotos;
    const cb  = onDone;
    const skipExisting = skipExistingLabel.style.display !== 'none' && skipExistingBox.checked;
    const list = skipExisting ? all.filter(p => p.lat == null) : all;
    const skipped = all.length - list.length;
    finish();
    if (!list.length) {
      _statusFn?.(`📍 All ${skipped} photo${skipped === 1 ? '' : 's'} already had a location — nothing to do.`);
      cb?.({ success: false, count: 0, failed: 0, skipped });
      return;
    }
    enqueueBulkGeotag(list, lat, lng, cb, skipped);
    return;
  }

  if (!pendingPhoto) return;
  saving              = true;
  saveBtn.disabled    = true;
  cancelBtn.disabled  = true;
  saveBtn.textContent = '⏳ Saving…';
  try {
    const r = await trackSave(applyGeotagToPhoto(pendingPhoto, lat, lng));
    finish();
    flushPhotoIndex();
    onDone?.({ success: true, ...r });
  } catch (e) {
    log('Geotag error', e.message);
    // A stale photo's record is already purged (see applyGeotagToPhoto) —
    // nothing to retry, so close instead of re-enabling Save on a dead photo.
    if (e.staleFile) { finish(); onDone?.({ success: false, stale: true }); return; }
    saving              = false;
    cancelBtn.disabled  = false;
    hintEl.textContent  = `Error: ${e.message}`;
    saveBtn.disabled    = false;
    saveBtn.textContent = '💾 Save';
  }
});

function cancelPinDrop() {
  if (saving) { _statusFn?.('📍 Still saving — one moment…', 3000); return; }
  const wasBulk = mode === 'bulk';
  const cb = onDone;
  finish();
  cb?.(wasBulk ? { success: false, count: 0, failed: 0 } : { success: false });
}
cancelBtn.addEventListener('click', cancelPinDrop);

function finish() {
  saving = false;
  cancelBtn.disabled = false;
  exitPinDropMode();
  bar.style.display = 'none';
  document.body.classList.remove('action-bar-open');
  resultsEl.innerHTML = '';
  searchInput.value   = '';
  skipExistingLabel.style.display = 'none';
  mode          = null;
  pendingPhoto  = null;
  pendingPhotos = null;
  pendingLatLng = null;
  // The completion callback decides what shows next (reopen the grid,
  // resume the slideshow) — don't also re-show a hidden parent popup here.
  viewClosed('pindrop', { restoreParent: false });
}

// A second bulk geotag started while one's already running joins this queue
// instead of racing it as a second, competing run — see editqueue.js for why.
const geotagQueue = createEditQueue({
  storageKey: 'mappho_pending_bulk_geotag',
  resumeLabel: 'bulk geotag',
  notificationTitle: 'Mappho — geotagging',
  icon: '📍',
  verb: () => 'Placing',
  pastVerb: () => 'Placed',
  apply: (photo, { lat, lng }) => applyGeotagToPhoto(photo, lat, lng),
  skipNoteFn: skipped => skipped > 0 ? ` (${skipped} already located, skipped)` : '',
  // Pre-refactor builds persisted a bare { lat, lng, fileids } — no
  // "params" field at all, unlike this engine's { params, fileids }.
  legacyToParams: raw => ('params' in raw) ? null : { lat: raw.lat, lng: raw.lng },
  statusFn: () => _statusFn,
  progressFn: () => _progressFn,
  bulkModeCtl: { setBulkMode },
  // Drops any fileid that got a location some other way since the batch was
  // persisted — resuming a geotag on an already-located photo would be wrong.
  resumeReconstruct: async fileid => {
    const cached = await getCached(fileid);
    return (cached && cached.lat == null)
      ? { fileid: cached.fileid, name: cached.name, ts: cached.ts, hash: cached.hash ?? null }
      : null;
  },
});

export function enqueueBulkGeotag(list, lat, lng, cb, skipped = 0) {
  geotagQueue.enqueue(list, { lat, lng }, cb, skipped);
}

export function checkPendingBulkGeotagResume(cb) {
  return geotagQueue.checkPendingResume(cb);
}
