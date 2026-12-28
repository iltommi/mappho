import { fetchThumbSrc, getFileFolderName, deleteFile, downloadFullFile, getFileStat, getPublicLink, bufToBase64 } from './pcloud.js';
import { deleteRecord, deleteOrphan, getCached } from './db.js';
import { hasDate } from './dayrange.js';
import { showStatus } from './status.js';
import { getFacesForHash, getFacesPeople, getFaceRegions, getPeoplePresent } from './faces.js';
import { isFlagged, toggleFlag } from './flags.js';
import { removeVideoMetaEntry } from './videometa.js';
import { removeOrganizedEntry } from './organize.js';
import { removeIgnoredEntry } from './ignoremeta.js';
import { removeMarker } from './map.js';
import { openLightbox, swapLightboxImage, closeLightbox, setSwipeHandler as setLightboxSwipeHandler } from './lightbox.js';
import { showExif } from './exif.js';
import { isVideo } from './mp4.js';
import { openVideoPlayer, swapVideoPlayerSrc, closeVideoPlayer, setSwipeHandler as setVideoPlayerSwipeHandler } from './videoplayer.js';
import { openFilterAt } from './filter.js';
import { viewOpened, viewClosed } from './nav.js';
import { log } from './log.js';
import { Share } from '@capacitor/share';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { SystemBars, SystemBarType } from '@capacitor/core';

const VIDEO_PLACEHOLDER = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 3">' +
  '<rect width="4" height="3" fill="#1a1a2e"/>' +
  '<polygon points="1.4,0.6 2.8,1.5 1.4,2.4" fill="#94a3b8"/>' +
  '</svg>'
)}`;

const el        = document.getElementById('slideshow');
const trackEl   = document.getElementById('ss-track');
const curImg    = document.getElementById('ss-img');
const prevImg   = document.getElementById('ss-img-prev');
const nextImg   = document.getElementById('ss-img-next');
const loadingEl = document.getElementById('ss-loading');
const counterEl = document.getElementById('ss-counter');
const captionEl = document.getElementById('ss-caption');
const prevBtn   = document.getElementById('ss-prev');
const nextBtn   = document.getElementById('ss-next');
const closeBtn  = document.getElementById('ss-close');
const playBadge   = document.getElementById('ss-play-badge');
const geotagBtn   = document.getElementById('ss-geotag-btn');
const fixDateBtn  = document.getElementById('ss-fixdate-btn');
const fixTimeBtn  = document.getElementById('ss-fixtime-btn');
const editBtn     = document.getElementById('ss-edit-btn');
const ignoreBtn   = document.getElementById('ss-ignore-btn');
const exifBtn     = document.getElementById('ss-exif-btn');
const filterBtn   = document.getElementById('ss-filter-btn');
const flagBtn     = document.getElementById('ss-flag-btn');
const shareBtn    = document.getElementById('ss-share-btn');
const deleteBtn   = document.getElementById('ss-delete-btn');
const wrap        = document.getElementById('ss-img-wrap');
const facesBtn     = document.getElementById('ss-faces-btn');
const facesOverlay = document.getElementById('ss-faces-overlay');

let geotagHandler    = null;
let fixDateHandler   = null;
let fixTimeHandler   = null;
let ignoreHandler    = null;
let editHandler      = null;
let afterDeleteCb    = null;
export function setGeotagHandler(fn)       { geotagHandler = fn; }
export function setFixDateHandler(fn)      { fixDateHandler = fn; }
export function setFixTimeHandler(fn)      { fixTimeHandler = fn; }
// The ignore slot doubles as "restore" in the ignored-photos view; callers can
// override the icon/title, and the defaults reset it for every other flow.
export function setIgnoreHandler(fn, { icon = '🚫', title = 'Ignore' } = {}) {
  ignoreHandler = fn;
  ignoreBtn.textContent = icon;
  ignoreBtn.title = title;
  ignoreBtn.setAttribute('aria-label', title);
}
export function setEditHandler(fn)         { editHandler = fn; }
export function setAfterDeleteCallback(fn) { afterDeleteCb = fn; }

let photos  = [];
let current = 0;
let reqId   = 0;
const imgCache = new Map();

let lazyFetch   = null;
let lazyOffset  = 0;
let lazyTotal   = null;
let lazyDone    = false;
let lazyPending = false;

const PAGE_SIZE  = 30;
const LOAD_AHEAD = 8;
const MAX_CACHE  = 50;

function resetLazy() {
  lazyFetch = null; lazyOffset = 0; lazyTotal = null; lazyDone = false; lazyPending = false;
}

// Call whenever an already-fetched photo is removed from the underlying store
// (ignore/delete/purge): later rows shift down by one, so without adjusting
// lazyOffset the next page fetch would skip a photo.
function noteLazyRemoval() {
  if (lazyTotal != null) lazyTotal = Math.max(0, lazyTotal - 1);
  if (lazyFetch) lazyOffset = Math.max(0, lazyOffset - 1);
}

// ── Image zoom / pan state ────────────────────────────────────────────────────

let imgScale = 1;
let imgTx    = 0;
let imgTy    = 0;

function applyImgTransform(animate) {
  curImg.style.transition = animate ? 'transform 0.22s ease-out' : 'none';
  curImg.style.transform  = (imgScale === 1 && imgTx === 0 && imgTy === 0)
    ? '' : `translate(${imgTx}px, ${imgTy}px) scale(${imgScale})`;
  // Face boxes only map onto the untransformed image; hide while zoomed/panned.
  if (imgScale !== 1 || imgTx !== 0 || imgTy !== 0) facesOverlay.style.display = 'none';
  else if (facesMode && (_facesRegions.length || _facesPeopleNames.length)) renderFacesOverlay();
}

// ── Faces overlay ─────────────────────────────────────────────────────────────

let facesMode     = false; // user toggled the 👥 button; sticky across navigation
let _facesRegions = [];    // normalised, positioned regions for the current photo — empty for videos (no box coordinates)
let _facesPeopleNames = []; // resolved names for whoever's present, photo or video — drives the 👥 count and (for videos) the name-list overlay
let _facesReq     = 0;

function hideFacesOverlay() {
  facesOverlay.style.display = 'none';
  facesOverlay.innerHTML = '';
}

// photo.hash isn't always populated on the object handed to the slideshow
// (e.g. map-marker-triggered items) — fall back to the cache record.
async function resolvePhotoHash(photo) {
  if (photo.hash != null) return photo.hash;
  return (await getCached(photo.fileid))?.hash ?? null;
}

let _flagReq = 0;

// Shows/hides the 🚩 button and reflects the current photo's flagged state.
// Called on every slide change.
async function refreshFlagState() {
  const photo = photos[current];
  const req = ++_flagReq;
  flagBtn.classList.remove('active');
  if (!photo || isVideo(photo.name)) { flagBtn.style.display = 'none'; return; }
  flagBtn.style.display = '';
  const hash = await resolvePhotoHash(photo);
  if (req !== _flagReq || hash == null) return;
  const flagged = await isFlagged(hash);
  if (req !== _flagReq) return;
  flagBtn.classList.toggle('active', flagged);
}

// Resolves the faces entry for the current photo/video and shows/hides the
// 👥 button. Called on every slide change. Videos only ever carry presence
// (regions: [{person}], no area — there's no single frame to place a box on),
// so _facesRegions stays empty for them; _facesPeopleNames is what actually
// drives the button/count/overlay for both kinds.
async function refreshFacesState() {
  const photo = photos[current];
  const req = ++_facesReq;
  _facesRegions = [];
  _facesPeopleNames = [];
  facesBtn.style.display = 'none';
  hideFacesOverlay();
  updateCounter();
  if (!photo) return;
  const hash = await resolvePhotoHash(photo);
  if (req !== _facesReq || hash == null) return;
  const entry = await getFacesForHash(hash);
  if (req !== _facesReq) return;
  const peopleIds = getPeoplePresent(entry);
  if (!peopleIds.length) return;
  _facesRegions = getFaceRegions(entry);
  const peopleMap = getFacesPeople();
  _facesPeopleNames = peopleIds.map(id => peopleMap[id] ?? `#${id}`);
  facesBtn.style.display = '';
  updateCounter(); // append the 👥 count next to the date
  if (facesMode) renderFacesOverlay();
}

const FACE_LABEL_GAP = 3; // px — minimum clearance enforced between labels

// Dispatches to whichever overlay applies to the current item: positioned
// boxes for a photo (_facesRegions), a plain name list for a video
// (_facesPeopleNames only — there's no per-face coordinate to draw a box
// with, since the tool only reports presence for video, not a bounding box
// on any single frame).
function renderFacesOverlay() {
  facesOverlay.innerHTML = '';
  if (!facesMode) { facesOverlay.style.display = 'none'; return; }
  if (_facesRegions.length) renderFaceBoxes();
  else if (_facesPeopleNames.length) renderFaceNameList();
  else facesOverlay.style.display = 'none';
}

// Draws rectangles + name labels over the current image. Regions come from
// getFaceRegions() in normalised [0,1] units with cx/cy at the region centre
// (MWG semantics); they are scaled onto the displayed thumbnail and positioned
// in pane coordinates so they ride along during swipe animations.
//
// Labels are positioned in two passes: first every box/label is created and
// appended (so the browser lays out each label's natural width for its text),
// then each label is placed near its box and nudged downward past any
// already-placed label it would otherwise overlap — a label can end up
// several faces below its box in a dense cluster, but never on top of another
// name. Only label-vs-label overlap is resolved; a label sitting over a
// neighbouring face's box is fine.
function renderFaceBoxes() {
  if (imgScale !== 1 || imgTx !== 0 || imgTy !== 0) { facesOverlay.style.display = 'none'; return; }
  if (curImg.style.display === 'none' || !curImg.naturalWidth) { facesOverlay.style.display = 'none'; return; }
  const imgRect  = curImg.getBoundingClientRect();
  const paneRect = facesOverlay.parentElement.getBoundingClientRect();
  if (!imgRect.width || !imgRect.height) { facesOverlay.style.display = 'none'; return; }
  const ox = imgRect.left - paneRect.left;
  const oy = imgRect.top  - paneRect.top;
  const people = getFacesPeople();

  const labels = []; // { el, boxTop, boxLeft }
  for (const r of _facesRegions) {
    const boxTop  = oy + (r.cy - r.h / 2) * imgRect.height;
    const boxLeft = ox + (r.cx - r.w / 2) * imgRect.width;
    const box = document.createElement('div');
    box.className = 'ss-face-box';
    box.style.cssText = `left:${boxLeft}px;top:${boxTop}px;width:${r.w * imgRect.width}px;height:${r.h * imgRect.height}px`;
    facesOverlay.appendChild(box);

    const label = document.createElement('span');
    label.className = 'ss-face-label';
    label.textContent = people[String(r.person)] ?? `#${r.person}`;
    facesOverlay.appendChild(label);
    labels.push({ el: label, boxTop, boxLeft });
  }

  const placed = [];
  for (const { el, boxTop, boxLeft } of labels) {
    const w = el.offsetWidth, h = el.offsetHeight;
    let left = Math.max(ox, Math.min(boxLeft - 2, ox + imgRect.width - w));
    let top  = boxTop > h + 4 ? boxTop - h - 2 : boxTop + 2; // above the box when there's room, else inside it

    let moved = true, guard = 0;
    while (moved && guard++ < 60) {
      moved = false;
      for (const p of placed) {
        const overlaps = left < p.left + p.width + FACE_LABEL_GAP && left + w + FACE_LABEL_GAP > p.left
          && top < p.top + p.height + FACE_LABEL_GAP && top + h + FACE_LABEL_GAP > p.top;
        if (overlaps) { top = p.top + p.height + FACE_LABEL_GAP; moved = true; }
      }
    }

    el.style.left = `${left}px`;
    el.style.top  = `${top}px`;
    placed.push({ left, top, width: w, height: h });
  }

  // Explicit 'block': the stylesheet default is display:none, so clearing the
  // inline style would hide the overlay again.
  facesOverlay.style.display = 'block';
}

// Simple stacked name list, anchored to the video thumbnail's corner —
// no per-face coordinates to work with, so none of renderFaceBoxes' box/
// label-collision logic applies here.
function renderFaceNameList() {
  if (curImg.style.display === 'none' || !curImg.naturalWidth) { facesOverlay.style.display = 'none'; return; }
  const imgRect  = curImg.getBoundingClientRect();
  const paneRect = facesOverlay.parentElement.getBoundingClientRect();
  if (!imgRect.width || !imgRect.height) { facesOverlay.style.display = 'none'; return; }

  const panel = document.createElement('div');
  panel.className = 'ss-face-namelist';
  panel.style.left = `${imgRect.left - paneRect.left + 8}px`;
  panel.style.top  = `${imgRect.top  - paneRect.top  + 8}px`;
  for (const name of _facesPeopleNames) {
    const row = document.createElement('div');
    row.className = 'ss-face-namelist-row';
    row.textContent = `👤 ${name}`;
    panel.appendChild(row);
  }
  facesOverlay.appendChild(panel);
  facesOverlay.style.display = 'block';
}

facesBtn.addEventListener('click', () => {
  facesMode = !facesMode;
  facesBtn.classList.toggle('active', facesMode);
  renderFacesOverlay();
});

// Boxes/name-list need the image's final layout — (re)draw once the thumb has loaded.
curImg.addEventListener('load', () => {
  if (facesMode && (_facesRegions.length || _facesPeopleNames.length)) requestAnimationFrame(renderFacesOverlay);
});

function resetImgZoom(animate) {
  imgScale = 1; imgTx = 0; imgTy = 0;
  applyImgTransform(animate);
}

// Keep image inside the viewport when zoomed — no blank gutters.
function clampPan() {
  if (imgScale <= 1) { imgTx = 0; imgTy = 0; applyImgTransform(true); return; }
  const r  = curImg.getBoundingClientRect();
  const wr = wrap.getBoundingClientRect();
  // r.width / r.height are the visual (scaled) dimensions.
  // max allowed pan in each axis so the image edge never goes past the wrap edge:
  const mxh = Math.max(0, (r.width  - wr.width)  / 2);
  const mxv = Math.max(0, (r.height - wr.height) / 2);
  imgTx = Math.max(-mxh, Math.min(mxh, imgTx));
  imgTy = Math.max(-mxv, Math.min(mxv, imgTy));
  applyImgTransform(true);
}

// ── Track helpers ─────────────────────────────────────────────────────────────

function centerTrack(animate) {
  trackEl.style.transition = animate
    ? 'transform 0.28s cubic-bezier(0.25,0.46,0.45,0.94)'
    : 'none';
  trackEl.style.transform = `translateX(${-wrap.clientWidth}px)`;
}

// ── Close ─────────────────────────────────────────────────────────────────────

// Covers the Android status bar for the duration of the slideshow, giving
// the photo the full screen — restored on close. No-ops harmlessly on web
// (SystemBars' web implementation is a stub), so no platform check needed.
function setStatusBarHidden(hidden) {
  (hidden ? SystemBars.hide : SystemBars.show)({ bar: SystemBarType.StatusBar }).catch(() => {});
}

// Called when the slideshow closes to hand the screen to a flow that needs the
// map visible (geotag pin drop, date filter), so grid.js can take down a grid
// that's still open underneath. Registered once, not per open, so it also
// applies to a slideshow resumed after an earlier edit.
let handoffHandler = null;
export function setHandoffHandler(fn) { handoffHandler = fn; }

export function isSlideshowOpen() { return el.classList.contains('open'); }

function close({ handoff = false } = {}) {
  setStatusBarHidden(false);
  el.classList.remove('open');
  playBadge.style.display  = 'none';
  geotagBtn.style.display  = 'none';
  fixDateBtn.style.display = 'none';
  fixTimeBtn.style.display = 'none';
  editBtn.style.display    = 'none';
  ignoreBtn.style.display  = 'none';
  filterBtn.style.display  = 'none';
  facesMode = false;
  facesBtn.classList.remove('active');
  facesBtn.style.display = 'none';
  _facesRegions = [];
  _facesPeopleNames = [];
  _facesReq++;
  hideFacesOverlay();
  flagBtn.classList.remove('active');
  flagBtn.style.display = 'none';
  _flagReq++;
  photos = [];
  imgCache.clear();
  resetLazy();
  resetImgZoom(false);
  centerTrack(false);
  resetDeleteBtn();
  if (handoff) handoffHandler?.();
  // On handoff the screen goes to the pin-drop/fix-date flow, not back to
  // whatever opened the slideshow — don't re-show a hidden parent popup.
  viewClosed('slideshow', { restoreParent: !handoff });
}

geotagBtn.addEventListener('click', () => {
  const photo = photos[current];
  if (!photo || !geotagHandler) return;
  snapshotForResume();
  close({ handoff: true });
  geotagHandler(photo);
});

fixDateBtn.addEventListener('click', () => {
  const photo = photos[current];
  if (!photo || !fixDateHandler) return;
  snapshotForResume();
  close();
  fixDateHandler(photo);
});

fixTimeBtn.addEventListener('click', () => {
  const photo = photos[current];
  if (!photo || !fixTimeHandler) return;
  snapshotForResume();
  close();
  fixTimeHandler(photo);
});

editBtn.addEventListener('click', () => {
  const photo = photos[current];
  if (!photo || !editHandler) return;
  const thumbSrc = curImg.src || '';
  editHandler(photo, thumbSrc);
});

ignoreBtn.addEventListener('click', async () => {
  const photo = photos[current];
  if (!photo || !ignoreHandler) return;

  ignoreBtn.disabled = true;
  photos.splice(current, 1);
  noteLazyRemoval();

  if (!photos.length) {
    ignoreBtn.disabled = false;
    close();
    runIgnore(photo);
    return;
  }
  if (current >= photos.length) current = photos.length - 1;
  ignoreBtn.disabled = false;
  go(current);
  runIgnore(photo);
});

function runIgnore(photo) {
  ignoreHandler(photo).catch(e => {
    log('ignore error', e.message);
    showStatus(`❌ ${ignoreBtn.title} failed: ${e.message}`);
  });
}

exifBtn.addEventListener('click', () => {
  const photo = photos[current];
  if (photo) showExif(photo.fileid, photo.name);
});

filterBtn.addEventListener('click', () => {
  const photo = photos[current];
  if (!photo?.ts) return;
  const ts = photo.ts;
  // The filter panel lives on the map, so this needs the map fully visible —
  // same handoff as geotag, tearing down a parent grid if there is one.
  close({ handoff: true });
  openFilterAt(ts);
});

flagBtn.addEventListener('click', async () => {
  const photo = photos[current];
  if (!photo) return;
  const hash = await resolvePhotoHash(photo);
  if (hash == null) return;
  const flagged = await toggleFlag({ hash, name: photo.name });
  if (photos[current]?.fileid !== photo.fileid) return; // navigated away mid-toggle
  flagBtn.classList.toggle('active', flagged);
});

closeBtn.addEventListener('click', () => close());

// ── Share ─────────────────────────────────────────────────────────────────────

export const SMALL_VIDEO_THRESHOLD = 50 * 1024 * 1024; // 50 MB — download & share directly below this

// Dismissing the share sheet rejects too; that isn't a failure.
export function isShareCancel(e) {
  return e?.name === 'AbortError' || /cancel/i.test(e?.message ?? '');
}

export function confirmVideoShare(sizeMB) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.75);z-index:9999;display:flex;align-items:center;justify-content:center;padding:24px';
    // No parent restore: the share flow that awaits this answer continues
    // over the still-visible grid/slideshow either way.
    const done = ok => { overlay.remove(); viewClosed('dialog', { restoreParent: false }); resolve(ok); };
    viewOpened('dialog', { close: () => done(false) }); // back = Cancel
    const box = document.createElement('div');
    box.style.cssText = 'background:#1e293b;border-radius:14px;padding:24px;max-width:300px;width:100%;color:#f1f5f9;display:flex;flex-direction:column;gap:14px';
    const msg = document.createElement('p');
    msg.style.cssText = 'margin:0;text-align:center;line-height:1.4';
    msg.innerHTML = `This video is <strong>${sizeMB} MB</strong> — too large to download. Share a public pCloud link instead?`;
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px';
    const yes = document.createElement('button');
    yes.textContent = '🔗 Share link';
    yes.style.cssText = 'flex:1;padding:12px;border-radius:8px;background:#3b82f6;color:#fff;border:none;font-size:1rem;cursor:pointer';
    const no = document.createElement('button');
    no.textContent = 'Cancel';
    no.style.cssText = 'flex:1;padding:12px;border-radius:8px;background:#334155;color:#f1f5f9;border:none;font-size:1rem;cursor:pointer';
    yes.addEventListener('click', () => done(true));
    no.addEventListener('click', () => done(false));
    btnRow.append(yes, no);
    box.append(msg, btnRow);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
  });
}

shareBtn.addEventListener('click', async () => {
  const photo = photos[current];
  if (!photo) return;
  shareBtn.disabled = true;
  const origText = shareBtn.textContent;
  try {
    if (isVideo(photo.name)) {
      shareBtn.textContent = '⏳';
      const meta = await getFileStat(photo.fileid);
      const size = meta.size ?? 0;
      if (size > 0 && size <= SMALL_VIDEO_THRESHOLD) {
        const buf = await downloadFullFile(photo.fileid);
        const b64 = bufToBase64(buf);
        const ext = photo.name.split('.').pop().toLowerCase();
        const tmpName = `${photo.fileid}.${ext}`;
        const written = await Filesystem.writeFile({ path: tmpName, data: b64, directory: Directory.Cache });
        try {
          await Share.share({ files: [written.uri], dialogTitle: 'Share video' });
        } finally {
          Filesystem.deleteFile({ path: tmpName, directory: Directory.Cache }).catch(() => {});
        }
      } else {
        const sizeMB = Math.round(size / (1024 * 1024));
        shareBtn.disabled = false;
        const confirmed = await confirmVideoShare(sizeMB);
        if (!confirmed) return;
        shareBtn.disabled = true;
        shareBtn.textContent = '⏳';
        const link = await getPublicLink(photo.fileid);
        await Share.share({ url: link, dialogTitle: 'Share video link' });
      }
    } else {
      const shareName = photo.name.replace(/\.heic$/i, '.jpg');
      const src = await fetchThumbSrc(photo.fileid, '2048x2048');
      if (!src) throw new Error('could not load the photo');
      const b64 = src.slice(src.indexOf(',') + 1);
      const written = await Filesystem.writeFile({ path: shareName, data: b64, directory: Directory.Cache });
      log('share', `temp file: ${written.uri}`);
      try {
        await Share.share({ files: [written.uri], dialogTitle: 'Share photo' });
      } finally {
        Filesystem.deleteFile({ path: shareName, directory: Directory.Cache }).catch(() => {});
      }
    }
  } catch (e) {
    if (!isShareCancel(e)) {
      log('share error', e.message ?? String(e));
      showStatus(`❌ Share failed: ${e.message ?? e}`);
    }
  } finally {
    shareBtn.disabled = false;
    shareBtn.textContent = origText;
  }
});

// ── Delete ────────────────────────────────────────────────────────────────────

let _deleteConfirmTimer = null;
let _deleteConfirmPending = false;
let _deleting = false;

function resetDeleteBtn() {
  clearTimeout(_deleteConfirmTimer);
  _deleteConfirmPending = false;
  deleteBtn.textContent = '🗑';
  deleteBtn.title = 'Delete';
  deleteBtn.classList.remove('confirm');
  deleteBtn.disabled = false;
}

deleteBtn.addEventListener('click', async () => {
  if (!_deleteConfirmPending) {
    _deleteConfirmPending = true;
    deleteBtn.textContent = '⚠️';
    deleteBtn.title = 'Confirm delete?';
    deleteBtn.classList.add('confirm');
    _deleteConfirmTimer = setTimeout(resetDeleteBtn, 3000);
    return;
  }
  clearTimeout(_deleteConfirmTimer);

  const photo = photos[current];
  if (!photo) { resetDeleteBtn(); return; }

  const list = photos;
  _deleting = true;
  deleteBtn.disabled = true;
  deleteBtn.textContent = '⏳';
  deleteBtn.title = 'Deleting…';
  try {
    await deleteFile(photo.fileid);
    await Promise.all([deleteRecord(photo.fileid), deleteOrphan(photo.fileid), removeVideoMetaEntry(photo.fileid), removeOrganizedEntry(photo.fileid), removeIgnoredEntry(photo.fileid)]);
    removeMarker(photo.fileid);
    imgCache.delete(photo.fileid);
    afterDeleteCb?.(photo.fileid);

    // The user may have swiped on, or closed the slideshow, in the meantime.
    _deleting = false;
    if (photos === list) await dropPhoto(photo);
  } catch (e) {
    log('Delete error', `${photo.name}: ${e.message}`);
    showStatus(`❌ Delete failed: ${e.message}`);
  } finally {
    _deleting = false;
    resetDeleteBtn();
  }
});

// ── Keyboard ──────────────────────────────────────────────────────────────────

document.addEventListener('keydown', e => {
  if (!el.classList.contains('open')) return;
  if (e.key === 'ArrowLeft')  navigate(-1);
  if (e.key === 'ArrowRight') navigate(1);
  if (e.key === 'Escape')     close();
});

prevBtn.addEventListener('click', () => navigate(-1));
nextBtn.addEventListener('click', () => navigate(1));

// Track whether the pointer actually went down on curImg.
// A synthesized click from a lightbox tap never sets this, so it won't
// accidentally reopen the lightbox.
let _imgPtrDown = false;
curImg.addEventListener('pointerdown', () => { _imgPtrDown = true; });
curImg.addEventListener('pointerup',   () => { setTimeout(() => { _imgPtrDown = false; }, 0); });
curImg.addEventListener('pointercancel', () => { _imgPtrDown = false; });

curImg.addEventListener('click', () => {
  if (!_imgPtrDown) return;
  const photo = photos[current];
  if (!photo || imgScale !== 1) return;
  if (isVideo(photo.name)) openVideoPlayer(photo.fileid, photo.name);
  else                      openLightbox(photo.fileid, photo.name);
});

// ── Touch ─────────────────────────────────────────────────────────────────────

let touchStartX = 0, touchDelta = 0, dragging = false;
let panning = false, panStartX = 0, panStartY = 0, panStartTx = 0, panStartTy = 0;
let pinching = false;
let pinchNatCx = 0, pinchNatCy = 0, pinchDx = 0, pinchDy = 0;
let pinchStartDist = 0, pinchStartScale = 0;
let lastTap = 0;
let busy    = false;

wrap.addEventListener('touchstart', e => {
  if (busy) return;

  if (e.touches.length === 2) {
    // Pinch start — cancel any in-progress swipe or pan
    dragging = false;
    panning  = false;

    // The image hasn't loaded yet (still showing the loading spinner) — its
    // rect is zero-sized, which would make the pinch math center on (0,0)
    // instead of the actual pinch point. Just ignore the gesture until it's there.
    if (curImg.style.display === 'none') return;

    pinching = true;
    trackEl.style.transition = 'none';
    curImg.style.transition  = 'none';

    const t0 = e.touches[0], t1 = e.touches[1];
    const mx = (t0.clientX + t1.clientX) / 2;
    const my = (t0.clientY + t1.clientY) / 2;
    pinchStartDist  = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    pinchStartScale = imgScale;

    // Natural center: element center in screen space before the JS transform.
    // visual_center = natCenter + (imgTx, imgTy), so natCenter = visual_center - (imgTx, imgTy).
    const rect  = curImg.getBoundingClientRect();
    pinchNatCx  = rect.left + rect.width  / 2 - imgTx;
    pinchNatCy  = rect.top  + rect.height / 2 - imgTy;

    // Image-space offset of the pinch midpoint from the natural center.
    // This point must remain under the midpoint throughout the gesture.
    pinchDx = (mx - (pinchNatCx + imgTx)) / imgScale;
    pinchDy = (my - (pinchNatCy + imgTy)) / imgScale;

  } else if (e.touches.length === 1 && !pinching) {
    if (imgScale > 1) {
      // Pan the zoomed image
      panning    = true;
      panStartX  = e.touches[0].clientX;
      panStartY  = e.touches[0].clientY;
      panStartTx = imgTx;
      panStartTy = imgTy;
    } else {
      // Swipe to navigate
      touchStartX = e.touches[0].clientX;
      touchDelta  = 0;
      dragging    = true;
      trackEl.style.transition = 'none';
    }
  }
}, { passive: true });

wrap.addEventListener('touchmove', e => {
  if (pinching && e.touches.length >= 2) {
    e.preventDefault(); // stop browser from doing its own zoom

    const t0   = e.touches[0], t1 = e.touches[1];
    const mx   = (t0.clientX + t1.clientX) / 2;
    const my   = (t0.clientY + t1.clientY) / 2;
    const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    const s    = Math.max(1, Math.min(5, pinchStartScale * dist / pinchStartDist));

    // Keep the pinch midpoint fixed: solve for (imgTx, imgTy) such that
    //   natCenter + (imgTx, imgTy) + imageOffset * s  =  (mx, my)
    imgScale = s;
    imgTx    = mx - pinchNatCx - pinchDx * s;
    imgTy    = my - pinchNatCy - pinchDy * s;
    applyImgTransform(false);

  } else if (panning && e.touches.length === 1) {
    imgTx = panStartTx + e.touches[0].clientX - panStartX;
    imgTy = panStartTy + e.touches[0].clientY - panStartY;
    applyImgTransform(false);

  } else if (dragging && e.touches.length === 1) {
    touchDelta = e.touches[0].clientX - touchStartX;
    trackEl.style.transform = `translateX(${-wrap.clientWidth + touchDelta}px)`;
  }
}, { passive: false });

wrap.addEventListener('touchend', e => {
  // Double-tap: zoom in 2.5× around tap point, or reset if already zoomed
  if (!pinching && e.changedTouches.length === 1 && e.touches.length === 0) {
    const now = Date.now();
    if (now - lastTap < 280) {
      if (imgScale > 1) {
        resetImgZoom(true);
      } else {
        const t    = e.changedTouches[0];
        const rect = curImg.getBoundingClientRect();
        const natCx = rect.left + rect.width  / 2 - imgTx;
        const natCy = rect.top  + rect.height / 2 - imgTy;
        const s     = 2.5;
        const dx    = (t.clientX - (natCx + imgTx)) / imgScale;
        const dy    = (t.clientY - (natCy + imgTy)) / imgScale;
        imgScale    = s;
        imgTx       = t.clientX - natCx - dx * s;
        imgTy       = t.clientY - natCy - dy * s;
        applyImgTransform(true);
        setTimeout(clampPan, 230);
      }
    }
    lastTap = now;
  }

  if (e.touches.length < 2 && pinching) {
    pinching = false;
    if (imgScale < 1.05) resetImgZoom(true);
    else                 setTimeout(clampPan, 0);
  }

  if (e.touches.length === 0 && panning) {
    panning = false;
    clampPan();
  }

  if (e.touches.length === 0 && dragging) {
    dragging = false;
    if (Math.abs(touchDelta) > 50 && imgScale <= 1) {
      navigate(touchDelta < 0 ? 1 : -1);
    } else if (imgScale <= 1) {
      centerTrack(true);
    }
  }
});

// ── Navigation ────────────────────────────────────────────────────────────────

async function navigate(dir) {
  if (busy || !photos.length) return;
  busy = true;
  dragging = false;

  const w = wrap.clientWidth;
  trackEl.style.transition = 'transform 0.28s cubic-bezier(0.25,0.46,0.45,0.94)';
  trackEl.style.transform  = `translateX(${dir > 0 ? -2 * w : 0}px)`;

  await new Promise(r => setTimeout(r, 280));

  current = ((current + dir) % photos.length + photos.length) % photos.length;
  const id = ++reqId;

  updateCaption();
  resetImgZoom(false);

  const srcPane = dir > 0 ? nextImg : prevImg;
  if (srcPane.src && srcPane.src !== window.location.href) {
    curImg.src           = srcPane.src;
    curImg.style.display = 'block';
    loadingEl.style.display = 'none';
  } else {
    curImg.style.display    = 'none';
    loadingEl.textContent   = 'Loading…';
    loadingEl.style.display = '';
  }

  trackEl.style.transition = 'none';
  trackEl.style.transform  = `translateX(${-w}px)`;

  busy = false;

  if (!curImg.style.display || curImg.style.display === 'none') {
    const photo = photos[current];
    let src;
    try {
      src = await fetchCached(photo.fileid, photo.name, photo.rotation);
    } catch (e) {
      if (e.pcloudResult === 2009) { await purgeAndAdvance(photo); return; }
      throw e;
    }
    if (id !== reqId) return;
    if (src) { loadingEl.style.display = 'none'; curImg.src = src; curImg.style.display = 'block'; }
    else loadingEl.textContent = '⚠️ Could not load — swipe to retry';
  }

  loadSidePanes();
  maybeLoadMore();
}

// Advances current/photos the same way navigate() does, but skips all of
// its 3-pane track/transform choreography (the 280ms slide transition, side
// pane pre-fetch, ...) — the fullscreen views render their own full-viewport
// content and don't need any of that, and that machinery is exactly what
// made an earlier version of fullscreen swipe visibly flash the slideshow
// view underneath on every swipe (close the fullscreen view, sit through
// navigate()'s animation with the slideshow now exposed, reopen). Still
// calls updateCaption() so the underlying slideshow (counter, buttons, face
// state, ...) is correct whenever the user eventually closes back to it.
function peekPhoto(dir) {
  if (!photos.length) return null;
  current = ((current + dir) % photos.length + photos.length) % photos.length;
  updateCaption();
  return photos[current];
}

// Swiping inside the lightbox calls this (via the setter below) instead of
// the lightbox knowing about the photo list itself — it just detects a
// qualifying gesture and hands off the direction. Same type (another photo)
// swaps the lightbox's content in place, staying open the whole time; a
// different type (video) closes it and opens the video player instead,
// since there's no in-place equivalent across two different overlays.
function navigateFullscreenFromLightbox(dir) {
  const photo = peekPhoto(dir);
  if (!photo) return;
  if (isVideo(photo.name)) { closeLightbox(); openVideoPlayer(photo.fileid, photo.name); }
  else swapLightboxImage(photo.fileid, photo.name);
}
// Mirror image of the above, swiping inside the video player.
function navigateFullscreenFromVideoPlayer(dir) {
  const photo = peekPhoto(dir);
  if (!photo) return;
  if (isVideo(photo.name)) swapVideoPlayerSrc(photo.fileid, photo.name);
  else { closeVideoPlayer(); openLightbox(photo.fileid, photo.name); }
}
setLightboxSwipeHandler(dir => navigateFullscreenFromLightbox(dir));
setVideoPlayerSwipeHandler(dir => navigateFullscreenFromVideoPlayer(dir));

// ── Cache / preload ───────────────────────────────────────────────────────────

async function fetchCached(fileid, name = '', rotation = 0) {
  if (imgCache.has(fileid)) return imgCache.get(fileid);
  let src;
  if (isVideo(name)) {
    src = (await fetchThumbSrc(fileid, '512x512', rotation)) ?? VIDEO_PLACEHOLDER;
  } else {
    src = await fetchThumbSrc(fileid, '512x512');
  }
  // Don't cache failures — revisiting the slide retries the fetch instead of
  // pinning a permanently blank pane.
  if (src) {
    imgCache.set(fileid, src);
    if (imgCache.size > MAX_CACHE) imgCache.delete(imgCache.keys().next().value);
  }
  return src;
}

// Remove a photo whose pCloud file no longer exists: purge from DB, splice
// from the in-memory list, then re-enter at the same position (or close).
async function purgeAndAdvance(photo) {
  const { fileid } = photo;
  imgCache.delete(fileid);
  removeMarker(fileid);
  Promise.all([deleteRecord(fileid), deleteOrphan(fileid)]).catch(() => {});
  log('Purged stale file from slideshow', fileid);
  await dropPhoto(photo);
}

// Takes a photo out of the list. If it's the one on screen its successor is
// shown; otherwise the current slide stays put.
async function dropPhoto({ fileid }) {
  const index = photos.findIndex(p => p.fileid === fileid);
  if (index === -1) return;
  const wasCurrent = index === current;
  photos.splice(index, 1);
  noteLazyRemoval();
  if (!photos.length) { close(); return; }
  if (index < current) current--;
  if (wasCurrent) await go(Math.min(index, photos.length - 1));
  else { updateCounter(); loadSidePanes(); }
}

function loadSidePanes() {
  const pIdx = (current - 1 + photos.length) % photos.length;
  const nIdx = (current + 1) % photos.length;
  prevImg.src = '';
  nextImg.src = '';
  if (photos[pIdx]) fetchCached(photos[pIdx].fileid, photos[pIdx].name, photos[pIdx].rotation).then(s => { if (s) prevImg.src = s; }).catch(() => {});
  if (photos[nIdx]) fetchCached(photos[nIdx].fileid, photos[nIdx].name, photos[nIdx].rotation).then(s => { if (s) nextImg.src = s; }).catch(() => {});
}

// ── Counter / caption ─────────────────────────────────────────────────────────

// Fixed DD/MM/YYYY HH:MM, 24h — matches filter.js's range display rather
// than varying with locale (en-US would otherwise give M/D/YYYY, AM/PM).
function fmtDateTime(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function updateCounter() {
  const total = lazyTotal != null
    ? lazyTotal
    : lazyDone ? photos.length : `${photos.length}+`;
  const { ts, lat } = photos[current];
  const dated = hasDate(ts);
  const dateStr = dated ? fmtDateTime(ts) : '';
  filterBtn.style.display = dated ? '' : 'none';
  const metaStr = [lat != null ? '📍' : '', _facesPeopleNames.length ? `👥 ${_facesPeopleNames.length}` : '']
    .filter(Boolean).join(' ');
  const parts = [`${current + 1} / ${total}`, dateStr, metaStr].filter(Boolean);
  counterEl.textContent = parts.join(' · ');
  const single = total === 1;
  prevBtn.style.display = single ? 'none' : '';
  nextBtn.style.display = single ? 'none' : '';
}

function updateCaption() {
  if (!_deleting) resetDeleteBtn(); // a pending confirmation was for the previous photo
  const { name, fileid } = photos[current];
  updateCounter();

  const buildCaption = folder => folder ? `${folder} / ${name}` : name;

  captionEl.textContent = buildCaption('');
  geotagBtn.style.display   = geotagHandler ? '' : 'none';
  fixDateBtn.style.display  = fixDateHandler ? '' : 'none';
  fixTimeBtn.style.display  = fixTimeHandler ? '' : 'none';
  ignoreBtn.style.display   = ignoreHandler ? '' : 'none';
  playBadge.style.display   = isVideo(name) ? '' : 'none';
  exifBtn.style.display  = isVideo(name) ? 'none' : '';
  editBtn.style.display  = (editHandler && !isVideo(name) && !/\.heic$/i.test(name)) ? '' : 'none';
  shareBtn.style.display = '';
  refreshFacesState().catch(() => {});
  refreshFlagState().catch(() => {});

  if (!isVideo(name)) {
    let folderName = '';
    const refresh = () => {
      if (photos[current]?.fileid !== fileid) return;
      captionEl.textContent = buildCaption(folderName);
    };
    getFileFolderName(fileid).then(folder => {
      if (folder) { folderName = folder; refresh(); }
    }).catch(() => {});
  }
}

// ── Lazy loading ──────────────────────────────────────────────────────────────

async function maybeLoadMore() {
  if (!lazyFetch || lazyDone || lazyPending) return;
  if (current < photos.length - LOAD_AHEAD) return;
  lazyPending = true;
  const fetcher = lazyFetch;
  try {
    const page = await fetcher(lazyOffset, PAGE_SIZE);
    if (lazyFetch !== fetcher) return; // closed or replaced meanwhile
    lazyOffset += page.length;
    if (page.length < PAGE_SIZE) lazyDone = true;
    const have = new Set(photos.map(p => p.fileid));
    photos.push(...page.filter(p => !have.has(p.fileid)));
    updateCounter();
  } finally {
    lazyPending = false;
  }
}

// ── Direct jump (open / initial load) ─────────────────────────────────────────

async function go(index) {
  current = ((index % photos.length) + photos.length) % photos.length;
  const id = ++reqId;

  updateCaption();
  resetImgZoom(false);
  curImg.style.display    = 'none';
  loadingEl.textContent   = 'Loading…';
  loadingEl.style.display = '';
  prevImg.src = '';
  nextImg.src = '';
  centerTrack(false);

  const photo = photos[current];
  let src;
  try {
    src = await fetchCached(photo.fileid, photo.name, photo.rotation);
  } catch (e) {
    if (e.pcloudResult === 2009) { await purgeAndAdvance(photo); return; }
    throw e;
  }
  if (id !== reqId) return;

  if (src) { loadingEl.style.display = 'none'; curImg.src = src; curImg.style.display = 'block'; }
  else loadingEl.textContent = '⚠️ Could not load — swipe to retry';

  loadSidePanes();
  maybeLoadMore();
}

// ── Public API ────────────────────────────────────────────────────────────────

// Patches a photo in the open slideshow after an edit, wherever it is in the
// list — by the time an upload finishes the user may be on another slide.
// Transfers the thumbnail cache from old fileid to new so no re-fetch is
// needed. Undefined fields are left as they were.
export function updateSlideshowItem(oldFileid, patch) {
  const index = photos.findIndex(p => p.fileid === oldFileid);
  if (index === -1) return;
  const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  photos[index] = { ...photos[index], ...defined };
  const { fileid } = photos[index];
  if (fileid !== oldFileid) {
    if (imgCache.has(oldFileid)) {
      imgCache.set(fileid, imgCache.get(oldFileid));
      imgCache.delete(oldFileid);
    }
    // The edit replaced the file, so the carried hash is stale — drop it and
    // let lookups fall back to the freshly updated cache record.
    delete photos[index].hash;
  }
  if (index === current) updateCaption();
}

export function getCurrentSlideshowIndex() { return current; }

// geotagBtn/fixDateBtn/fixTimeBtn hand off to a nested full-screen flow
// (pin-drop map, date/time picker) via close(), which wipes `photos` —
// there'd be nothing left to resume into once that flow finishes. Snapshot
// what's needed to reopen at the right spot before that happens.
let resumeSnapshot = null;
function snapshotForResume() {
  resumeSnapshot = { fetcher: lazyFetch, total: lazyTotal, seedItems: photos.slice(), index: current };
  log('Slideshow resume', `snapshot taken: index=${resumeSnapshot.index} total=${resumeSnapshot.total} seedItems=${resumeSnapshot.seedItems.length} hasFetcher=${!!resumeSnapshot.fetcher}`);
}

// Resumes the slideshow after geotag/fix-date/fix-time, for callers that
// don't manage their own reopen (contrast the orphan-cleanup grids in
// main.js, which already reopen a filtered list themselves and never call
// this). success:false (cancelled or failed) reopens at the same photo
// unchanged; success patches the edited fields in place and advances to the
// next photo, so a tagging/dating sweep naturally moves forward. No-op if
// nothing was snapshotted (e.g. this is called from a flow that doesn't
// route through geotagBtn/fixDateBtn/fixTimeBtn).
export function resumeAfterHandoff({ success, oldFileid, fileid, name, ts, lat, lng } = {}) {
  const snap = resumeSnapshot;
  if (!snap) { log('Slideshow resume', 'no snapshot pending — nothing to resume'); return; }
  if (success && oldFileid !== snap.seedItems[snap.index]?.fileid) {
    log('Slideshow resume', 'snapshot belongs to another photo — not resuming');
    return;
  }
  resumeSnapshot = null;
  const items = snap.seedItems.slice();
  if (success) {
    items[snap.index] = {
      ...items[snap.index],
      ...(fileid !== undefined ? { fileid } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(ts !== undefined ? { ts } : {}),
      ...(lat !== undefined ? { lat } : {}),
      ...(lng !== undefined ? { lng } : {}),
    };
    if (fileid !== oldFileid) delete items[snap.index].hash; // stale, see updateSlideshowItem
  }
  const total = snap.total ?? items.length;
  const nextIndex = success ? Math.min(snap.index + 1, total - 1) : snap.index;
  log('Slideshow resume', `success=${success} snapIndex=${snap.index} nextIndex=${nextIndex} total=${total} items=${items.length}`);
  openLazySlideshow(snap.fetcher, total, { startIndex: nextIndex, seedItems: items })
    .then(() => log('Slideshow resume', `openLazySlideshow resolved, open=${el.classList.contains('open')} current=${current} photosLen=${photos.length}`))
    .catch(e => log('Slideshow resume', `openLazySlideshow threw: ${e.message}`));
}

export function refreshSlideshowImage(fileid, src) {
  if (!el.classList.contains('open')) return;
  const photo = photos[current];
  if (!photo || photo.fileid !== fileid) return;
  imgCache.delete(fileid);
  imgCache.set(fileid, src);
  curImg.src = src;
}

export function openSlideshow(photoList, startIndex = 0) {
  if (!photoList.length) return;
  ignoreHandler  = null;
  resetLazy();
  lazyDone = true;
  photos   = photoList;
  imgCache.clear();
  geotagBtn.style.display  = 'none';
  fixDateBtn.style.display = 'none';
  fixTimeBtn.style.display = 'none';
  editBtn.style.display    = 'none';
  ignoreBtn.style.display  = 'none';
  setStatusBarHidden(true);
  el.classList.add('open');
  viewOpened('slideshow', { close: () => close() });
  go(startIndex);
}

// `seedItems`, if given, is a prefix of the list already fetched elsewhere
// (e.g. by the grid view) — avoids re-fetching page 0 and lets the slideshow
// open already-scrolled-to a tile the user tapped.
export async function openLazySlideshow(fetchPage, total, { startIndex = 0, seedItems = null } = {}) {
  imgCache.clear();
  photos = [];
  resetLazy();
  lazyFetch = fetchPage;
  lazyTotal = total ?? null;

  if (seedItems) {
    photos = seedItems.slice();
    lazyOffset = photos.length;
    lazyDone = total != null && photos.length >= total;
  } else {
    const firstPage = await fetchPage(0, PAGE_SIZE);
    if (!firstPage.length) return;
    lazyOffset = firstPage.length;
    if (firstPage.length < PAGE_SIZE) lazyDone = true;
    photos = firstPage;
  }
  // startIndex can land beyond what's loaded so far — e.g. resuming right
  // after the last already-loaded item post-edit. Keep fetching forward
  // until it's in range or the list is genuinely exhausted.
  while (fetchPage && !lazyDone && startIndex >= photos.length) {
    const page = await fetchPage(lazyOffset, PAGE_SIZE);
    lazyOffset += page.length;
    if (page.length < PAGE_SIZE) lazyDone = true;
    if (!page.length) break;
    photos.push(...page);
  }
  if (!photos.length) return;
  startIndex = Math.min(startIndex, photos.length - 1);
  geotagBtn.style.display  = geotagHandler ? '' : 'none';
  fixDateBtn.style.display = fixDateHandler ? '' : 'none';
  fixTimeBtn.style.display = fixTimeHandler ? '' : 'none';
  setStatusBarHidden(true);
  el.classList.add('open');
  viewOpened('slideshow', { close: () => close() });
  go(startIndex);
}
