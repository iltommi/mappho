import { fetchThumbSrc, deleteFile, downloadFullFile, getFileStat, getPublicLink, bufToBase64 } from './pcloud.js';
import { isVideo } from './mp4.js';
import { openLazySlideshow, setHandoffHandler, isShareCancel, confirmVideoShare, SMALL_VIDEO_THRESHOLD } from './slideshow.js';
import { startBulkGeotagging } from './geotag.js';
import { deleteRecord, deleteOrphan } from './db.js';
import { hasDate } from './dayrange.js';
import { flushPhotoIndex } from './photoindex.js';
import { showStatus } from './status.js';
import { removeMarker } from './map.js';
import { removeVideoMetaEntry } from './videometa.js';
import { removeOrganizedEntry } from './organize.js';
import { removeIgnoredEntry } from './ignoremeta.js';
import { viewOpened, viewClosed, restoreTop } from './nav.js';
import { log } from './log.js';
import { Share } from '@capacitor/share';
import { Filesystem, Directory } from '@capacitor/filesystem';

const el         = document.getElementById('grid-view');
const closeBtn   = document.getElementById('grid-close');
const countEl    = document.getElementById('grid-count');
const selectBtn  = document.getElementById('grid-select-btn');
const track      = document.getElementById('grid-track');
const sentinel   = document.getElementById('grid-sentinel');
const scrollEl   = document.getElementById('grid-scroll');
const bulkBar    = document.getElementById('grid-bulk-bar');
const bulkCountEl  = document.getElementById('grid-bulk-count');
const bulkGeotagBtn   = document.getElementById('grid-bulk-geotag');
const sameDayBtn      = document.getElementById('grid-sameday-btn');
const bulkFixDateBtn  = document.getElementById('grid-bulk-fixdate');
const bulkShareBtn    = document.getElementById('grid-bulk-share');
const bulkIgnoreBtn   = document.getElementById('grid-bulk-ignore');
const bulkDeleteBtn   = document.getElementById('grid-bulk-delete');
const bulkCancelBtn   = document.getElementById('grid-bulk-cancel');
const scrubberEl = document.getElementById('grid-scrubber');
const scrubThumb = document.getElementById('grid-scrubber-thumb');
const scrubLabel = document.getElementById('grid-scrub-label');

// ── Scroll scrubber ───────────────────────────────────────────────────────────

let scrubHideTimer = null;
let scrubDragging  = false;

function positionScrubber() {
  scrubberEl.style.top    = scrollEl.offsetTop + 'px';
  scrubberEl.style.height = scrollEl.offsetHeight + 'px';
}

function updateScrubber() {
  const sh = scrollEl.scrollHeight, ch = scrollEl.clientHeight;
  if (sh <= ch + 2) { scrubberEl.classList.remove('scrub-visible'); return; }
  const trackH = scrubberEl.clientHeight;
  const thumbH = Math.max(32, (ch / sh) * trackH);
  const thumbTop = (scrollEl.scrollTop / (sh - ch)) * (trackH - thumbH);
  scrubThumb.style.height = thumbH + 'px';
  scrubThumb.style.top    = thumbTop + 'px';
  if (!scrubDragging) {
    scrubberEl.classList.add('scrub-visible');
    clearTimeout(scrubHideTimer);
    scrubHideTimer = setTimeout(() => { if (!scrubDragging) scrubberEl.classList.remove('scrub-visible'); }, 1500);
  }
}

const monthYearFmt = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric' });

// Month/year of the loaded item at scrub fraction `frac` (0 = top, 1 = bottom).
// Tiles are uniform and fill row-by-row top to bottom, so the scroll fraction
// maps linearly onto the loaded `items` array — precise enough for a "which
// month am I in" hint without any per-tile geometry. Undated photos (orphans
// carrying the UNDATED_TS sentinel, or no ts) sort to the end and read as such.
function scrubDateLabel(frac) {
  if (!items.length) return '';
  const idx = Math.min(items.length - 1, Math.max(0, Math.round(frac * (items.length - 1))));
  const ts = items[idx]?.ts;
  if (!hasDate(ts)) return 'No date';
  return monthYearFmt.format(new Date(ts));
}

// Centres the date bubble on the thumb and fills in the date for the position.
function updateScrubLabel(thumbTop, thumbH, frac) {
  scrubLabel.textContent = scrubDateLabel(frac);
  scrubLabel.style.top = (thumbTop + thumbH / 2) + 'px';
}

{
  let dragStartY = 0, dragStartThumbTop = 0;

  scrubberEl.addEventListener('pointerdown', e => {
    e.preventDefault();
    scrubDragging = true;
    scrubberEl.classList.add('scrub-dragging', 'scrub-visible');
    clearTimeout(scrubHideTimer);
    scrubberEl.setPointerCapture(e.pointerId);
    const thumbH = parseFloat(scrubThumb.style.height) || 32;
    const thumbTop = parseFloat(scrubThumb.style.top) || 0;
    const clickY  = e.clientY - scrubberEl.getBoundingClientRect().top;
    // Jump to clicked position if outside the thumb
    if (clickY < thumbTop || clickY > thumbTop + thumbH) {
      const newTop = Math.max(0, Math.min(scrubberEl.clientHeight - thumbH, clickY - thumbH / 2));
      scrubThumb.style.top = newTop + 'px';
      scrollEl.scrollTop = (newTop / (scrubberEl.clientHeight - thumbH)) * (scrollEl.scrollHeight - scrollEl.clientHeight);
      dragStartThumbTop = newTop;
    } else {
      dragStartThumbTop = thumbTop;
    }
    dragStartY = e.clientY;
    const denom = scrubberEl.clientHeight - thumbH;
    updateScrubLabel(dragStartThumbTop, thumbH, denom > 0 ? dragStartThumbTop / denom : 0);
  });

  scrubberEl.addEventListener('pointermove', e => {
    if (!scrubDragging) return;
    const thumbH = parseFloat(scrubThumb.style.height) || 32;
    const denom = scrubberEl.clientHeight - thumbH;
    const newTop = Math.max(0, Math.min(denom, dragStartThumbTop + e.clientY - dragStartY));
    scrubThumb.style.top  = newTop + 'px';
    scrollEl.scrollTop    = (newTop / denom) * (scrollEl.scrollHeight - scrollEl.clientHeight);
    updateScrubLabel(newTop, thumbH, denom > 0 ? newTop / denom : 0);
  });

  scrubberEl.addEventListener('pointerup', () => {
    scrubDragging = false;
    scrubberEl.classList.remove('scrub-dragging');
    scrubHideTimer = setTimeout(() => scrubberEl.classList.remove('scrub-visible'), 1500);
  });

  scrubberEl.addEventListener('pointercancel', () => {
    scrubDragging = false;
    scrubberEl.classList.remove('scrub-dragging', 'scrub-visible');
  });
}

scrollEl.addEventListener('scroll', updateScrubber, { passive: true });

let bulkFixDateHandler = null;
export function setBulkFixDateHandler(fn) { bulkFixDateHandler = fn; }

// Icon/title customizable the same way slideshow.js's setIgnoreHandler is —
// openIgnoredGrid reuses this same button/handler slot for bulk "Restore".
let bulkIgnoreHandler = null;
export function setBulkIgnoreHandler(fn, { icon = '🚫', title = 'Ignore' } = {}) {
  bulkIgnoreHandler = fn;
  bulkIgnoreBtn.textContent = icon;
  bulkIgnoreBtn.title = title;
  bulkIgnoreBtn.setAttribute('aria-label', title);
}

// After a bulk action: bring the grid back via `reopen` when one is wired,
// otherwise hand the screen back to whatever opened the grid (restoreTop).
// A reopen that resolves to exactly false found nothing left to show (the
// list emptied out), so the parent gets restored in that case too.
function reopenOrRestore(reopen) {
  if (!reopen) { restoreTop(); return; }
  Promise.resolve(reopen()).then(opened => { if (opened === false) restoreTop(); });
}

// Called after a bulk geotag, date fix or delete, to refresh the Settings
// counters. Mirrors slideshow.js's setAfterDeleteCallback.
let afterBulkEditCb = null;
export function setAfterBulkEditCallback(fn) { afterBulkEditCb = fn; }

const PAGE_SIZE  = 60;
const THUMB_SIZE = '256x256';

// ── Pinch-to-zoom column count ──────────────────────────────────────────────
// Tile size is driven by a CSS var (--grid-min, see #grid-track/.grid-tile in
// style.css) instead of a hardcoded minmax(). What's persisted is a
// resolution-independent target column count, not a raw px size, so the same
// preference makes sense again after a rotation or on a different device —
// applyZoom() re-derives the actual px size from the current container width
// every time. MIN_TILE_PX/MAX_TILE_PX are the real "not ridiculously
// small/large" guarantee; MIN_COLS/MAX_COLS just bound the pinch gesture
// itself.
const MIN_TILE_PX  = 70;
const MAX_TILE_PX  = 220;
const GRID_GAP     = 2; // must match #grid-track's CSS gap
const MIN_COLS     = 2;
const MAX_COLS     = 10;
const ZOOM_KEY     = 'mappho-grid-zoom-cols';

function loadZoomCols() {
  const saved = parseFloat(localStorage.getItem(ZOOM_KEY));
  return Number.isFinite(saved) ? Math.min(MAX_COLS, Math.max(MIN_COLS, saved)) : 4;
}

let zoomCols = loadZoomCols();
let lastMinPx = null;

// Skips the write when the computed value hasn't actually changed — the
// ResizeObserver below can fire for incidental size fluctuations (mobile
// browser chrome hiding/showing during a scroll gesture, not anything the
// user asked to resize), and re-writing the same custom property value on
// every one of those needlessly adds to whatever's already touching layout
// during that scroll.
function applyZoom() {
  const width = scrollEl.clientWidth;
  if (!width) return;
  const rawMinPx = (width - (zoomCols - 1) * GRID_GAP) / zoomCols;
  const minPx = Math.min(MAX_TILE_PX, Math.max(MIN_TILE_PX, rawMinPx));
  if (minPx === lastMinPx) return;
  lastMinPx = minPx;
  track.style.setProperty('--grid-min', minPx + 'px');
}

new ResizeObserver(applyZoom).observe(scrollEl);

let pinchActive = false;
let pinchStartDist = 0, pinchStartCols = 4;

scrollEl.addEventListener('touchstart', e => {
  if (e.touches.length !== 2) return;
  pinchActive     = true;
  pinchStartCols  = zoomCols;
  const [t0, t1]  = e.touches;
  pinchStartDist  = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
}, { passive: true });

scrollEl.addEventListener('touchmove', e => {
  if (!pinchActive || e.touches.length < 2) return;
  e.preventDefault(); // stop the browser's own page-zoom gesture
  const [t0, t1] = e.touches;
  const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
  if (!pinchStartDist) return;
  const cols = pinchStartCols / (dist / pinchStartDist);
  zoomCols = Math.min(MAX_COLS, Math.max(MIN_COLS, cols));
  applyZoom();
}, { passive: false });

function endPinch() {
  if (!pinchActive) return;
  pinchActive = false;
  localStorage.setItem(ZOOM_KEY, String(zoomCols));
}
scrollEl.addEventListener('touchend', e => { if (e.touches.length < 2) endPinch(); });
scrollEl.addEventListener('touchcancel', endPinch);

let items        = [];
let fetchPageFn  = null;
let total        = null;
let offset       = 0;
let done         = false;
let loadingPage  = false;
let reopenFn     = null;
let gridTitle    = '';
let sameDayFetch = null; // (anchorPhotos: Photo[]) => Promise<Photo[]> — set per-open via openGrid()'s options

function updateCount() {
  const counts = total != null ? `${items.length} / ${total}` : `${items.length}+`;
  countEl.textContent = gridTitle ? `${gridTitle} · ${counts}` : counts;
}

let pageObserver  = null;
let thumbObserver = null;

let selectMode = false;
const selected = new Set(); // indices into `items`

// `restoreParent: false` is for closes that hand the screen to something
// other than the view that opened this grid — a map handoff (bulk geotag)
// or a scheduled reopen of the grid itself — where re-showing a hidden
// parent popup would be wrong or would just flash before being covered.
function close({ restoreParent = true } = {}) {
  el.classList.remove('open');
  track.innerHTML = '';
  items        = [];
  fetchPageFn  = null;
  reopenFn     = null;
  gridTitle    = '';
  sameDayFetch = null;
  pageObserver?.disconnect();
  thumbObserver?.disconnect();
  exitSelectMode();
  clearTimeout(scrubHideTimer);
  scrubberEl.classList.remove('scrub-visible', 'scrub-dragging');
  viewClosed('grid', { restoreParent });
}
closeBtn.addEventListener('click', () => close());

// The grid stays open under the slideshow (z-index 3500 vs 4000), so a plain
// dismissal just reveals it. Flows that need the map take it down for real.
setHandoffHandler(() => { if (el.classList.contains('open')) close({ restoreParent: false }); });

function tileAt(index) {
  return track.children[index] ?? null;
}

// Keeps a currently-open grid in sync after a single-photo edit made from
// the slideshow on top of it (geotag/fix-date/fix-time/photo-edit) — every
// edit gives the photo a new fileid (pCloud has no true in-place overwrite),
// so without this the tile would keep pointing at a now-deleted fileid: a
// stale thumbnail for photo-edit (pixels actually changed), and a 2009 on
// any later bulk-select for all of them. No-op if this grid isn't currently
// showing that photo. `thumbSrc`, when given, is drawn immediately instead
// of waiting on a re-fetch — geotag/date fixes don't change pixels, so only
// photo-edit needs to pass one.
export function updateGridItem(oldFileid, patch, thumbSrc) {
  const idx = items.findIndex(it => it.fileid === oldFileid);
  if (idx === -1) return;
  items[idx] = { ...items[idx], ...patch };
  const tile = tileAt(idx);
  if (!tile) return;
  tile._item = items[idx];
  if (thumbSrc) tile._img.src = thumbSrc;
}

// Drops a photo deleted or ignored from the slideshow on top of this grid.
export function removeGridItem(fileid) {
  const idx = items.findIndex(it => it.fileid === fileid);
  if (idx !== -1) dropTile(tileAt(idx), idx);
}

function updateBulkBar() {
  // Just the count, not "N selected" — the bar is tight on space once every
  // action button (including Ignore) is shown.
  bulkCountEl.textContent  = `${selected.size}`;
  bulkGeotagBtn.disabled   = selected.size === 0;
  bulkFixDateBtn.disabled  = selected.size === 0;
  bulkShareBtn.disabled    = selected.size === 0;
  bulkIgnoreBtn.disabled   = selected.size === 0;
  bulkDeleteBtn.disabled   = selected.size === 0;
  sameDayBtn.disabled      = selected.size === 0; // needs at least one selected photo to read a date from
}

function setSelectMode(on) {
  selectMode = on;
  selectBtn.classList.toggle('active', on);
  selectBtn.textContent = on ? '✕ Cancel select' : '☑ Select';
  bulkBar.style.display = on ? 'flex' : 'none';
  sameDayBtn.style.display = (on && sameDayFetch) ? '' : 'none';
  bulkIgnoreBtn.style.display = (on && bulkIgnoreHandler) ? '' : 'none';
  // The header's ✕ closes the whole grid — confusingly similar to "Cancel
  // select" right next to it once select mode is active, so hide it and let
  // Cancel select be the only way back out of that mode.
  closeBtn.style.display = on ? 'none' : '';
  el.classList.toggle('select-mode', on);
  positionScrubber();
  if (!on) {
    for (const idx of selected) tileAt(idx)?.classList.remove('selected');
    selected.clear();
    resetBulkDeleteBtn();
  }
  updateBulkBar();
}

function exitSelectMode() { setSelectMode(false); }

selectBtn.addEventListener('click', () => setSelectMode(!selectMode));
bulkCancelBtn.addEventListener('click', () => exitSelectMode());

// Editing a photo replaces its fileid on pCloud (no true in-place overwrite —
// see pcloud.js/overwriteFile), so if the same photo were ever selected twice
// its first edit would invalidate the second entry mid-batch, producing a
// pCloud 2009 "file not found" that looks like a random failure. Cheap
// insurance regardless of how a duplicate could get into `items`.
function dedupeByFileid(photos) {
  const seen = new Set();
  return photos.filter(p => (seen.has(p.fileid) ? false : (seen.add(p.fileid), true)));
}

bulkGeotagBtn.addEventListener('click', () => {
  if (!selected.size) return;
  const photos = dedupeByFileid([...selected].sort((a, b) => a - b).map(idx => items[idx]));
  const reopen = reopenFn;
  close({ restoreParent: false });
  startBulkGeotagging(photos, ({ success, count, failed }) => {
    if (success) { log('Bulk geotag', `tagged ${count}${failed ? `, ${failed} failed` : ''}`); afterBulkEditCb?.(); }
    reopenOrRestore(reopen);
  });
});

// Marks every one of `photos` as selected without disturbing the current
// view — tiles already loaded are just flagged selected in place; any not
// yet loaded (not on an already-fetched page) are appended to the end and
// then flagged too. Used by "Same day" to extend the existing selection to
// the calendar day(s) it covers, instead of replacing the tile view.
//
// Appending falls outside the normal offset-based page sequence, so further
// lazy-loading is disabled afterward (`done = true`) to avoid the next
// scroll-triggered fetch skipping or duplicating photos around that seam.
function selectMatching(photos) {
  const existingIds = new Set(items.map(it => it.fileid));
  const toAppend = photos.filter(p => !existingIds.has(p.fileid));
  if (toAppend.length) {
    const frag = document.createDocumentFragment();
    toAppend.forEach(item => frag.appendChild(makeTile(item)));
    track.appendChild(frag);
    items.push(...toAppend);
    total = items.length;
    done  = true;
    updateCount();
  }
  const matchIds = new Set(photos.map(p => p.fileid));
  items.forEach((it, idx) => {
    if (!matchIds.has(it.fileid)) return;
    selected.add(idx);
    tileAt(idx)?.classList.add('selected');
  });
  updateBulkBar();
  updateScrubber();
}

// Every currently-selected photo is an anchor — sameDayFetch resolves the
// (possibly several) distinct calendar days among them and returns the
// union of matching photos across all of those days.
sameDayBtn.addEventListener('click', async () => {
  if (!selected.size || !sameDayFetch) return;
  const anchors = [...selected].map(i => items[i]);
  sameDayBtn.disabled = true;
  const origLabel = sameDayBtn.textContent;
  sameDayBtn.textContent = '…';
  let dayPhotos = [];
  try {
    dayPhotos = await sameDayFetch(anchors);
  } catch (e) {
    log('Same-day fetch error', e.message);
  }
  sameDayBtn.textContent = origLabel;
  if (!dayPhotos.length) { sameDayBtn.disabled = !selected.size; return; }
  selectMatching(dayPhotos);
});

bulkFixDateBtn.addEventListener('click', () => {
  if (!selected.size || !bulkFixDateHandler) return;
  const photos = dedupeByFileid([...selected].sort((a, b) => a - b).map(idx => items[idx]));
  const reopen = reopenFn;
  close({ restoreParent: false });
  bulkFixDateHandler(photos, ({ success, count, failed }) => {
    if (success) { log('Bulk fix date', `dated ${count}${failed ? `, ${failed} failed` : ''}`); afterBulkEditCb?.(); }
    reopenOrRestore(reopen);
  });
});

bulkIgnoreBtn.addEventListener('click', () => {
  if (!selected.size || !bulkIgnoreHandler) return;
  const photos = dedupeByFileid([...selected].sort((a, b) => a - b).map(idx => items[idx]));
  const reopen = reopenFn;
  close({ restoreParent: false });
  bulkIgnoreHandler(photos, ({ success, count, failed }) => {
    if (success) log('Bulk ignore', `${count} photo${count === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}`);
    reopenOrRestore(reopen);
  });
});

bulkShareBtn.addEventListener('click', async () => {
  if (!selected.size) return;
  const all = [...selected].sort((a, b) => a - b).map(idx => items[idx]);

  bulkShareBtn.disabled = true;
  bulkShareBtn.textContent = '⏳';
  const writtenPaths = [];
  const fileUris = [];
  const publicLinks = [];
  let missed = 0;
  try {
    for (let i = 0; i < all.length; i++) {
      const item = all[i];
      bulkShareBtn.textContent = `⏳ ${i + 1}/${all.length}`;

      if (isVideo(item.name)) {
        const meta = await getFileStat(item.fileid);
        const size = meta.size ?? 0;
        if (size > 0 && size <= SMALL_VIDEO_THRESHOLD) {
          const buf = await downloadFullFile(item.fileid);
          const b64 = bufToBase64(buf);
          const ext = item.name.split('.').pop().toLowerCase();
          const path = `${item.fileid}.${ext}`;
          const written = await Filesystem.writeFile({ path, data: b64, directory: Directory.Cache });
          writtenPaths.push(path);
          fileUris.push(written.uri);
        } else {
          const sizeMB = Math.round(size / (1024 * 1024));
          bulkShareBtn.disabled = false;
          const confirmed = await confirmVideoShare(sizeMB);
          bulkShareBtn.disabled = true;
          if (confirmed) {
            const link = await getPublicLink(item.fileid);
            publicLinks.push(`${item.name}: ${link}`);
          }
        }
      } else {
        const src = await fetchThumbSrc(item.fileid, '2048x2048');
        if (!src) { log('Bulk share', `${item.name}: thumb fetch returned null`); missed++; continue; }
        const b64 = src.slice(src.indexOf(',') + 1);
        const path = `${item.fileid}_${item.name.replace(/\.heic$/i, '.jpg')}`;
        const written = await Filesystem.writeFile({ path, data: b64, directory: Directory.Cache });
        writtenPaths.push(path);
        fileUris.push(written.uri);
      }
    }

    if (missed) showStatus(`⚠️ ${missed} photo${missed === 1 ? '' : 's'} could not be loaded and won't be shared.`, 6000);
    if (fileUris.length || publicLinks.length) {
      const sharePayload = { dialogTitle: `Share ${all.length} item${all.length > 1 ? 's' : ''}` };
      if (fileUris.length) sharePayload.files = fileUris;
      if (publicLinks.length) sharePayload.text = publicLinks.join('\n');
      await Share.share(sharePayload);
    }
  } catch (e) {
    if (!isShareCancel(e)) {
      log('Bulk share error', e.message ?? String(e));
      showStatus(`❌ Share failed: ${e.message ?? e}`);
    }
  } finally {
    for (const path of writtenPaths) Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => {});
    bulkShareBtn.disabled    = false;
    bulkShareBtn.textContent = '📤';
    bulkShareBtn.title       = 'Share';
  }
});

let bulkDeleteConfirmTimer   = null;
let bulkDeleteConfirmPending = false;

function resetBulkDeleteBtn() {
  clearTimeout(bulkDeleteConfirmTimer);
  bulkDeleteConfirmPending = false;
  bulkDeleteBtn.textContent = '🗑';
  bulkDeleteBtn.title = 'Delete';
  bulkDeleteBtn.classList.remove('confirm');
}

bulkDeleteBtn.addEventListener('click', async () => {
  if (!selected.size) return;

  if (!bulkDeleteConfirmPending) {
    bulkDeleteConfirmPending = true;
    bulkDeleteBtn.textContent = '⚠️';
    bulkDeleteBtn.title = `Confirm delete (${selected.size})?`;
    bulkDeleteBtn.classList.add('confirm');
    bulkDeleteConfirmTimer = setTimeout(resetBulkDeleteBtn, 3000);
    return;
  }
  clearTimeout(bulkDeleteConfirmTimer);

  const photos = [...selected].sort((a, b) => a - b).map(idx => items[idx]);
  const reopen = reopenFn;
  bulkDeleteBtn.disabled = true;
  bulkDeleteBtn.textContent = '⏳';

  let ok = 0, failed = 0;
  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    bulkDeleteBtn.textContent = `⏳ ${i + 1}/${photos.length}`;
    try {
      await deleteFile(photo.fileid);
      await Promise.all([deleteRecord(photo.fileid), deleteOrphan(photo.fileid), removeVideoMetaEntry(photo.fileid), removeOrganizedEntry(photo.fileid), removeIgnoredEntry(photo.fileid)]);
      removeMarker(photo.fileid);
      ok++;
    } catch (e) {
      failed++;
      log('Bulk delete error', `${photo.name}: ${e.message}`);
    }
  }

  resetBulkDeleteBtn();
  // When a reopen is scheduled the grid comes right back — restoring a
  // hidden parent popup in between would only flash it.
  close({ restoreParent: false });
  log('Bulk delete', `deleted ${ok}${failed ? `, ${failed} failed` : ''}`);
  showStatus(failed ? `🗑 Deleted ${ok}/${photos.length} — ${failed} failed` : `🗑 Deleted ${ok} photo${ok === 1 ? '' : 's'}`);
  flushPhotoIndex();
  afterBulkEditCb?.();
  reopenOrRestore(reopen);
});

const THUMB_RETRY_DELAYS = [500, 1500, 4000]; // ms — fetchThumbSrc returns null (not a throw) on transient failures

function purgeStaleFile(tile) {
  const { fileid } = tile._item;
  const idx = tileIndex(tile);
  if (idx === -1) return;
  dropTile(tile, idx);
  removeMarker(fileid);
  Promise.all([deleteRecord(fileid), deleteOrphan(fileid)]).catch(() => {});
  log('Purged stale file', fileid);
}

function dropTile(tile, idx) {
  // Shift down selection indices for items after the removed tile.
  const shifted = new Set();
  for (const i of selected) {
    if (i < idx) shifted.add(i);
    else if (i > idx) shifted.add(i - 1);
  }
  selected.clear();
  for (const i of shifted) selected.add(i);
  items.splice(idx, 1);
  tile.remove();
  if (total != null) total--;
  // The row leaves the underlying list too, so everything after it shifts
  // down by one — without this the next page fetch would skip an item.
  offset = Math.max(0, offset - 1);
  updateCount();
  updateBulkBar();
}

async function loadThumb(tile, attempt = 0) {
  const { fileid, rotation } = tile._item;
  let got2009 = false;
  try {
    const src = await fetchThumbSrc(fileid, THUMB_SIZE, rotation ?? 0);
    if (src) { tile._img.src = src; tile._img.classList.add('loaded'); return; }
  } catch (e) {
    // Don't purge on the first 2009 — CDN may not have propagated a freshly
    // uploaded file yet.  Retry on the same schedule as transient null failures
    // and only purge if the file is still missing after all attempts.
    if (e.pcloudResult === 2009) got2009 = true;
  }
  if (attempt < THUMB_RETRY_DELAYS.length) {
    setTimeout(() => loadThumb(tile, attempt + 1), THUMB_RETRY_DELAYS[attempt]);
  } else if (got2009) {
    purgeStaleFile(tile);
  }
}

function toggleTileSelected(tile, index) {
  if (selected.has(index)) { selected.delete(index); tile.classList.remove('selected'); }
  else                     { selected.add(index);    tile.classList.add('selected'); }
  updateBulkBar();
}

// Index is derived at event time, not captured at creation: purgeStaleFile
// splices `items`, which would leave every later tile's captured index stale
// (wrong slideshow start, wrong photo selected/deleted in select mode).
function tileIndex(tile) {
  return [...track.children].indexOf(tile);
}

function makeTile(item) {
  const tile = document.createElement('div');
  tile.className = 'grid-tile';
  const check = document.createElement('span');
  check.className = 'grid-tile-check';
  tile.appendChild(check);
  const img = document.createElement('img');
  tile.appendChild(img);
  if (isVideo(item.name)) {
    const badge = document.createElement('span');
    badge.className = 'grid-play-badge';
    badge.textContent = '▶';
    tile.appendChild(badge);
  }
  tile._item = item;
  tile._img  = img;
  let pressTimer = null, didLongPress = false, pressOrigin = null;
  tile.addEventListener('pointerdown', e => {
    if (pinchActive) return; // a second finger landing on a tile during a pinch shouldn't start a long-press
    didLongPress = false;
    pressOrigin = { x: e.clientX, y: e.clientY };
    pressTimer = setTimeout(() => {
      didLongPress = true;
      pressTimer = null;
      const idx = tileIndex(tile);
      if (idx === -1) return;
      if (!selectMode) setSelectMode(true);
      toggleTileSelected(tile, idx);
    }, 500);
  });
  const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
  tile.addEventListener('pointermove', e => {
    if (!pressTimer || !pressOrigin) return;
    if (Math.hypot(e.clientX - pressOrigin.x, e.clientY - pressOrigin.y) > 10) cancelPress();
  });
  tile.addEventListener('pointerup', cancelPress);
  tile.addEventListener('pointercancel', cancelPress);

  tile.addEventListener('click', () => {
    if (pinchActive || didLongPress) { didLongPress = false; return; }
    const idx = tileIndex(tile);
    if (idx === -1) return;
    if (selectMode) { toggleTileSelected(tile, idx); return; }
    openLazySlideshow(fetchPageFn, total, { startIndex: idx, seedItems: items });
  });
  thumbObserver.observe(tile);
  return tile;
}

async function loadNextPage() {
  if (done || loadingPage || !fetchPageFn) return;
  loadingPage = true;
  const fetcher = fetchPageFn;
  try {
    const rows = await fetcher(offset, PAGE_SIZE);
    if (fetchPageFn !== fetcher) return; // closed or reopened meanwhile
    offset += rows.length;
    if (rows.length < PAGE_SIZE) done = true;
    // Removing a photo steps the offset back, which for a list that doesn't
    // itself shrink returns one we already have.
    const have = new Set(items.map(it => it.fileid));
    const page = rows.filter(p => !have.has(p.fileid));
    items.push(...page);
    const frag = document.createDocumentFragment();
    page.forEach(item => frag.appendChild(makeTile(item)));
    track.appendChild(frag);
    updateCount();
  } finally {
    if (fetchPageFn === fetcher) loadingPage = false;
    updateScrubber();
  }
}

// Belt-and-suspenders alongside pageObserver below: some WebView builds miss
// (or badly delay) an IntersectionObserver callback on the sentinel once the
// grid's own CSS custom property (--grid-min, from the pinch-zoom handling
// above) gets rewritten mid-scroll by its ResizeObserver — the resulting
// layout churn can apparently starve the sentinel's own callback on lower-
// end devices, which reads as "scrolling to the bottom does nothing" even
// though the underlying pagination logic (loadNextPage/offset/done) is
// fine. A plain scroll-position check doesn't depend on that machinery at
// all, so it keeps paging even if the observer-based path stalls.
scrollEl.addEventListener('scroll', () => {
  if (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 600) loadNextPage();
}, { passive: true });

// `reopen`, if given, is called after a bulk action completes (success or
// cancel) to refresh and reopen the grid with fresh data — the underlying
// list (e.g. "no location") shrinks once photos get geotagged.
export async function openGrid(fetchPage, totalCount, { reopen = null, title = '', sameDayFetch: sdf = null } = {}) {
  fetchPageFn  = fetchPage;
  total        = totalCount ?? null;
  reopenFn     = reopen;
  gridTitle    = title;
  sameDayFetch = sdf;
  items        = [];
  offset       = 0;
  done         = false;
  loadingPage  = false;
  track.innerHTML = '';
  updateCount();
  setSelectMode(false);

  thumbObserver = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (e.isIntersecting) { loadThumb(e.target); thumbObserver.unobserve(e.target); }
    }
  }, { root: scrollEl, rootMargin: '200px' });

  pageObserver = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) loadNextPage();
  }, { root: scrollEl, rootMargin: '400px' });
  pageObserver.observe(sentinel);

  scrollEl.scrollTop = 0;
  el.classList.add('open');
  // Back closes select mode first (matching the header ✕ being hidden while
  // selecting), then the grid itself. No restore: the grid stays visible
  // underneath the slideshow, so there's nothing to re-show.
  viewOpened('grid', { close: () => { if (selectMode) exitSelectMode(); else close(); } });
  positionScrubber();
  await loadNextPage();
}
