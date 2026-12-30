import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { FileTransfer } from '@capacitor/file-transfer';
import { handleCallback, getToken, loginWithPassword, loginWithTFA, logout, saveToken, TwoFactorRequired, getApiHost, setApiHost, EU_HOST, US_HOST } from './auth.js';
import { viewOpened, viewClosed, navBack, restoreTop } from './nav.js';

const BUILD_TIME = new Date(__BUILD_TIME__);
const APP_SHA    = __GIT_SHA__;
import { log, toggleLog } from './log.js';
import { toggleFilter, closeFilter, getActiveFilterRange, setRangeInfoHandler, toDateStr } from './filter.js';
import { listImages, listFolders, folderExists, fetchFileHead, fetchFileRange } from './pcloud.js';
import { extractEXIF, parseDateFromFilename } from './exif.js';
import { extractMP4Meta, fetchMoov, isVideo } from './mp4.js';
import { initMap, addMarker, bulkAddMarkers, removeMarker, clearMarkers, toggleHeatmap, getHeatmapActive, setMediaTypeFilter, getMediaTypeFilter, updateMarkerName, setMarkerGeotagHandler, setMarkerFixDateHandler, setMarkerFixTimeHandler, setMarkerIgnoreHandler, setMarkerBulkIgnoreHandler, getViewportBounds, browsePinsInView } from './map.js';
import { searchLocation } from './geocode.js';
import { openLazySlideshow, setGeotagHandler, setFixDateHandler, setFixTimeHandler, setIgnoreHandler, setEditHandler, setAfterDeleteCallback, updateSlideshowItem, isSlideshowOpen, refreshSlideshowImage, getCurrentSlideshowIndex, resumeAfterHandoff } from './slideshow.js';
import { openPhotoEdit, setPhotoEditProgressFn, setPhotoEditStatusFn, checkPendingPhotoEditResume } from './photoedit.js';
import { checkPendingShare, listenForShares } from './import.js';
import { startGeotagging, setGeotagStatusFn, setGeotagProgressFn, checkPendingBulkGeotagResume } from './geotag.js';
import { startFixDate, startFixTime, startBulkFixDate, setFixDateStatusFn, setFixDateProgressFn, setFixDateBriefStatusFn, setFixDateReloadCountsFn, checkPendingBulkFixDateResume } from './fixdate.js';
import { openGrid, setBulkFixDateHandler, setBulkIgnoreHandler, setAfterBulkEditCallback, updateGridItem, removeGridItem } from './grid.js';
import { findMapphoRootIfExists, getMapphoRoot, loadOrganizeIndex, flushOrganizeIndex, organizeFile, resetOrganizeState, isHashOrganized, normHash } from './organize.js';
import { applyVideoMeta } from './videometa.js';
import { setIgnoredEntry, removeIgnoredEntry, applyIgnored } from './ignoremeta.js';
import { refreshFaces, getPeopleStats, getEntriesForPeople } from './faces.js';
import { refreshLocations } from './locations.js';
import { refreshFlags } from './flags.js';
import { flushPhotoIndex, loadPhotoIndex, isCacheIncomplete, setCacheIncomplete } from './photoindex.js';
import { checkAccount } from './account.js';
import { startSyncTimer, flushAll } from './syncmanager.js';
import { askConfirm, waitForVisible } from './confirm.js';
import { setStatusHandler } from './status.js';
import { setEditAppliedHandler, isSaving } from './editqueue.js';
import { isBackgroundSyncActive } from './backgroundsync.js';
import { getCached, putCached, bulkPutCached, getAllCached, clearAll, clearNonIgnored, putOrphan, bulkPutOrphans, countOrphans, countCached, countIgnored, getIgnoredPage, getAllIgnored, unignorePhoto, clearOrphans, getOrphansPage, getOrphansInRange, countOrphansInRange, countLocatedUndated, getLocatedUndatedPage, countAllNonIgnored, getAllNonIgnoredPage, getPositionAndDatePage, countGeotaggedInRange, ignorePhoto, deleteRecord, deleteOrphan, clearTextModelFiles, UNDATED_TS, MIN_DATED_TS } from './db.js';
import { distinctDayRanges, sameDayFromList, hasDate } from './dayrange.js';
import './style.css';

const authBtn = document.getElementById('auth-btn');

// Datacenter picker — persists selection in localStorage
const dcRadios = document.querySelectorAll('input[name="dc"]');
const currentHost = getApiHost();
dcRadios.forEach(r => {
  r.checked = (r.value === 'eu' ? EU_HOST : US_HOST) === currentHost;
  r.addEventListener('change', () => setApiHost(r.value === 'eu' ? EU_HOST : US_HOST));
});
const scanStatusEl = document.getElementById('scan-status');

let sessionGeotagged = 0;
let scanCancelled = false;
let _rebuildSeenHashes = null; // Set<string> — active only during rebuildScan, deduplicates Photos/ by content hash
let retryQueue = [];
let retryContext = null; // { prevStats, prevTotal, organizeRoot } from the scan that produced the queue
// Stats shown in the Settings/Info popup.
let topbarGeotagged      = 0;
let topbarDated          = 0;
let topbarUnknown        = 0;
let topbarLocatedUndated = 0;
let topbarTotal          = 0;
let topbarIgnored        = 0;

function setScanStatus(scanned, geotagged, dated, total = null, cached = 0) {
  const progress = total ? `${scanned}/${total}` : `${scanned}`;
  const dupNote  = cached > 0 ? ` ${cached}🔁` : '';
  setStatus(`${progress}. ${geotagged}📍 ${dated}📅${dupNote}`);
}

async function reloadTopbarCounts() {
  const [total, ignored, orphans, noDate] = await Promise.all([
    countCached(), countIgnored(), countOrphans(), countOrphansInRange(UNDATED_TS, UNDATED_TS),
  ]);
  topbarTotal     = total - ignored;
  topbarGeotagged = total - ignored - orphans;
  topbarDated     = orphans - noDate;
  topbarUnknown   = noDate;
  topbarIgnored   = ignored;
  // Full cursor scan — runs without blocking the caller
  countLocatedUndated()
    .then(n => { topbarLocatedUndated = n; })
    .catch(e => log('reloadTopbarCounts', `countLocatedUndated error: ${e.message}`));
}

// Shared by every setGeotagHandler/setFixDateHandler/setFixTimeHandler onDone
// callback: `r.stale` means the photo's fileid no longer existed on pCloud
// and its local record was already purged (see geotag.js/fixdate.js's own
// StaleFileError classes) — surface that distinctly instead of leaving it looking
// like the tap silently did nothing, then always `advance()` (reopen the
// slideshow / resume the handoff) regardless of the outcome.
function handleEditResult(r, advance) {
  if (r.stale) {
    reloadTopbarCounts();
    showBriefStatus('⚠️ That photo no longer exists on pCloud — removed from your library.');
  } else if (r.newFileid != null) {
    syncOpenViews(r);
  }
  // A date fix uploads with no view of its own on screen. If the user opened
  // another slideshow meanwhile, don't replace it with the old one.
  if (isSlideshowOpen()) { reloadTopbarCounts(); return; }
  advance();
}

// Points whatever is still showing an edited photo at its new fileid — see
// updateGridItem's comment in grid.js for why this matters beyond looks.
function syncOpenViews({ oldFileid, newFileid, newName, ts, lat, lng }) {
  const patch = { fileid: newFileid, name: newName, ts, lat, lng };
  // The hash changed with the content; undefined makes lookups use the cache.
  updateGridItem(oldFileid, newFileid !== oldFileid ? { ...patch, hash: undefined } : patch);
  updateSlideshowItem(oldFileid, patch);
}

// Single-photo edit handlers for slideshows that resume where they left off.
const resumeAfterEdit = r => resumeAfterHandoff({
  success: r.success, oldFileid: r.oldFileid, fileid: r.newFileid, name: r.newName, ts: r.ts, lat: r.lat, lng: r.lng,
});
const geotagThenResume = photo => startGeotagging(photo, r => handleEditResult(r, () => {
  if (r.success) { sessionGeotagged++; reloadTopbarCounts(); showBriefStatus('📍 Location updated!'); }
  resumeAfterEdit(r);
}));
const fixDateThenResume = photo => startFixDate(photo, r => handleEditResult(r, () => resumeAfterEdit(r)));
const fixTimeThenResume = photo => startFixTime(photo, r => handleEditResult(r, () => resumeAfterEdit(r)));

// Shared by every "problem" grid's setIgnoreHandler (single photo, via the
// slideshow's ignore button) and setBulkIgnoreHandler (multiple, via the
// grid's bulk toolbar) — same underlying operation either way. Also used by
// the map's pin-cluster grid, whose photos do have a marker — removeMarker
// is a no-op for the "problem" grids' photos, which never had one.
async function ignoreOnePhoto(photo) {
  await ignorePhoto(photo.fileid);
  setIgnoredEntry(photo.fileid);
  removeMarker(photo.fileid);
  removeGridItem(photo.fileid);
  flushPhotoIndex();
  await reloadTopbarCounts();
}

async function bulkIgnorePhotos(photos, cb) {
  let ok = 0, failed = 0;
  for (const photo of photos) {
    try { await ignoreOnePhoto(photo); ok++; }
    catch (e) { failed++; log('Bulk ignore error', `${photo.name}: ${e.message}`); }
  }
  showBriefStatus(failed > 0 ? `🚫 Ignored ${ok}/${photos.length} — ${failed} failed` : `🚫 Ignored ${ok} photo${ok !== 1 ? 's' : ''}`);
  cb?.({ success: ok > 0, count: ok, failed });
}

// Restore counterpart, used by openIgnoredGrid's bulk toolbar.
async function restoreOnePhoto(photo) {
  const rec = await unignorePhoto(photo.fileid);
  removeIgnoredEntry(photo.fileid);
  if (rec?.lat != null) addMarker(rec);
  removeGridItem(photo.fileid);
  flushPhotoIndex();
  await reloadTopbarCounts();
}

async function bulkRestorePhotos(photos, cb) {
  let ok = 0, failed = 0;
  for (const photo of photos) {
    try { await restoreOnePhoto(photo); ok++; }
    catch (e) { failed++; log('Bulk restore error', `${photo.name}: ${e.message}`); }
  }
  showBriefStatus(failed > 0 ? `♻️ Restored ${ok}/${photos.length} — ${failed} failed` : `♻️ Restored ${ok} photo${ok !== 1 ? 's' : ''}`);
  cb?.({ success: ok > 0, count: ok, failed });
}

function showBriefStatus(msg, timeoutMs = 4000) {
  setStatus(msg, timeoutMs);
}
const progressFill = document.getElementById('progress-fill');
const loginOverlay = document.getElementById('login-overlay');
const loginForm = document.getElementById('login-form');
const loginBtn = document.getElementById('login-btn');
const loginError = document.getElementById('login-error');
const totpInput = document.getElementById('totp');
const folderBtn = document.getElementById('folder-btn');
const rescanBtn = document.getElementById('rescan-btn');
const stopScanBtn = document.getElementById('stop-scan-btn');
const eraseCacheBtn = document.getElementById('erase-cache-btn');

stopScanBtn.addEventListener('click', () => {
  scanCancelled = true;
  stopScanBtn.disabled = true;
  stopScanBtn.textContent = '…';
});
const menuFab = document.getElementById('menu-fab');


async function openNodatetimeGrid() {
  const allOrphans = await countOrphans();
  const total = await countOrphansInRange(UNDATED_TS, UNDATED_TS);
  log('No date/location', `all orphans=${allOrphans}, undated=${total}`);
  if (!total) {
    showBriefStatus(allOrphans > 0
      ? `No photos without both date and location (${allOrphans} have no location but do have a date).`
      : 'No photos without location in cache.');
    return false;
  }
  const fetcher = (offset, limit) => getOrphansPage(offset, limit, UNDATED_TS, UNDATED_TS);
  async function reopenSlideshow() {
    const savedIdx = getCurrentSlideshowIndex();
    const t = await countOrphansInRange(UNDATED_TS, UNDATED_TS);
    if (!t) { showBriefStatus('All photos have date or location!'); return; }
    openLazySlideshow(fetcher, t, { startIndex: Math.min(savedIdx, t - 1) });
  }
  setGeotagHandler(photo => startGeotagging(photo, r => handleEditResult(r, () => {
    if (r.success) { sessionGeotagged++; reloadTopbarCounts(); showBriefStatus(`📍 Geotagged! ${sessionGeotagged} photo${sessionGeotagged > 1 ? 's' : ''} tagged this session`); }
    reopenSlideshow();
  })));
  setFixDateHandler(photo => startFixDate(photo, r => handleEditResult(r, reopenSlideshow)));
  setFixTimeHandler(photo => startFixTime(photo, r => handleEditResult(r, reopenSlideshow)));
  setIgnoreHandler(ignoreOnePhoto);
  setBulkIgnoreHandler(bulkIgnorePhotos);
  await openGrid(fetcher, total, { reopen: openNodatetimeGrid });
  return true;
}



const checkUpdateBtn = document.getElementById('check-update-btn');
// connectTimeout/readTimeout do reach the underlying HttpURLConnection
// (verified in @capacitor/file-transfer's Android source) but confirmed on
// a real device that they don't bound this hang: progress sits at 100% with
// zero change for 30s+, far past this value, so whatever it's actually
// stuck on natively isn't reachable through the plugin's own timeout
// options — most likely Android's HTTP keep-alive connection-pool reuse
// across the github.com → CDN redirect this URL involves, in some coroutine
// step `Connection: close` (below) doesn't manage to prevent either. Kept
// anyway as a real, if unproven, mitigation — see UPDATE_DOWNLOAD_WATCHDOG_MS
// below for the actual guarantee.
const UPDATE_DOWNLOAD_TIMEOUT = 15000; // ms

// The hard backstop: gives up when nothing has arrived for this long, so the
// update check is guaranteed to fail visibly (logged, falls back to opening
// the release page) rather than hang indefinitely, regardless of what the
// native call above is actually stuck on. There's no cancellation hook on
// FileTransfer's promise, so a native call abandoned here keeps running —
// harmless since each attempt now downloads to its own uniquely-named file
// (see apkName below) rather than a fixed path, so an abandoned attempt
// finishing late can never collide with a fresh one's write.
// Measured from the last progress, not the start: a slow connection can take
// minutes over the whole APK without anything being wrong.
const UPDATE_DOWNLOAD_WATCHDOG_MS = 20000; // ms
function createWatchdog(ms, message) {
  let timer, reject;
  const expired = new Promise((_, rej) => { reject = rej; });
  const kick = () => { clearTimeout(timer); timer = setTimeout(() => reject(new Error(message)), ms); };
  return {
    kick,
    guard(promise) { kick(); return Promise.race([promise, expired]).finally(() => clearTimeout(timer)); },
  };
}

// Guards against a second tap starting a second concurrent download while
// the first is still in flight — redundant network/battery use and a
// duplicate install prompt, not a file collision (each attempt uses its own
// uniquely-named file — see apkName below).
let _checkingUpdate = false;
checkUpdateBtn.addEventListener('click', async () => {
  if (_checkingUpdate) return;
  _checkingUpdate = true;
  checkUpdateBtn.disabled = true;
  closeInfoPopup();
  showBriefStatus('Checking for updates…', 15000);
  try {
    const resp = await CapacitorHttp.request({
      method: 'GET',
      url: 'https://api.github.com/repos/iltommi/mappho/releases?per_page=1',
      headers: { Accept: 'application/vnd.github+json' },
    });
    const releases = resp.data;
    if (!resp.status || resp.status < 200 || resp.status >= 300 || !Array.isArray(releases) || !releases.length) {
      throw new Error((releases?.message) ?? `HTTP ${resp.status}`);
    }
    const release = releases[0];
    if (!release.published_at) throw new Error('No published release found');
    // Compare the SHA embedded in the release notes with the one baked into this build.
    const releaseSha = (release.body ?? '').match(/Built from ([0-9a-f]{40})/i)?.[1];
    const upToDate = releaseSha
      ? releaseSha === APP_SHA
      : new Date(release.published_at) <= BUILD_TIME;
    if (!upToDate) {
      // Checked before downloading, not just before installing — see
      // DownloadPlugin.java's checkInstallPermission for why: without this,
      // a missing "install unknown apps" grant doesn't surface until after
      // the full download, silently swapping the real install prompt for an
      // OS interstitial and forcing a second full download once the user
      // works out what happened. Bails out here (before any download starts)
      // if it's not granted — the native side has already sent the user
      // straight to the right settings screen.
      const { granted } = await Capacitor.Plugins.Downloader.checkInstallPermission();
      if (!granted) {
        showBriefStatus('Enable "Install unknown apps" for Mappho in the screen that just opened, then check for updates again.', 12000);
        return;
      }
      const apkUrl = 'https://github.com/iltommi/mappho/releases/download/latest/Mappho.apk';
      // Unique per attempt (not a fixed "Mappho.apk") — see
      // UPDATE_DOWNLOAD_WATCHDOG_MS above for why: an attempt abandoned to
      // the watchdog can't then collide with a later one's write.
      const apkName = `Mappho-update-${Date.now()}.apk`;
      // Best-effort cleanup of any file(s) left behind by a past attempt
      // the watchdog gave up on — not required for correctness (each name
      // is unique) but nothing else ever cleans these out of the cache dir.
      try {
        const { files } = await Filesystem.readdir({ path: '', directory: Directory.Cache });
        for (const f of files) {
          if (/^Mappho-update-\d+\.apk$/.test(f.name)) {
            await Filesystem.deleteFile({ path: f.name, directory: Directory.Cache }).catch(() => {});
          }
        }
      } catch (e) { log('Update cleanup error', e.message); }
      showBriefStatus('Update available — downloading…', 60000);
      let listener = null;
      let lastContentLength = null;
      let lastBytes = 0;
      const watchdog = createWatchdog(UPDATE_DOWNLOAD_WATCHDOG_MS,
        `Download stalled — nothing received for ${UPDATE_DOWNLOAD_WATCHDOG_MS / 1000}s`);
      try {
        const { uri: path } = await Filesystem.getUri({ path: apkName, directory: Directory.Cache });
        listener = await FileTransfer.addListener('progress', p => {
          if (p.url !== apkUrl) return;
          if (p.bytes > lastBytes) { lastBytes = p.bytes; watchdog.kick(); }
          if (!p.contentLength) return;
          lastContentLength = p.contentLength;
          showBriefStatus(`Downloading update… ${Math.round((p.bytes / p.contentLength) * 100)}%`, 60000);
        });
        const result = await watchdog.guard(
          FileTransfer.downloadFile({
            url: apkUrl, path, progress: true,
            connectTimeout: UPDATE_DOWNLOAD_TIMEOUT, readTimeout: UPDATE_DOWNLOAD_TIMEOUT,
            // Real but unproven mitigation — see the comment on
            // UPDATE_DOWNLOAD_TIMEOUT.
            headers: { Connection: 'close' },
          }),
        );
        if (!result.path) throw new Error('FileTransfer.downloadFile returned no path');
        // Belt-and-braces against installing a truncated/corrupt file (which
        // PackageInstaller would otherwise reject near-silently) — verify
        // the file actually landed at the size the server reported before
        // handing it to the installer.
        const { size } = await Filesystem.stat({ path: apkName, directory: Directory.Cache });
        if (lastContentLength != null && size !== lastContentLength) {
          throw new Error(`Downloaded file size ${size} doesn't match expected ${lastContentLength}`);
        }
        await Capacitor.Plugins.Downloader.installApk({ path: result.path });
      } catch (e) {
        log('Update download error', e.message);
        showBriefStatus('Update download failed — opening it in the browser instead.', 8000);
        window.open(apkUrl, '_system');
      } finally {
        listener?.remove();
      }
    } else {
      showBriefStatus('Already up to date.');
    }
  } catch (e) {
    log('Update check error', e.message);
    showBriefStatus(`Update check failed: ${e.message}`);
  } finally {
    _checkingUpdate = false;
    checkUpdateBtn.disabled = false;
  }
});

menuFab.addEventListener('click', (e) => {
  e.stopPropagation();
  openInfoPopup();
});

// Android hardware/gesture back: unwind the open view stack one level at a
// time; only when nothing is left to close does it exit the app (registering
// any backButton listener disables Capacitor's default exit behavior, so
// this has to be done explicitly). Exiting destroys the WebView and whatever is
// running in it, so while something is, go to the background instead.
App.addListener('backButton', () => {
  if (navBack()) return;
  const working = scanOperationInProgress || isBackgroundSyncActive() || isSaving();
  (working ? App.minimizeApp() : App.exitApp()).catch(() => {});
});

let pendingTfaToken = null;
let tfaRejected     = false; // the last code failed, and with it maybe the token

const FOLDERS_KEY = 'pcloud_folders';

function getSelectedFolders() {
  // Migrate old single-folder key if present.
  const old = localStorage.getItem('pcloud_folder');
  if (old) {
    const parsed = JSON.parse(old);
    localStorage.setItem(FOLDERS_KEY, JSON.stringify([parsed]));
    localStorage.removeItem('pcloud_folder');
  }
  const raw = localStorage.getItem(FOLDERS_KEY);
  const arr = raw ? JSON.parse(raw) : [];
  // Empty until the user picks something. Never default to the whole account:
  // a scan moves and renames every photo it finds.
  return arr;
}

function saveSelectedFolders(folders) {
  localStorage.setItem(FOLDERS_KEY, JSON.stringify(folders));
}

// In-picker working set — what the user has (un)checked this session.
// Committed to localStorage when the picker closes.
let fpSelected = new Map(); // id -> { id, name }

const folderPicker  = document.getElementById('folder-picker');
const fpBack        = document.getElementById('fp-back');
const fpClose       = document.getElementById('fp-close');
const fpBreadcrumb  = document.getElementById('fp-breadcrumb');
const fpCount       = document.getElementById('fp-count');
const fpList        = document.getElementById('fp-list');

// Stack of { id, name } — root entry is always { id: 0, name: '/' }
let fpStack = [];

function fpUpdateCount() {
  const n = fpSelected.size;
  fpCount.textContent = n ? `${n} selected` : '';
}

function updateFolderBtn() {
  folderBtn.textContent = '📁 Folders';
}

let fpRenderId = 0; // so a slow listing can't land in a folder opened after it

async function fpRender() {
  const renderId = ++fpRenderId;
  const current = fpStack[fpStack.length - 1];
  fpBreadcrumb.textContent = current.name;
  fpBack.disabled = fpStack.length <= 1;
  fpUpdateCount();
  fpList.innerHTML = '';

  // Selected folders summary — lets user remove any selected folder (incl. deleted ones)
  if (fpSelected.size > 0) {
    const header = document.createElement('div');
    header.style.cssText = 'padding:8px 20px 4px;color:#94a3b8;font-size:.8rem;text-transform:uppercase;letter-spacing:.05em';
    header.textContent = 'Selected';
    fpList.appendChild(header);
    for (const [key, f] of fpSelected) {
      const row = document.createElement('div');
      row.className = 'fp-item fp-selected-entry';
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between';
      const label = document.createElement('span');
      label.textContent = `☑ ${f.name}`;
      const removeBtn = document.createElement('button');
      removeBtn.textContent = '✕';
      removeBtn.style.cssText = 'background:none;border:none;color:#94a3b8;font-size:1rem;cursor:pointer;padding:0 4px';
      removeBtn.addEventListener('click', e => {
        e.stopPropagation();
        fpSelected.delete(key);
        fpRender();
      });
      row.appendChild(label);
      row.appendChild(removeBtn);
      fpList.appendChild(row);
    }
    const sep = document.createElement('div');
    sep.style.cssText = 'height:1px;background:#334155;margin:6px 0';
    fpList.appendChild(sep);
  }

  // Toggle-include row for the current folder
  const toggleRow = document.createElement('button');
  toggleRow.className = 'fp-item fp-select';
  const isSelected = fpSelected.has(String(current.id));
  toggleRow.textContent = isSelected ? `☑ "${current.name}" included` : `☐ Include "${current.name}"`;
  toggleRow.addEventListener('click', () => {
    const key = String(current.id);
    if (fpSelected.has(key)) {
      fpSelected.delete(key);
    } else {
      fpSelected.set(key, { id: current.id, name: current.name });
    }
    toggleRow.textContent = fpSelected.has(key) ? `☑ "${current.name}" included` : `☐ Include "${current.name}"`;
    fpUpdateCount();
  });
  fpList.appendChild(toggleRow);

  // Loading indicator
  const loadingRow = document.createElement('div');
  loadingRow.style.cssText = 'padding:14px 20px;color:#94a3b8;font-size:.9rem';
  loadingRow.textContent = 'Loading…';
  fpList.appendChild(loadingRow);

  let subfolders;
  try {
    subfolders = await listFolders(current.id);
    if (renderId !== fpRenderId) return;
  } catch (e) {
    loadingRow.textContent = `Error: ${e.message}`;
    return;
  }
  loadingRow.remove();

  for (const f of subfolders) {
    const row = document.createElement('button');
    row.className = 'fp-item';
    const checked = fpSelected.has(String(f.folderid));
    const nameEl = document.createElement('span');
    nameEl.textContent = `${checked ? '☑' : '📁'} ${f.name}`;
    const arrow = document.createElement('span');
    arrow.className = 'fp-item-arrow';
    arrow.textContent = '›';
    row.append(nameEl, arrow);
    row.addEventListener('click', () => {
      fpStack.push({ id: f.folderid, name: f.name });
      fpRender();
    });
    fpList.appendChild(row);
  }

  if (subfolders.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:14px 20px;color:#94a3b8;font-size:.9rem';
    empty.textContent = 'No subfolders';
    fpList.appendChild(empty);
  }
}

async function openFolderPicker() {
  fpSelected = new Map();
  const saved = getSelectedFolders();
  for (const f of saved) fpSelected.set(String(f.id), f);
  fpStack = [{ id: 0, name: '/' }];
  folderPicker.style.display = 'flex';
  // Back mirrors the ← header button while inside a subfolder — it steps up
  // one level — and only closes the picker (= Done) from the root.
  viewOpened('folders', {
    close: () => {
      if (fpStack.length > 1) { fpStack.pop(); fpRender(); }
      else closeFolderPicker();
    },
  });
  fpRender();

  // Validate saved folders in the background — remove any that no longer exist on pCloud.
  for (const [key, f] of [...fpSelected.entries()]) {
    if (f.id === 0) continue; // the account root always exists
    try {
      if (!(await folderExists(f.id))) {
        fpSelected.delete(key);
        fpRender();
      }
    } catch {
      // Network error — keep the folder rather than pruning the saved selection.
    }
  }
}

async function closeFolderPicker() {
  folderPicker.style.display = 'none';
  viewClosed('folders');
  const folders = [...fpSelected.values()];
  if (!folders.length) {
    showBriefStatus('No folders selected — keeping the previous selection.');
    return;
  }
  const oldIds = new Set(getSelectedFolders().map(f => f.id));
  const newIds = new Set(folders.map(f => f.id));
  const changed = oldIds.size !== newIds.size || [...oldIds].some(id => !newIds.has(id));
  if (!changed) return;
  const where = newIds.has(0) ? 'your ENTIRE pCloud'
    : folders.length === 1 ? `“${folders[0].name}”` : `${folders.length} folders`;
  const ok = await askConfirm(
    `Scan ${where}? Photos and videos found there will be moved into Photos/ and renamed by date.`, 'Scan & move');
  if (!ok) { showBriefStatus('Nothing scanned — keeping the previous selection.'); return; }
  saveSelectedFolders(folders);
  updateFolderBtn();
  runScan();
}

fpBack.addEventListener('click', () => {
  if (fpStack.length > 1) { fpStack.pop(); fpRender(); }
});
fpClose.addEventListener('click', closeFolderPicker);
folderBtn.addEventListener('click', () => { infoPopup.style.display = 'none'; openFolderPicker(); });

function populateFolderPicker() {
  updateFolderBtn();
}

// runScan() only ever auto-triggers from closeFolderPicker() when the
// selection itself changes — dropping new photos into an already-selected
// folder wouldn't otherwise get picked up short of toggling it off and back
// on. This just re-runs the same scan on demand over the current selection.
rescanBtn.addEventListener('click', () => {
  closeInfoPopup();
  if (!getSelectedFolders().length) {
    showBriefStatus('No folders selected — pick one under 📁 Folders first.');
    return;
  }
  runScan();
});

let eraseCacheConfirmPending = false;
let eraseCacheConfirmTimer  = null;

eraseCacheBtn.addEventListener('click', async () => {
  if (!eraseCacheConfirmPending) {
    eraseCacheConfirmPending = true;
    const orig = eraseCacheBtn.textContent;
    eraseCacheBtn.textContent = '⚠️ Tap again to confirm';
    eraseCacheConfirmTimer = setTimeout(() => {
      eraseCacheConfirmPending = false;
      eraseCacheBtn.textContent = orig;
    }, 3000);
    return;
  }
  clearTimeout(eraseCacheConfirmTimer);
  eraseCacheConfirmPending = false;
  eraseCacheBtn.textContent = '🗑 Erase cache';
  closeInfoPopup();
  setCacheIncomplete(true); // index.json is now the only full copy — don't overwrite it
  // embeddings.js is loaded dynamically (not statically imported here) the
  // same way search itself is — it doesn't pull in the heavy ML bundle on
  // its own (that's textembed.js), but there's no reason to eagerly import
  // it just for the rare "erase cache" tap either.
  await Promise.all([
    clearAll(), clearOrphans(), clearTextModelFiles(),
    import('./embeddings.js').then(({ clearEmbeddings }) => clearEmbeddings()),
  ]);
  clearMarkers(); // also resets the map's heatmap + media-type filter state
  closeFilter();
  topbarGeotagged      = 0;
  topbarDated          = 0;
  topbarUnknown        = 0;
  topbarLocatedUndated = 0;
  topbarTotal          = 0;
  topbarIgnored        = 0;
  sessionGeotagged = 0;
  log('Cache erased');
  setStatus('Cache erased — use Rebuild from Photos to reload your library.', 12000);
});


document.getElementById('rebuild-btn').addEventListener('click', async () => {
  closeInfoPopup();
  log('Rebuild', 'rebuilding cache from Photos/ folder');
  const btn = document.getElementById('rebuild-btn');
  btn.disabled = true;
  await runRebuild();
  btn.disabled = false;
});

document.getElementById('use-token-btn').addEventListener('click', async () => {
  const token = document.getElementById('token-input').value.trim();
  if (!token) { loginError.textContent = 'Please paste your auth token.'; return; }
  saveToken(token);
  try { await finishSignIn(); }
  catch (err) {
    loginError.textContent = err.message;
    log('Login error', err.message);
  }
});

let statusHideTimer = null;

// Shows `msg` in the status bar, then auto-hides it after `timeoutMs` unless
// another status call (e.g. the next scan-progress tick) replaces it first.
function setStatus(msg, timeoutMs = 6000) {
  clearTimeout(statusHideTimer);
  scanStatusEl.textContent = msg;
  scanStatusEl.classList.remove('hidden');
  log('status', msg);
  if (timeoutMs > 0) {
    statusHideTimer = setTimeout(() => scanStatusEl.classList.add('hidden'), timeoutMs);
  }
}

scanStatusEl.addEventListener('click', () => toggleLog());

setStatusHandler(setStatus);

setRangeInfoHandler(({ total, withLocation }) => {
  setStatus(`${total} photo${total === 1 ? '' : 's'} in range · ${withLocation} with location`);
});

function setProgress(pct) {
  progressFill.style.width = `${Math.min(100, pct)}%`;
}

const STARTUP_TIMING_KEY = 'mappho_startup_ms';
let _startupTimer = null;

function _startStartupAnimation(durationMs) {
  const start = Date.now();
  function tick() {
    const frac = Math.min((Date.now() - start) / durationMs, 1);
    setProgress(frac * 95); // 0 → 95, leaving a visible jump to 100 when done
    if (frac < 1) _startupTimer = setTimeout(tick, 50);
  }
  _startupTimer = setTimeout(tick, 50);
}

function _stopStartupAnimation() {
  clearTimeout(_startupTimer);
  _startupTimer = null;
}

// ── Layers sheet: media-type, heatmap, date-range ─────────────────────────────
const layersBtn        = document.getElementById('layers-btn');
const layersSheet      = document.getElementById('layers-sheet');
const layersMediaType  = document.getElementById('layers-mediatype');
const layersHeatmap    = document.getElementById('layers-heatmap-check');

function closeLayersSheet() {
  layersSheet.style.display = 'none';
  viewClosed('layers');
}

function openLayersSheet() {
  // Reflect live map state each open — media-type is a settable filter, and
  // the heatmap/date-range can also be reset elsewhere (e.g. erase cache).
  const type = getMediaTypeFilter();
  layersMediaType.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.type === type));
  layersHeatmap.checked = getHeatmapActive();
  layersSheet.style.display = 'flex';
  viewOpened('layers', { close: closeLayersSheet });
}

layersBtn.addEventListener('click', openLayersSheet);
layersSheet.addEventListener('click', e => { if (e.target === layersSheet) closeLayersSheet(); });

layersMediaType.addEventListener('click', e => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  setMediaTypeFilter(btn.dataset.type);
  layersMediaType.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b === btn));
});
layersHeatmap.addEventListener('change', () => {
  // toggleHeatmap flips and returns the new state; keep the checkbox in sync
  // with what actually happened rather than assuming.
  layersHeatmap.checked = toggleHeatmap();
});
document.getElementById('layers-daterange-row').addEventListener('click', () => {
  closeLayersSheet();
  toggleFilter();
});

const pinBrowseBtn = document.getElementById('pin-browse-btn');
pinBrowseBtn.addEventListener('click', () => browsePinsInView());

// The map's search UI: a round FAB (bottom-left, stacked above Menu) that
// opens a centered panel over a dim backdrop. Nothing on the button can
// take focus, so opening the panel never pops the keyboard by itself —
// Kind, Date, Description, Location and People all live as five peer
// filter chips inside the panel, combined together into one query (none
// of them is a separate destination — picking a place just sets the
// Location filter alongside everything else).
const searchBackdrop     = document.getElementById('search-backdrop');
const searchOpenBtn      = document.getElementById('search-open-btn');
const searchInput        = document.getElementById('search-input');
const searchPanel        = document.getElementById('search-panel');
const placeSearchResults = document.getElementById('place-search-results');

function openSearchPanel() {
  searchPanel.style.display    = '';
  searchBackdrop.style.display = '';
}
// Hides the panel but leaves 'search' on the nav stack, so returning from a
// results grid restores it (see openSearch's restore handler). Used when
// handing off to a grid, vs closeSearch which pops the stack entry.
function hideSearchForHandoff() {
  searchPanel.style.display    = 'none';
  searchBackdrop.style.display = 'none';
  // Focus can land in any of several nested inputs now (description,
  // location place search, people search) — blur whichever one has it so
  // the keyboard actually goes away, not just searchInput.
  if (searchPanel.contains(document.activeElement)) document.activeElement.blur();
}
function closeSearch() {
  hideSearchForHandoff();
  viewClosed('search');
}
searchOpenBtn.addEventListener('click', () => {
  openSearch().catch(err => log('Search open error', err.message));
});

// ── Description filter: same chip+expand pattern as Location/Date below —
// a peer filter, not the panel's trigger. Expanding it is the one place we
// deliberately autofocus the text input, since that only happens after an
// explicit tap on a chip whose whole purpose is typing.
const descriptionChip      = document.getElementById('description-chip');
const descriptionChipLabel = document.getElementById('description-chip-label');
const descriptionChipClear = document.getElementById('description-chip-clear');
const descriptionExpand    = document.getElementById('description-expand');

function updateDescriptionChip() {
  const v = searchInput.value.trim();
  descriptionChipLabel.textContent = v ? `💬 “${v}”` : '💬 Any description';
  descriptionChipClear.style.display = v ? '' : 'none';
}
descriptionChip.addEventListener('click', () => {
  const opening = descriptionExpand.style.display === 'none';
  descriptionExpand.style.display = opening ? '' : 'none';
  if (opening) searchInput.focus();
});
descriptionChipClear.addEventListener('click', () => {
  searchInput.value = '';
  updateDescriptionChip();
  updateSearchState();
});

// ── Location filter: Anywhere (no constraint) / the live map viewport / a
// named place searched via Nominatim. One of the peer filters below the
// panel combines into the same query as People and the description.
const locationChip        = document.getElementById('location-chip');
const locationChipLabel   = document.getElementById('location-chip-label');
const locationChipClear   = document.getElementById('location-chip-clear');
const locationExpand      = document.getElementById('location-expand');
const locationSeg         = document.getElementById('location-seg');
const locationPlaceSearch = document.getElementById('location-place-search');
const locationPlaceInput  = document.getElementById('location-place-input');

let _locationMode   = 'anywhere'; // 'anywhere' | 'viewport' | 'place'
let _locationRegion = null;       // { bounds: {south,north,west,east}, label } when mode === 'place'

function updateLocationChip() {
  locationChipLabel.textContent = _locationMode === 'viewport' ? '🗺️ Current map view'
    : _locationMode === 'place' ? `📍 ${_locationRegion.label}`
    : '📍 Anywhere';
  locationChipClear.style.display = _locationMode === 'anywhere' ? 'none' : '';
}
function setLocationMode(mode, region = null) {
  _locationMode = mode;
  _locationRegion = region;
  updateLocationChip();
  updateSearchState();
}
locationChip.addEventListener('click', () => {
  locationExpand.style.display = locationExpand.style.display === 'none' ? '' : 'none';
});
locationChipClear.addEventListener('click', () => {
  setLocationMode('anywhere');
  locationSeg.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
  locationPlaceSearch.style.display = 'none';
});
locationSeg.addEventListener('click', e => {
  const b = e.target.closest('.seg-btn');
  if (!b) return;
  locationSeg.querySelectorAll('.seg-btn').forEach(x => x.classList.toggle('active', x === b));
  if (b.dataset.loc === 'viewport') {
    setLocationMode('viewport');
    locationPlaceSearch.style.display = 'none';
  } else {
    if (_locationMode === 'viewport') setLocationMode('anywhere'); // until a place is picked
    locationPlaceSearch.style.display = '';
    locationPlaceInput.focus();
  }
});

// Nominatim doesn't always return a boundingbox (rare for the city/country/
// region-scale results this feature targets) — falls back to a small fixed
// box around the point rather than silently failing.
const REGION_FALLBACK_DEG = 0.03; // ~3km

async function doLocationPlaceSearch() {
  const q = locationPlaceInput.value.trim();
  if (!q) return;
  placeSearchResults.textContent = 'Searching…';
  try {
    const results = await searchLocation(q);
    placeSearchResults.innerHTML = '';
    if (!results.length) {
      placeSearchResults.textContent = 'No results found.';
    } else {
      for (const r of results) {
        const btn = document.createElement('button');
        btn.className = 'pin-drop-result-btn';
        btn.textContent = r.label;
        btn.addEventListener('click', () => {
          const [south, north, west, east] = r.boundingBox ?? [
            r.lat - REGION_FALLBACK_DEG, r.lat + REGION_FALLBACK_DEG,
            r.lng - REGION_FALLBACK_DEG, r.lng + REGION_FALLBACK_DEG,
          ];
          setLocationMode('place', { bounds: { south, north, west, east }, label: r.label });
          locationExpand.style.display = 'none'; // collapse back to the chip now that it's set
        });
        placeSearchResults.appendChild(btn);
      }
    }
  } catch (e) {
    placeSearchResults.textContent = `Error: ${e.message}`;
  }
}
locationPlaceInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doLocationPlaceSearch(); } });

// ── Date range filter ───────────────────────────────────────────────────────
const dateChip      = document.getElementById('date-chip');
const dateChipLabel = document.getElementById('date-chip-label');
const dateChipClear = document.getElementById('date-chip-clear');
const dateExpand    = document.getElementById('date-expand');
const dateFromInput = document.getElementById('date-from-input');
const dateToInput   = document.getElementById('date-to-input');

function updateDateChip() {
  const from = dateFromInput.value, to = dateToInput.value;
  dateChipLabel.textContent = (from || to) ? `📅 ${from || '…'} → ${to || '…'}` : '📅 Any date';
  dateChipClear.style.display = (from || to) ? '' : 'none';
}
dateChip.addEventListener('click', () => {
  dateExpand.style.display = dateExpand.style.display === 'none' ? '' : 'none';
});
dateChipClear.addEventListener('click', () => {
  dateFromInput.value = '';
  dateToInput.value = '';
  updateDateChip();
  updateSearchState();
});
dateFromInput.addEventListener('change', () => { updateDateChip(); updateSearchState(); });
dateToInput.addEventListener('change', () => { updateDateChip(); updateSearchState(); });

// Enter (from the description input) always runs the combined search.
searchInput.addEventListener('input', () => {
  updateDescriptionChip();
  updateSearchState();
});
searchInput.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  runTaggedSearch();
});
searchBackdrop.addEventListener('click', closeSearch);

const infoPopup      = document.getElementById('info-popup');
const infoRowsEl     = document.getElementById('info-rows');

let _peopleCount   = null; // people recognised in faces.json; null = unknown/none

function renderInfoRows() {
  const X = (e) => `<span class="icon-x">${e}</span>`;
  const rows = [
    { icon: '📷',                   label: 'Total',           value: topbarTotal,                            action: 'all' },
    { icon: '📅📍',                 label: 'Position & Date', value: topbarGeotagged - topbarLocatedUndated, action: 'position-date' },
    { icon: X('📍'),                label: 'Only Date',       value: topbarDated,                            action: 'dated' },
    { icon: X('📅'),                label: 'Only Position',   value: topbarLocatedUndated,                   action: 'located-undated' },
    { icon: X('📅') + X('📍'),     label: 'Nothing',         value: topbarUnknown,                          action: 'unknown' },
    { icon: '🚫',                   label: 'Ignored',         value: topbarIgnored,                          action: 'ignored' },
  ];
  if (_peopleCount) rows.push({ icon: '👤', label: 'People', value: _peopleCount, action: 'people' });
  infoRowsEl.innerHTML = rows.map(r =>
    r.action
      ? `<div class="info-row info-row-btn" data-action="${r.action}">
           <span class="info-row-label">${r.icon} ${r.label}</span>
           <span class="info-row-value">${r.value}</span>
         </div>`
      : `<div class="info-row">
           <span class="info-row-label">${r.icon} ${r.label}</span>
           <span class="info-row-value">${r.value}</span>
         </div>`
  ).join('');
  infoRowsEl.querySelectorAll('.info-row-btn').forEach(el => {
    el.addEventListener('click', () => {
      // Hide Settings but leave it on the nav stack — closing the child view
      // restores it. If the child never opens (empty list, error), restoreTop()
      // re-shows Settings, which is still the top entry.
      infoPopup.style.display = 'none';
      const reshowIfNotOpened = opened => { if (!opened) restoreTop(); };
      const reshowOnError = (label) => (e) => { log(label, e.message); showBriefStatus(`Error: ${e.message}`); restoreTop(); };
      if (el.dataset.action === 'all') {
        openAllGrid().then(reshowIfNotOpened).catch(reshowOnError('All-photos grid error'));
      } else if (el.dataset.action === 'position-date') {
        openPositionAndDateGrid().then(reshowIfNotOpened).catch(reshowOnError('Position & date grid error'));
      } else if (el.dataset.action === 'dated') {
        openDatedOrphanGrid().then(reshowIfNotOpened).catch(reshowOnError('Dated grid error'));
      } else if (el.dataset.action === 'unknown') {
        openNodatetimeGrid().then(reshowIfNotOpened).catch(reshowOnError('Unknown grid error'));
      } else if (el.dataset.action === 'located-undated') {
        openLocatedUndatedGrid().then(reshowIfNotOpened).catch(reshowOnError('Located undated grid error'));
      } else if (el.dataset.action === 'ignored') {
        openIgnoredGrid().then(reshowIfNotOpened).catch(reshowOnError('Ignored grid error'));
      } else if (el.dataset.action === 'people') {
        openSearch().catch(reshowOnError('Search open error'));
      }
    });
  });
}

// ── People popup ──────────────────────────────────────────────────────────────

// textembed.js/embeddings.js/search.js pull in transformers.js (ONNX
// runtime + WASM) — tens of MB that only matter once the user actually
// opens search. Dynamic import() keeps that out of the main bundle/app
// startup path entirely; Vite splits it into its own chunk fetched here.
let _searchModulesPromise = null;
function loadSearchModules() {
  if (!_searchModulesPromise) {
    _searchModulesPromise = Promise.all([import('./textembed.js'), import('./embeddings.js'), import('./search.js')])
      .then(([textembed, embeddings, search]) => ({ ...textembed, ...embeddings, ...search }))
      .catch(e => { _searchModulesPromise = null; throw e; }); // retry next time
  }
  return _searchModulesPromise;
}

const peopleRowsEl       = document.getElementById('people-rows');
const peopleSearchInput  = document.getElementById('people-search-input');
const peopleSearchClear  = document.getElementById('people-search-clear');
const searchResetBtn     = document.getElementById('search-reset-btn');
const peopleSelectCount  = document.getElementById('people-select-count');
const peopleSelectOkBtn  = document.getElementById('people-select-ok');
const mediaTypePhotos    = document.getElementById('people-mediatype-photos');
const mediaTypeVideos    = document.getElementById('people-mediatype-videos');
mediaTypePhotos.addEventListener('change', () => updateSearchState());
mediaTypeVideos.addEventListener('change', () => updateSearchState());

// ── People filter: same chip+expand pattern as Location/Date/Description —
// collapsed by default so the (often long) people list doesn't dominate the
// panel's resting height, and so the actions bar below stays reachable.
const peopleChip      = document.getElementById('people-chip');
const peopleChipLabel = document.getElementById('people-chip-label');
const peopleChipClear = document.getElementById('people-chip-clear');
const peopleExpand    = document.getElementById('people-expand');
peopleChip.addEventListener('click', () => {
  const opening = peopleExpand.style.display === 'none';
  peopleExpand.style.display = opening ? '' : 'none';
  if (opening) peopleSearchInput.focus();
});
peopleChipClear.addEventListener('click', () => {
  _peopleSelected = new Map();
  renderPeopleRows(peopleSearchInput.value);
  updateSearchState();
});

// Read at search time, not live-reactive (same as the scene text input and
// people selections — nothing re-runs until the user taps a row, hits OK, or
// presses Enter). Unchecking both media types is allowed but treated as "no
// filter" rather than "match nothing" — see openTaggedGrid's mediaType
// handling — so there's no invalid state to guard against here.
function currentSearchFiltersQuery() {
  return {
    includePhotos: mediaTypePhotos.checked,
    includeVideos: mediaTypeVideos.checked,
    inViewport: _locationMode === 'viewport',
    regionBounds: _locationMode === 'place' ? _locationRegion.bounds : null,
    regionLabel: _locationMode === 'place' ? _locationRegion.label : '',
    fromTs: dateFromInput.value ? new Date(`${dateFromInput.value}T00:00:00`).getTime() : null,
    toTs: dateToInput.value ? new Date(`${dateToInput.value}T23:59:59.999`).getTime() : null,
  };
}

// Remembers the last search actually run (any entry point — a row tap or
// the OK button) so reopening the popup later starts from it instead of a
// blank slate. Stores ids only (not the {id,name,count} objects themselves,
// which can go stale — a person's name or photo count changes over time) —
// resolved back against the freshly-loaded list on the next open, so a
// since-deleted person is silently dropped instead of restored broken.
const LAST_SEARCH_KEY = 'mappho_last_search';
function saveLastSearch(query) {
  try {
    localStorage.setItem(LAST_SEARCH_KEY, JSON.stringify({
      peopleIds: (query.people ?? []).map(p => p.id),
      searchText: query.searchText ?? '',
      includePhotos: query.includePhotos ?? true,
      includeVideos: query.includeVideos ?? true,
      inViewport: query.inViewport ?? false,
      regionBounds: query.regionBounds ?? null,
      regionLabel: query.regionLabel ?? '',
      fromTs: query.fromTs ?? null,
      toTs: query.toTs ?? null,
    }));
  } catch {}
}
function loadLastSearch() {
  try {
    const raw = localStorage.getItem(LAST_SEARCH_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
let _peopleList     = []; // full list from the last search open — filtered locally as the user types
let _peopleSelected = new Map(); // id -> {id, name, count} — persists across search filtering

// Single source of truth for every piece of UI that reflects "what filters
// are currently set": the actions-bar summary/visibility, the People chip's
// own label, and the closed search button's "has-filters" dot. Called from
// every filter's change handler rather than each maintaining its own bit of
// derived UI, so nothing can drift out of sync.
function updateSearchState() {
  const n = _peopleSelected.size;
  const hasKind = mediaTypePhotos.checked !== mediaTypeVideos.checked; // neither = no filter, like both
  const hasSearch = searchInput.value.trim().length > 0;
  const hasLocation = _locationMode !== 'anywhere';
  const hasDate = !!(dateFromInput.value || dateToInput.value);
  const hasPeople = n > 0;
  const anyFilter = hasKind || hasSearch || hasLocation || hasDate || hasPeople;

  // The actions bar itself always stays visible — Reset/OK need to be
  // reachable regardless of filter state, not just once something is set.
  const parts = [];
  if (hasKind) parts.push(mediaTypePhotos.checked ? 'photos only' : 'videos only');
  if (hasDate) parts.push('date range');
  if (hasSearch) parts.push('scene search');
  if (hasLocation) parts.push(_locationMode === 'viewport' ? 'current map view' : _locationRegion.label);
  if (hasPeople) parts.push(`${n} selected`);
  peopleSelectCount.textContent = parts.join(' + ') || 'No filters set';

  peopleChipLabel.textContent = hasPeople ? `👤 ${n} selected` : '👤 Anyone';
  peopleChipClear.style.display = hasPeople ? '' : 'none';

  searchOpenBtn.classList.toggle('has-filters', anyFilter);
}

function renderPeopleRows(filterText) {
  const q = filterText.trim().toLowerCase();
  const filtered = q ? _peopleList.filter(p => p.name.toLowerCase().includes(q)) : _peopleList;
  // Selected rows float to the top so a multi-selection stays visible above
  // the fold; each group otherwise keeps _peopleList's own order (by count,
  // then name — see getPeopleStats), so unchecking a row returns it to
  // exactly where it'd naturally sort rather than wherever it last was.
  const sorted = [
    ...filtered.filter(p => _peopleSelected.has(p.id)),
    ...filtered.filter(p => !_peopleSelected.has(p.id)),
  ];
  peopleRowsEl.innerHTML = '';
  if (!filtered.length) {
    const empty = document.createElement('p');
    empty.className = 'people-empty';
    empty.textContent = _peopleList.length ? 'No matches.' : 'No people recognised.';
    peopleRowsEl.appendChild(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const p of sorted) {
    const row = document.createElement('div');
    row.className = 'info-row people-row info-row-btn';

    const label = document.createElement('span');
    label.className = 'info-row-label';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'people-row-check';
    check.checked = _peopleSelected.has(p.id);
    const name = document.createElement('span');
    name.className = 'people-row-name';
    name.textContent = `👤 ${p.name}`;
    label.append(check, name);

    const value = document.createElement('span');
    value.className = 'info-row-value';
    value.textContent = p.count;

    row.append(label, value);

    check.addEventListener('click', e => {
      e.stopPropagation(); // don't also trigger the row's "open this item's grid" tap
      if (check.checked) _peopleSelected.set(p.id, p);
      else _peopleSelected.delete(p.id);
      renderPeopleRows(peopleSearchInput.value); // re-sort: move this row to/from the top
      updateSearchState();
    });

    row.addEventListener('click', () => {
      // Hide the panel but leave it on the nav stack — closing the results
      // grid restores it with the query and selections intact. If the grid
      // never opens (no matches, error), re-show it right away.
      hideSearchForHandoff();
      const query = { searchText: searchInput.value, ...currentSearchFiltersQuery(), people: [p] };
      saveLastSearch(query);
      openTaggedGrid(query)
        .then(opened => { if (!opened) restoreTop(); })
        .catch(e => { log('Tagged grid error', e.message); showBriefStatus(`Error: ${e.message}`); restoreTop(); });
    });
    frag.appendChild(row);
  }
  peopleRowsEl.appendChild(frag);
}

function updatePeopleSearchClear() {
  peopleSearchClear.style.display = peopleSearchInput.value ? '' : 'none';
}
peopleSearchInput.addEventListener('input', () => {
  renderPeopleRows(peopleSearchInput.value);
  updatePeopleSearchClear();
});
peopleSearchClear.addEventListener('click', () => {
  peopleSearchInput.value = '';
  renderPeopleRows('');
  updatePeopleSearchClear();
  peopleSearchInput.focus();
});

function runTaggedSearch() {
  // A location, date or kind filter alone (nothing else selected) is a
  // valid, standalone search — the empty guard below only blocks a totally
  // criteria-less tap/Enter.
  const hasKind = mediaTypePhotos.checked !== mediaTypeVideos.checked; // neither = no filter, like both
  const hasLocation = _locationMode !== 'anywhere';
  const hasDate = !!(dateFromInput.value || dateToInput.value);
  if (!_peopleSelected.size && !searchInput.value.trim() && !hasLocation && !hasDate && !hasKind) {
    showBriefStatus('Set at least one filter first.');
    return;
  }
  const query = {
    people: [..._peopleSelected.values()],
    searchText: searchInput.value,
    ...currentSearchFiltersQuery(),
  };
  saveLastSearch(query);
  // Same hide-don't-close dance as the per-row tap above.
  hideSearchForHandoff();
  openTaggedGrid(query)
    .then(opened => { if (!opened) restoreTop(); })
    .catch(e => { log('Tagged grid error', e.message); showBriefStatus(`Error: ${e.message}`); restoreTop(); });
}
peopleSelectOkBtn.addEventListener('click', runTaggedSearch);

// Clears every filter back to its default and persists that cleared state
// (via saveLastSearch({})) so reopening search afterward doesn't resurrect
// what was just cleared. Leaves the panel open so new filters can be set
// right away.
function resetSearchFilters() {
  searchInput.value = '';
  updateDescriptionChip();
  descriptionExpand.style.display = 'none';

  mediaTypePhotos.checked = true;
  mediaTypeVideos.checked = true;

  setLocationMode('anywhere');
  locationSeg.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
  locationPlaceSearch.style.display = 'none';
  locationExpand.style.display = 'none';

  dateFromInput.value = '';
  dateToInput.value = '';
  updateDateChip();
  dateExpand.style.display = 'none';

  _peopleSelected = new Map();
  renderPeopleRows(peopleSearchInput.value);
  peopleExpand.style.display = 'none';

  updateSearchState();
  saveLastSearch({});
}
searchResetBtn.addEventListener('click', resetSearchFilters);

async function openSearch() {
  if (searchPanel.style.display !== 'none') return; // already open
  infoPopup.style.display = 'none';
  // Show the panel + backdrop immediately (before the async people load) so
  // tapping the button feels instant; restore just re-shows it after
  // returning from a results grid, query and selections intact.
  openSearchPanel();
  viewOpened('search', { close: closeSearch, restore: openSearchPanel });

  // Restores the last search actually run, rather than always starting blank.
  const last = loadLastSearch();
  mediaTypePhotos.checked = last?.includePhotos ?? true;
  mediaTypeVideos.checked = last?.includeVideos ?? true;
  peopleSearchInput.value = '';
  updatePeopleSearchClear();
  searchInput.value = last?.searchText ?? '';
  updateDescriptionChip();
  descriptionExpand.style.display = 'none';

  if (last?.regionBounds) {
    setLocationMode('place', { bounds: last.regionBounds, label: last.regionLabel });
    locationSeg.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.loc === 'place'));
  } else if (last?.inViewport) {
    setLocationMode('viewport');
    locationSeg.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.loc === 'viewport'));
  } else {
    setLocationMode('anywhere');
    locationSeg.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
  }
  locationPlaceSearch.style.display = 'none';
  locationExpand.style.display = 'none';
  dateFromInput.value = last?.fromTs ? toDateStr(last.fromTs) : '';
  dateToInput.value   = last?.toTs   ? toDateStr(last.toTs)   : '';
  updateDateChip();
  dateExpand.style.display = 'none';
  peopleExpand.style.display = 'none';

  // People list loads async — ids are resolved against the freshly-loaded list
  // so a since-deleted person is silently dropped instead of restored broken.
  try {
    const { list: people } = await getPeopleStats();
    _peopleList = people;
    _peopleSelected = new Map((last?.peopleIds ?? []).map(id => people.find(p => p.id === id)).filter(Boolean).map(p => [p.id, p]));
    updateSearchState();
    renderPeopleRows('');
  } catch (e) { log('People stats error', e.message); }

  // Kick off the (large, one-time) text-encoder model and embeddings corpus
  // downloads now rather than waiting for the user to actually submit a
  // scene search — and only re-check the embeddings corpus for staleness
  // here (on open), not on every app resume, since it's tens of MB.
  loadSearchModules().then(async ({ preloadTextEncoder, ensureFresh, setEmbeddingsProgressHandler, setTextEmbedProgressHandler }) => {
    setEmbeddingsProgressHandler(p => reportDownloadProgress('embeddings', p.bytes, p.total));
    setTextEmbedProgressHandler(p => reportDownloadProgress('model', p.bytes, p.total));
    await Promise.allSettled([preloadTextEncoder(), ensureFresh()]);
    _downloadProgress = {};
    setProgress(0);
  }).catch(e => log('Search modules', `failed to load: ${e.message}`));
}

// Combines progress from the two possibly-concurrent downloads (embeddings
// corpus + text-tower model files) into the app's existing top/bottom
// progress bar — reused rather than building a separate one, same as scan
// progress. Falls back to an indeterminate-looking creep if a source
// hasn't reported a content-length yet.
let _downloadProgress = {}; // key -> { bytes, total }
function reportDownloadProgress(key, bytes, total) {
  _downloadProgress[key] = { bytes, total };
  const parts = Object.values(_downloadProgress);
  const totalBytes = parts.reduce((s, p) => s + (p.total || 0), 0);
  const doneBytes  = parts.reduce((s, p) => s + p.bytes, 0);
  if (totalBytes > 0) setProgress((doneBytes / totalBytes) * 100);
}

function intersectHashSets(a, b) {
  if (!a) return b;
  const out = new Set();
  for (const h of a) if (b.has(h)) out.add(h);
  return out;
}

// Grid of all photos matching every selected person AND the free-text scene
// query together (a single-item selection is the plain "this person's
// photos" case; combining narrows to the intersection, e.g. one person +
// "mountains" + "snow"). Faces/embeddings entries are all joined to cached
// photo records by content hash — the grid needs fileids for thumbnails, so
// matches with no cached record are silently dropped.
const MAX_SCENE_RESULTS = 200;

async function openTaggedGrid(query = {}) {
  const { people = [], searchText = '', includePhotos = true, includeVideos = true, inViewport = false, regionBounds = null, regionLabel = '', fromTs = null, toTs = null } = query;
  let hashSet = null; // null = no constraint applied yet
  let scoreByHash = null; // set only when searchText ranked results — drives sort order
  const labelParts = [];

  if (people.length) {
    const entries = await getEntriesForPeople(people.map(p => p.id));
    hashSet = intersectHashSets(hashSet, new Set(entries.map(e => e.hash)));
    labelParts.push(`👤 ${people.map(p => p.name).join(' + ')}`);
  }
  if (searchText.trim()) {
    // The first search after install/erase-cache downloads the text-encoder
    // model and embeddings corpus (tens of MB) before it can rank anything,
    // so give the status message plenty of room instead of it vanishing
    // mid-download and leaving the user staring at nothing.
    showBriefStatus('🔍 Searching… (first search downloads the search model — this can take a while)', 600000);
    const { rankByQuery } = await loadSearchModules();
    const ranked = await rankByQuery(searchText);
    if (!ranked.length) { showBriefStatus('Semantic search isn’t available yet — no embeddings synced from pCloud.'); return false; }
    scoreByHash = new Map(ranked.map(r => [r.hash, r.score]));
    hashSet = intersectHashSets(hashSet, new Set(scoreByHash.keys())); // cut to the best matches below
    labelParts.push(`🔍 “${searchText.trim()}”`);
  }
  // Both checked (the default) or both unchecked both mean "no constraint" —
  // there's no useful meaning for "match neither type", so an accidentally-
  // empty selection fails open to showing everything instead of nothing.
  const mediaTypeFilter = includePhotos !== includeVideos ? (includeVideos ? 'videos' : 'photos') : null;
  if (mediaTypeFilter) labelParts.push(mediaTypeFilter === 'videos' ? '🎬 Videos only' : '📷 Photos only');
  // Grabbed once up front (not re-read after the map might have moved) so
  // the results match what was actually on screen when the search ran.
  // regionBounds (a searched place's boundary) is the other bounds source —
  // same rectangle-contains filter below, just against a fixed place instead
  // of the live viewport. Plain lat/lng comparison, not a Leaflet bounds
  // object — no antimeridian handling, consistent with how simple the
  // viewport check already is.
  const bounds = inViewport ? getViewportBounds()
    : regionBounds ? { contains: ([lat, lng]) =>
        lat >= regionBounds.south && lat <= regionBounds.north &&
        lng >= regionBounds.west  && lng <= regionBounds.east }
    : null;
  if (inViewport) labelParts.push('🗺️ in view');
  else if (regionBounds) labelParts.push(`📍 ${regionLabel}`);
  const hasDateFilter = fromTs != null || toTs != null;
  if (hasDateFilter) labelParts.push(`📅 ${fromTs != null ? toDateStr(fromTs) : '…'} → ${toTs != null ? toDateStr(toTs) : '…'}`);
  const label = labelParts.join(' · ');
  // hashSet stays null when people/searchText were both empty — normally
  // unreachable (callers require at least one of those, inViewport,
  // regionBounds, or a date range before calling this), but a bare
  // "everything in view/region/date range" search is a real case: fall
  // through to every cached record instead of bailing.
  if (!hashSet && !bounds && !hasDateFilter && !mediaTypeFilter) { showBriefStatus(`No photos found for ${label}.`); return false; }
  if (hashSet && !hashSet.size) { showBriefStatus(`No photos found for ${label}.`); return false; }

  const visible = (await getAllCached()).filter(r => !r.ignored);
  const byHash = new Map(visible.filter(r => r.hash != null).map(r => [String(r.hash), r]));
  let items = [];
  let missing = 0;
  if (hashSet) {
    for (const hash of hashSet) {
      const rec = byHash.get(hash);
      if (rec) items.push(rec); else missing++;
    }
    if (missing) log('Tagged grid', `${label}: ${missing} of ${hashSet.size} entries have no cached record`);
  } else {
    items = visible;
  }
  if (mediaTypeFilter) items = items.filter(r => isVideo(r.name) === (mediaTypeFilter === 'videos'));
  if (bounds) items = items.filter(r => r.lat != null && r.lng != null && bounds.contains([r.lat, r.lng]));
  if (fromTs != null) items = items.filter(r => r.ts != null && r.ts >= fromTs);
  if (toTs != null) items = items.filter(r => r.ts != null && r.ts <= toTs);
  if (!items.length) { showBriefStatus(`No cached photos for ${label} — run a scan or rebuild first.`); return false; }
  // Free-text search results are shown best-match-first; a plain people/
  // places selection stays chronological, matching every other grid in the app.
  // The cap comes after every other filter: scene scores have no absolute
  // "good match" threshold, so the ranking covers the whole library.
  if (scoreByHash) {
    items.sort((a, b) => (scoreByHash.get(String(b.hash)) ?? -1) - (scoreByHash.get(String(a.hash)) ?? -1));
    items = items.slice(0, MAX_SCENE_RESULTS);
  }
  else items.sort((a, b) => (a.ts ?? Infinity) - (b.ts ?? Infinity));

  setGeotagHandler(geotagThenResume);
  setFixDateHandler(fixDateThenResume);
  setFixTimeHandler(fixTimeThenResume);
  setIgnoreHandler(null);
  setBulkIgnoreHandler(null);
  // Replace the long-lived "Searching…" toast — it outlives the search by
  // design (slow first-time model download) and the status bar sits above
  // every view, so it would otherwise linger over the results grid.
  if (searchText.trim()) showBriefStatus(`🔍 ${items.length} result${items.length === 1 ? '' : 's'}`);
  await openGrid((offset, limit) => Promise.resolve(items.slice(offset, offset + limit)), items.length,
    { title: label, sameDayFetch: sameDayFromList(items), reopen: () => openTaggedGrid(query) });
  return true;
}

// Grid of ignored photos. View/restore only: the tag/date actions are hidden
// and the ignore slot becomes ♻️ Restore, which clears the flag, re-adds the
// photo to the fix-up lists (or the map if it has GPS), and removes it from
// the persisted ignored.json.
async function openIgnoredGrid() {
  const total = await countIgnored();
  if (!total) { showBriefStatus('No ignored photos.'); return false; }
  const fetcher = (offset, limit) => getIgnoredPage(offset, limit);
  setGeotagHandler(null);
  setFixDateHandler(null);
  setFixTimeHandler(null);
  setIgnoreHandler(async photo => { await restoreOnePhoto(photo); showBriefStatus('♻️ Photo restored'); }, { icon: '♻️', title: 'Restore' });
  setBulkIgnoreHandler(bulkRestorePhotos, { icon: '♻️', title: 'Restore' });
  await openGrid(fetcher, total, {
    reopen: openIgnoredGrid,
    sameDayFetch: async anchors => {
      const ranges = distinctDayRanges(anchors);
      if (!ranges.length) return [];
      const all = await getAllIgnored();
      return all.filter(p => hasDate(p.ts) && ranges.some(r => p.ts >= r.from && p.ts <= r.to));
    },
  });
  return true;
}

function openInfoPopup() {
  renderInfoRows();
  infoPopup.style.display = 'flex';
  // Restore re-runs openInfoPopup so the counts re-render fresh — they may
  // have changed while a child view (grid, log, folder picker) was open.
  viewOpened('settings', { close: closeInfoPopup, restore: openInfoPopup });
  refreshPeopleCount();
}

function closeInfoPopup() {
  infoPopup.style.display = 'none';
  viewClosed('settings');
}

// Re-derives the cached people count and re-renders the Menu sheet's
// Organize section if it's open and the count actually changed (e.g. after a
// background faces.json refresh). Search itself is always reachable from the
// top bar, so there's no FAB state to keep in sync any more.
function refreshPeopleCount() {
  getPeopleStats().then(({ peopleCount }) => {
    const n = peopleCount || null;
    const changed = n !== _peopleCount;
    _peopleCount = n;
    if (changed && infoPopup.style.display !== 'none') renderInfoRows();
  }).catch(e => log('People stats error', e.message));
}

async function openDatedOrphanGrid() {
  const range = getActiveFilterRange();
  const from = range?.from ?? MIN_DATED_TS;
  const to = range?.to ?? UNDATED_TS - 1;
  const total = await countOrphansInRange(from, to);
  if (!total) { showBriefStatus(range ? 'No dated photos without location in this date range.' : 'No dated photos without location.'); return false; }
  const fetcher = (offset, limit) => getOrphansPage(offset, limit, from, to);
  async function reopenSlideshow() {
    const savedIdx = getCurrentSlideshowIndex();
    const t = await countOrphansInRange(from, to);
    if (!t) { showBriefStatus(range ? 'All photos in range have locations!' : 'All photos located!'); return; }
    openLazySlideshow(fetcher, t, { startIndex: Math.min(savedIdx, t - 1) });
  }
  setGeotagHandler(photo => startGeotagging(photo, r => handleEditResult(r, () => {
    if (r.success) { sessionGeotagged++; reloadTopbarCounts(); showBriefStatus(`📍 Geotagged! ${sessionGeotagged} photo${sessionGeotagged > 1 ? 's' : ''} tagged this session`); }
    reopenSlideshow();
  })));
  setFixDateHandler(photo => startFixDate(photo, r => handleEditResult(r, reopenSlideshow)));
  setFixTimeHandler(photo => startFixTime(photo, r => handleEditResult(r, reopenSlideshow)));
  setIgnoreHandler(ignoreOnePhoto);
  setBulkIgnoreHandler(bulkIgnorePhotos);
  await openGrid(fetcher, total, {
    reopen: openDatedOrphanGrid,
    // Every photo in this grid already has a date but no location — "same
    // day" treats every currently-selected tile as an anchor, resolves the
    // (possibly several) distinct calendar days among them, and pulls in
    // every other dated, unlocated photo from each of those days so one pin
    // can be applied to the whole combined batch at once.
    sameDayFetch: async anchors => {
      const ranges = distinctDayRanges(anchors);
      if (!ranges.length) return [];
      const lists = await Promise.all(ranges.map(r => getOrphansInRange(r.from, r.to)));
      const byId = new Map();
      for (const list of lists) for (const p of list) byId.set(p.fileid, p);
      return [...byId.values()];
    },
  });
  return true;
}

infoPopup.addEventListener('click', e => { if (e.target === infoPopup) closeInfoPopup(); });

async function openLocatedUndatedGrid() {
  const total = await countLocatedUndated();
  if (!total) { showBriefStatus('No located photos without a date.'); return false; }
  const fetcher = (offset, limit) => getLocatedUndatedPage(offset, limit);
  async function reopenSlideshow() {
    const savedIdx = getCurrentSlideshowIndex();
    const t = await countLocatedUndated();
    if (!t) { showBriefStatus('All located photos now have dates!'); return; }
    openLazySlideshow(fetcher, t, { startIndex: Math.min(savedIdx, t - 1) });
  }
  setGeotagHandler(photo => startGeotagging(photo, r => handleEditResult(r, () => {
    if (r.success) { sessionGeotagged++; reloadTopbarCounts(); showBriefStatus(`📍 Location updated!`); }
    reopenSlideshow();
  })));
  setFixDateHandler(photo => startFixDate(photo, r => handleEditResult(r, reopenSlideshow)));
  setFixTimeHandler(photo => startFixTime(photo, r => handleEditResult(r, reopenSlideshow)));
  setIgnoreHandler(ignoreOnePhoto);
  setBulkIgnoreHandler(bulkIgnorePhotos);
  await openGrid(fetcher, total, { reopen: openLocatedUndatedGrid });
  return true;
}

// Every cached photo, regardless of category — the "Total" row in Settings.
async function openAllGrid() {
  const total = await countAllNonIgnored();
  if (!total) { showBriefStatus('No photos in cache.'); return false; }
  const fetcher = (offset, limit) => getAllNonIgnoredPage(offset, limit);
  async function reopenSlideshow() {
    const savedIdx = getCurrentSlideshowIndex();
    const t = await countAllNonIgnored();
    if (!t) { showBriefStatus('No photos left in cache.'); return; }
    openLazySlideshow(fetcher, t, { startIndex: Math.min(savedIdx, t - 1) });
  }
  setGeotagHandler(photo => startGeotagging(photo, r => handleEditResult(r, () => {
    if (r.success) { sessionGeotagged++; reloadTopbarCounts(); showBriefStatus(`📍 Location updated!`); }
    reopenSlideshow();
  })));
  setFixDateHandler(photo => startFixDate(photo, r => handleEditResult(r, reopenSlideshow)));
  setFixTimeHandler(photo => startFixTime(photo, r => handleEditResult(r, reopenSlideshow)));
  setIgnoreHandler(ignoreOnePhoto);
  setBulkIgnoreHandler(bulkIgnorePhotos);
  await openGrid(fetcher, total, { reopen: openAllGrid });
  return true;
}

// Photos with both a date and a location — the "Position & Date" row in Settings.
async function openPositionAndDateGrid() {
  const total = await countGeotaggedInRange(MIN_DATED_TS, UNDATED_TS - 1);
  if (!total) { showBriefStatus('No photos with both date and location.'); return false; }
  const fetcher = (offset, limit) => getPositionAndDatePage(offset, limit);
  async function reopenSlideshow() {
    const savedIdx = getCurrentSlideshowIndex();
    const t = await countGeotaggedInRange(MIN_DATED_TS, UNDATED_TS - 1);
    if (!t) { showBriefStatus('No photos left with both date and location.'); return; }
    openLazySlideshow(fetcher, t, { startIndex: Math.min(savedIdx, t - 1) });
  }
  setGeotagHandler(photo => startGeotagging(photo, r => handleEditResult(r, () => {
    if (r.success) { sessionGeotagged++; reloadTopbarCounts(); showBriefStatus(`📍 Location updated!`); }
    reopenSlideshow();
  })));
  setFixDateHandler(photo => startFixDate(photo, r => handleEditResult(r, reopenSlideshow)));
  setFixTimeHandler(photo => startFixTime(photo, r => handleEditResult(r, reopenSlideshow)));
  setIgnoreHandler(ignoreOnePhoto);
  setBulkIgnoreHandler(bulkIgnorePhotos);
  await openGrid(fetcher, total, { reopen: openPositionAndDateGrid });
  return true;
}

function showApp() {
  loginOverlay.style.display = 'none';
  searchOpenBtn.style.display = '';
  menuFab.style.display = '';
  layersBtn.style.display = '';
  pinBrowseBtn.style.display = '';
  authBtn.onclick = async () => {
    closeInfoPopup();
    setStatus('Saving changes to pCloud…', 0);
    // Signing in to another account clears whatever hasn't been uploaded.
    await Promise.race([flushAll().catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
    logout();
    location.reload();
  };
}

const emailInput    = document.getElementById('email');
const passwordInput = document.getElementById('password');

// A different account needs its own password step and code.
function resetTfa() {
  pendingTfaToken = null;
  tfaRejected = false;
  totpInput.value = '';
  totpInput.required = false;
  totpInput.style.display = 'none';
  document.getElementById('trust-device-label').style.display = 'none';
}
emailInput.addEventListener('input', resetTfa);
passwordInput.addEventListener('input', resetTfa);
dcRadios.forEach(r => r.addEventListener('change', resetTfa));

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginBtn.disabled = true;
  loginBtn.textContent = 'Signing in…';
  loginError.textContent = '';
  try {
    // The token from the password step expires, so after a rejected code get a
    // fresh one and use it with the code just entered.
    const retrying = tfaRejected;
    if (retrying) { pendingTfaToken = null; tfaRejected = false; }
    if (!pendingTfaToken) {
      try {
        await loginWithPassword(emailInput.value, passwordInput.value);
      } catch (err) {
        if (!(retrying && err instanceof TwoFactorRequired && err.tfaToken)) throw err;
        pendingTfaToken = err.tfaToken;
      }
    }
    if (pendingTfaToken) {
      try {
        await loginWithTFA(pendingTfaToken, totpInput.value, document.getElementById('trust-device').checked);
      } catch (err) { tfaRejected = true; throw err; }
    }
    await finishSignIn();
  } catch (err) {
    if (err instanceof TwoFactorRequired) {
      pendingTfaToken = err.tfaToken;
      totpInput.style.display = '';
      totpInput.required = true;
      document.getElementById('trust-device-label').style.display = '';
      totpInput.focus();
      if (err.tfaToken) {
        loginError.textContent = 'Enter the code from your authenticator app.';
        log('2FA required', { tfaToken: err.tfaToken.slice(0, 8) + '…' });
      } else {
        loginError.textContent = 'pCloud did not return a TFA token — try the "Paste token" option below.';
        log('2FA required but no token in response');
      }
    } else {
      loginError.textContent = err.message;
      log('Login error', err.message);
    }
    loginBtn.disabled = false;
    loginBtn.textContent = 'Sign in';
  }
});

// Lets a just-set status message actually paint before a synchronous,
// CPU-heavy call blocks the main thread (e.g. the marker-cluster pass below).
const nextFrame = () => new Promise(r => requestAnimationFrame(r));

let startScanInProgress = false;
async function startScan() {
  if (startScanInProgress) return;
  startScanInProgress = true;
  // Load cached markers first — no network needed, works immediately after wake.
  showBriefStatus('Loading cache…', 30000);
  setProgress(0);
  const _startupStart = Date.now();
  const _savedStartupMs = Number(localStorage.getItem(STARTUP_TIMING_KEY) || 0);
  if (_savedStartupMs > 200) _startStartupAnimation(_savedStartupMs);
  let cached = await getAllCached();
  if (cached.length === 0 || isCacheIncomplete()) {
    setStatus('Downloading index from pCloud…', 0);
    const n = await loadPhotoIndex();
    if (n > 0) {
      setStatus(`Index downloaded — ${n} entries. Loading…`, 0);
      cached = await getAllCached();
    }
  }
  let cachedGeo = 0, cachedLocatedUndated = 0, cachedDated = 0, cachedUnknown = 0, cachedIgnored = 0;
  const toMigrate = [];
  const geoToAdd  = [];
  for (const p of cached) {
    if (p.ignored) { cachedIgnored++; }
    else if (p.lat != null) {
      geoToAdd.push(p);
      cachedGeo++;
      if (!hasDate(p.ts)) cachedLocatedUndated++;
    }
    else { toMigrate.push(p); if (p.ts != null) cachedDated++; else cachedUnknown++; }
  }
  // One batch call: markercluster does a single cluster pass with chunkedLoading
  // instead of N individual addLayer() calls that each trigger a full re-cluster.
  if (geoToAdd.length) {
    setStatus(`Placing ${geoToAdd.length} pin${geoToAdd.length === 1 ? '' : 's'} on the map…`, 0);
    await nextFrame();
  }
  bulkAddMarkers(geoToAdd);
  topbarGeotagged      = cachedGeo;
  topbarLocatedUndated = cachedLocatedUndated;
  topbarDated          = cachedDated;
  topbarUnknown        = cachedUnknown;
  topbarTotal          = cached.length - cachedIgnored;
  topbarIgnored        = cachedIgnored;

  // Populate orphan store in one transaction so the No-location / No-date buttons work immediately.
  if (toMigrate.length > 0) {
    setStatus(`Indexing ${toMigrate.length} photo${toMigrate.length === 1 ? '' : 's'} without location…`, 0);
    try { await bulkPutOrphans(toMigrate); }
    catch (e) { log('orphan migration error', e.message); }
  }

  setStatus('Syncing video metadata & ignored list…', 0);
  await applyVideoMeta().catch(e => log('VideoMeta apply error', e.message));
  await applyIgnored().catch(e => log('Ignored apply error', e.message));
  // Faces mirror sync runs in the background — 4.5 MB download on first run.
  _lastFacesRefresh = Date.now(); // primes the resume-listener cooldown
  refreshFaces()
    .then(refreshPeopleCount) // enables/grays the Persons FAB once resolved, without waiting for Settings to be opened
    .catch(e => log('Faces refresh error', e.message));
  refreshLocations()
    .catch(e => log('Locations refresh error', e.message));
  refreshFlags().catch(e => log('Flags refresh error', e.message));

  _stopStartupAnimation();
  localStorage.setItem(STARTUP_TIMING_KEY, String(Date.now() - _startupStart));
  setProgress(100);
  setTimeout(() => setProgress(0), 500);
  showBriefStatus(cached.length > 0
    ? `Cache loaded — ${cachedGeo} geotagged, ${cached.length - cachedGeo} without location.`
    : 'Cache empty — open the menu and pick a folder to scan.');

  // Populate folder picker — a network failure here shouldn't affect the already-loaded markers.
  try {
    await populateFolderPicker();
  } catch (e) {
    log('folder picker error', e.message);
    showBriefStatus(`Could not load folders: ${e.message}`);
  }
  startScanInProgress = false;
}

// Offers to pick interrupted bulk work back up after an app kill the
// background-sync service didn't manage to prevent (OS memory pressure can
// still win). Runs after startScan so the cache lookups have something to find.
async function checkPendingBulkResume() {
  await checkPendingBulkGeotagResume(() => reloadTopbarCounts());
  await checkPendingBulkFixDateResume(() => reloadTopbarCounts());
  await checkPendingPhotoEditResume(() => reloadTopbarCounts());
  // Not a resume in the same sense as the three above (nothing was
  // interrupted mid-flight to offer resuming) — just: the app may have just
  // been launched by an incoming share.
  await checkPendingShare(() => reloadTopbarCounts());
}

// Per-scan organize state. Reset at the start of each scan.
let _organizeRoot = null;  // Photos/ folderid (null = organize not ready)

let scanOperationInProgress = false;

// True only for pCloud auth-failure result codes (1000 log in required,
// 2000 log in failed, 2094/2095 invalid auth). Matching bare substrings like
// '2000' would also hit "Request timed out after 20000ms".
function isAuthError(e) {
  return /pCloud (1000|2000|2094|2095):/.test(e?.message ?? '');
}

async function runScan() {
  if (scanOperationInProgress) { showBriefStatus('A scan is already in progress.'); return; }
  scanOperationInProgress = true;
  scanCancelled = false;
  stopScanBtn.style.display = '';
  stopScanBtn.disabled = false;
  stopScanBtn.textContent = '■';
  setProgress(0);
  try {
    await scan();
  } catch (e) {
    if (isAuthError(e)) {
      logout();
      setStatus('Session expired — please reconnect.');
      location.reload();
    } else {
      setStatus(`Error: ${e.message}`);
    }
    console.error(e);
  } finally {
    stopScanBtn.style.display = 'none';
    scanOperationInProgress = false;
  }
}

async function runRebuild() {
  if (scanOperationInProgress) { showBriefStatus('A scan is already in progress — stop it first.'); return; }
  scanOperationInProgress = true;
  scanCancelled = false;
  stopScanBtn.style.display = '';
  stopScanBtn.disabled = false;
  stopScanBtn.textContent = '■';
  setProgress(0);
  try {
    await rebuildScan();
  } catch (e) {
    if (isAuthError(e)) {
      logout();
      setStatus('Session expired — please reconnect.');
      location.reload();
    } else {
      setStatus(`Rebuild error: ${e.message}`);
    }
    console.error(e);
  } finally {
    stopScanBtn.style.display = 'none';
    scanOperationInProgress = false;
  }
}

async function rebuildScan() {
  let wakeLock = null;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}

  const root = await getMapphoRoot();

  setStatus('Discovering files in Photos/…', 0);
  // Listed in full before anything local is touched, so going offline or
  // stopping here leaves the library exactly as it was.
  const allFiles = [];
  for await (const file of listImages(root, null, { strict: true })) {
    if (scanCancelled) break;
    allFiles.push(file);
    setStatus(`Discovering… ${allFiles.length} files found`, 0);
  }
  const total = allFiles.length;
  log('Rebuild', `${total} files found in Photos/`);
  setProgress(0);
  if (scanCancelled || !total) {
    setStatus(scanCancelled ? 'Rebuild stopped — nothing was changed.' : 'No photos found in Photos/ — nothing was changed.');
    try { wakeLock?.release(); } catch {}
    return;
  }

  // Clear EXIF cache and markers — we are rebuilding from Photos/ as source of
  // truth. The old records are kept aside for files that don't get re-read.
  const previous = new Map((await getAllCached()).filter(r => !r.ignored).map(r => [r.fileid, r]));
  const wasIncomplete = isCacheIncomplete();
  setCacheIncomplete(true); // cleared below; stays set if the app is killed midway
  await Promise.all([clearNonIgnored(), clearOrphans()]);
  clearMarkers();
  closeFilter(); // clearMarkers dropped the date filter; don't leave its panel showing one

  // Process files for EXIF — already in Photos/, do not re-organise.
  _organizeRoot = null;
  _rebuildSeenHashes = new Set();
  const stats = { scanned: 0, geotagged: 0, dated: 0, completed: 0, cached: 0 };
  const pool = new Set(), inFlight = new Map(), failedFiles = [];
  try {
    await processFiles(allFiles, total, stats, pool, inFlight, failedFiles);
    await Promise.all(pool);
  } finally {
    _rebuildSeenHashes = null;
  }
  // Files that failed or weren't reached before Stop keep their old record.
  const unread = [...failedFiles, ...allFiles.slice(stats.scanned)];
  const kept   = unread.map(f => previous.get(f.fileid)).filter(Boolean);
  await bulkPutCached(kept);
  await bulkPutOrphans(kept.filter(r => r.lat == null));
  bulkAddMarkers(kept.filter(r => r.lat != null));
  const stillMissing = failedFiles.filter(f => !previous.has(f.fileid));
  // If the cache was already incomplete, a file we couldn't read may be one
  // only index.json knows about; leave the flag for the next launch to merge.
  setCacheIncomplete(wasIncomplete && kept.length < unread.length);

  // stats.cached during rebuild = files skipped by the hash-dedup check (Photos/ content duplicates).
  const dupCount = stats.cached;

  // Rebuild hash index from scratch (ignore any stale JSON).
  resetOrganizeState();
  setStatus('Rebuilding Photos index…', 0);
  setProgress(0);
  await loadOrganizeIndex(root, n => {
    setStatus(`Rebuilding Photos index… ${n} / ${total}`, 0);
    if (total > 0) setProgress((n / total) * 100);
  }, { forceRebuild: true });
  flushOrganizeIndex();
  flushPhotoIndex(root);
  await flushAll();

  await reloadTopbarCounts();
  applyVideoMeta().catch(e => log('VideoMeta apply error', e.message));
  applyIgnored().catch(e => log('Ignored apply error', e.message));
  const manualNote = sessionGeotagged > 0 ? ` + ${sessionGeotagged} manually tagged` : '';
  const keptNote = kept.length > 0 ? ` (${kept.length} not re-read, previous data kept)` : '';
  const dupNote = dupCount > 0 ? ` (${dupCount} content-duplicate file${dupCount === 1 ? '' : 's'} in Photos/ skipped)` : '';
  if (scanCancelled) {
    setStatus(`Rebuild stopped — ${stats.geotagged + sessionGeotagged} geotagged, ${stats.completed} processed${manualNote}${keptNote}${dupNote}.`);
    setProgress(0);
  } else {
    setStatus(`Rebuild done — ${stats.geotagged + sessionGeotagged} geotagged, ${total} total${manualNote}${keptNote}${dupNote}.`);
    setProgress(100);
    setTimeout(() => setProgress(0), 1000);
  }

  if (stillMissing.length > 0) {
    log('Rebuild errors', `${failedFiles.length} files failed, ${stillMissing.length} with no previous data`);
    retryQueue = stillMissing;
    retryContext = { prevStats: { ...stats }, prevTotal: total };
    updateRetryBtn();
    showRetryDialog(stillMissing);
  }

  try { wakeLock?.release(); } catch {}
}

// Returns true on success, false on network/download failure (file not written to DB so retry works).
async function processFile(file, stats) {
  // Fast path: file already organised into Photos/ — it's a duplicate in the source folder.
  if (_organizeRoot && isHashOrganized(normHash(file.hash))) {
    stats.cached++;
    log(`${file.name} [organized duplicate]`, 'skipped');
    return true;
  }

  // During rebuild (_organizeRoot=null, _rebuildSeenHashes active), skip content-duplicate files
  // in Photos/ (same hash = same bytes). Photos/ should never have two files with the same content,
  // but it can happen when the repair tool creates conflict-renamed copies alongside originals.
  if (_organizeRoot === null && _rebuildSeenHashes !== null && file.hash) {
    const h = normHash(file.hash);
    if (h) {
      if (_rebuildSeenHashes.has(h)) {
        stats.cached++;
        log(`${file.name} [rebuild hash duplicate]`, 'skipped — same content as a previously processed Photos/ file');
        return true;
      }
      _rebuildSeenHashes.add(h);
    }
  }

  const hit = await getCached(file.fileid);
  if (hit) {
    if (hit.ignored) return true;
    stats.cached++;
    log(`${file.name} [cached]`, hit.lat != null ? `GPS: ${hit.lat.toFixed(4)}, ${hit.lng.toFixed(4)}` : 'no GPS');
    if (hit.lat != null) { stats.geotagged++; addMarker(hit); }
    return true;
  }
  let exif;
  try {
    const isHeic = /\.heic$/i.test(file.name);
    const isMP4  = isVideo(file.name);
    if (isMP4) {
      const buf = await fetchMoov(await fetchFileHead(file.fileid), (from, to) => fetchFileRange(file.fileid, from, to));
      if (buf) log(`${file.name}`, `buffer: ${buf.byteLength}B`);
      exif = extractMP4Meta(buf);
      if (!exif.ts) { const ts = parseDateFromFilename(file.name); if (ts) exif.ts = ts; }
    } else {
      const buf = isHeic ? null : await fetchFileHead(file.fileid);
      if (buf) log(`${file.name}`, `buffer: ${buf.byteLength}B`);
      exif = await extractEXIF(buf, file.fileid, file.name);
    }
    log(`${file.name} → GPS`, exif.lat != null ? `${exif.lat.toFixed(4)},${exif.lng.toFixed(4)}` : 'null');
  } catch (e) {
    log(`${file.name} ERROR`, e.message);
    if (e.message.includes('timed out')) await new Promise(r => setTimeout(r, 3000));
    return false;
  }
  const hasGps = exif.lat != null && !isNaN(exif.lat) && exif.lng != null && !isNaN(exif.lng);
  const record = { fileid: file.fileid, name: file.name, lat: hasGps ? exif.lat : null, lng: hasGps ? exif.lng : null, ts: exif.ts ?? null, hash: file.hash != null ? String(file.hash) : null, rotation: exif.rotation ?? null };

  // organizeFile serializes its own name-pick + rename internally now (it
  // has to, since bulk geotag/fix-date can run edits concurrently too) —
  // concurrent processFile workers no longer need to coordinate a lock here.
  if (_organizeRoot) {
    const newName = await organizeFile(record, _organizeRoot);
    if (newName) {
      record.name = newName;
      updateMarkerName(record.fileid, newName);
    }
  }

  await putCached(record);
  if (hasGps) { stats.geotagged++; addMarker(record); }
  else { if (record.ts != null) stats.dated++; await putOrphan(record); }
  return true;
}

async function scan() {
  const stats = { scanned: 0, geotagged: 0, dated: 0, completed: 0, cached: 0 };
  const pool = new Set();
  const inFlight = new Map();

  const folders = getSelectedFolders();
  log('Scanning folders', folders.map(f => `${f.name ?? '/'} (id=${f.id})`).join(', '));

  // Phase 1: BFS all selected folders to discover the full file list
  setStatus('Discovering files…');
  const organizedFolderId = await findMapphoRootIfExists();
  const allFiles = [];
  outer: for (const { id: folderId, name: folderName } of folders) {
    if (scanCancelled) break;
    log('Discovering', `${folderName ?? '/'} (id=${folderId})`);
    for await (const file of listImages(folderId, organizedFolderId)) {
      if (scanCancelled) break outer;
      allFiles.push(file);
      setStatus(`Discovering… ${allFiles.length} files found`);
    }
  }
  const total = allFiles.length;
  log('Discovery done', `${total} JPEG files`);
  setProgress(0);

  // Initialise organize index before Phase 2 so each processFile can move files
  // immediately. If it can't be loaded, stop: files cached without being
  // organized would be skipped by every later scan.
  _organizeRoot = null;
  const organizeRoot = await getMapphoRoot();
  resetOrganizeState();
  setStatus('Loading Photos index…', 0);
  await loadOrganizeIndex(organizeRoot, n => setStatus(`Loading Photos index… ${n} entries`, 0));
  _organizeRoot = organizeRoot;
  log('Organize', `index ready — ${total} files to process`);

  // Phase 2: process with accurate progress bar
  const failedFiles = [];
  await processFiles(allFiles, total, stats, pool, inFlight, failedFiles);

  log('Drain', `waiting for: ${[...inFlight.values()].join(', ') || 'none'}`);
  await Promise.all(pool);

  // Schedule uploads for hash index and photo index, then force-flush immediately.
  flushOrganizeIndex();
  flushPhotoIndex(organizeRoot);
  _organizeRoot = null;
  flushAll().catch(e => log('Sync flush error', e.message));

  await reloadTopbarCounts();
  applyVideoMeta().catch(e => log('VideoMeta apply error', e.message));
  applyIgnored().catch(e => log('Ignored apply error', e.message));
  const manualNote = sessionGeotagged > 0 ? ` + ${sessionGeotagged} manually tagged` : '';
  if (scanCancelled) {
    setStatus(`Stopped — ${stats.geotagged + sessionGeotagged} geotagged out of ${stats.completed} scanned${manualNote} (${total - stats.completed} remaining).`);
    setProgress(0);
  } else {
    setStatus(`Done — ${stats.geotagged + sessionGeotagged} geotagged out of ${total}${manualNote}.`);
    setProgress(100);
    setTimeout(() => setProgress(0), 1000);
  }

  if (failedFiles.length > 0) {
    log('Scan errors', `${failedFiles.length} files failed`);
    retryQueue = failedFiles;
    retryContext = { prevStats: { ...stats }, prevTotal: total, organizeRoot };
    updateRetryBtn();
    showRetryDialog(failedFiles);
  }
}

// Adaptive concurrency: start at MAX_CONCURRENCY and react to the failure rate
// over a rolling window — halve on a high failure rate (likely bandwidth
// contention or congestion), creep back up by one on a clean window.
const MIN_CONCURRENCY = 2;
const MAX_CONCURRENCY = 6;
const CONCURRENCY_WINDOW = 10;
const HIGH_FAILURE_RATE = 0.4;
const LOW_FAILURE_RATE  = 0.1;

async function processFiles(files, total, stats, pool, inFlight, failedFiles) {
  let concurrency = MAX_CONCURRENCY;
  const recentOutcomes = [];

  const diagTimer = setInterval(() => {
    if (inFlight.size > 0)
      log('in-flight', `${inFlight.size} pending: ${[...inFlight.values()].join(', ')}`);
  }, 15000);

  // try/finally so the diagnostic interval is always cleared — otherwise a
  // throw out of the loop (e.g. waitForVisible rejecting) would leave it
  // firing every 15s for the rest of the app's life.
  try {
    // Pause while the app is backgrounded. Android throttles the WebView JS
    // thread and may abort CapacitorHttp requests when backgrounded, so wait for
    // visibility before dispatching each new file; in-flight requests (already on
    // native threads) can finish cleanly without new ones piling up behind them.
    for (const file of files) {
      await waitForVisible();
      if (scanCancelled) break;
      stats.scanned++;
      setScanStatus(stats.scanned, stats.geotagged, stats.dated, total, stats.cached);

      // One file's error (say, a failed rename) must not end the whole scan.
      const p = processFile(file, stats).catch(e => {
        log(`${file.name} ERROR`, e.message);
        return false;
      }).then(ok => {
        if (!ok) failedFiles.push(file);

        recentOutcomes.push(ok);
        if (recentOutcomes.length >= CONCURRENCY_WINDOW) {
          const failureRate = recentOutcomes.filter(o => !o).length / recentOutcomes.length;
          if (failureRate > HIGH_FAILURE_RATE && concurrency > MIN_CONCURRENCY) {
            concurrency = Math.max(MIN_CONCURRENCY, Math.floor(concurrency / 2));
            log('Adaptive concurrency', `failure rate ${Math.round(failureRate * 100)}% — lowering to ${concurrency}`);
          } else if (failureRate < LOW_FAILURE_RATE && concurrency < MAX_CONCURRENCY) {
            concurrency++;
            log('Adaptive concurrency', `failure rate ${Math.round(failureRate * 100)}% — raising to ${concurrency}`);
          }
          recentOutcomes.length = 0;
        }
      }).finally(() => {
        pool.delete(p);
        inFlight.delete(p);
        stats.completed++;
        setProgress((stats.completed / total) * 100);
        setScanStatus(stats.scanned, stats.geotagged, stats.dated, total, stats.cached);
      });
      pool.add(p);
      inFlight.set(p, file.name);

      if (pool.size >= concurrency) await Promise.race(pool);
    }
  } finally {
    clearInterval(diagTimer);
  }
}

function updateRetryBtn() {
  const btn = document.getElementById('retry-info-btn');
  if (!btn) return;
  if (retryQueue.length === 0) {
    btn.style.display = 'none';
  } else {
    btn.textContent = `⚠ ${retryQueue.length} files failed — Retry`;
    btn.style.display = '';
  }
}

function showRetryDialog(files) {
  document.getElementById('retry-dialog')?.remove();
  const dialog = document.createElement('div');
  dialog.id = 'retry-dialog';
  dialog.innerHTML = `
    <div id="retry-box">
      <p>${files.length} file${files.length > 1 ? 's' : ''} failed and ${files.length > 1 ? 'were' : 'was'} skipped.</p>
      <div id="retry-actions">
        <button id="retry-yes">Retry</button>
        <button id="retry-copy">Copy list</button>
        <button id="retry-no">Later</button>
        <button id="retry-discard">Discard list</button>
      </div>
    </div>`;
  document.body.appendChild(dialog);
  const closeDialog = () => { dialog.remove(); viewClosed('retry'); };
  viewOpened('retry', { close: closeDialog }); // back = Later

  document.getElementById('retry-no').addEventListener('click', closeDialog);
  document.getElementById('retry-discard').addEventListener('click', () => {
    closeDialog();
    retryQueue = [];
    updateRetryBtn();
  });
  document.getElementById('retry-copy').addEventListener('click', async () => {
    const text = files.map(f => f.name).join('\n');
    await navigator.clipboard.writeText(text);
    const btn = document.getElementById('retry-copy');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy list'; }, 2000);
  });
  document.getElementById('retry-yes').addEventListener('click', async () => {
    closeDialog();
    if (scanOperationInProgress) { showBriefStatus('A scan is already in progress.'); return; }
    scanOperationInProgress = true;
    const ctx = retryContext;
    const total = ctx?.prevTotal ?? files.length;
    const succeeded = total - files.length;
    const stats = ctx?.prevStats
      ? { ...ctx.prevStats, completed: succeeded, scanned: succeeded }
      : { scanned: 0, geotagged: 0, dated: 0, completed: 0, cached: 0 };
    const pool = new Set(), inFlight = new Map(), stillFailed = [];
    scanCancelled = false;
    stopScanBtn.style.display = '';
    stopScanBtn.disabled = false;
    stopScanBtn.textContent = '■';
    setProgress((stats.completed / total) * 100);
    _organizeRoot = ctx?.organizeRoot ?? null;
    try {
      await processFiles(files, total, stats, pool, inFlight, stillFailed);
      await Promise.all(pool);
    } finally {
      _organizeRoot = null;
      flushOrganizeIndex();
      flushPhotoIndex();
      stopScanBtn.style.display = 'none';
      scanOperationInProgress = false;
    }
    await reloadTopbarCounts();
    retryQueue = stillFailed;
    retryContext = stillFailed.length > 0 ? { prevStats: { ...stats }, prevTotal: total, organizeRoot: ctx?.organizeRoot } : null;
    updateRetryBtn();
    if (stillFailed.length === 0) { setProgress(100); setTimeout(() => setProgress(0), 1000); }
    else setProgress((stats.completed / total) * 100);
    log('Retry done', `${stillFailed.length} still failing after retry`);
    if (stillFailed.length > 0) showRetryDialog(stillFailed);
  });
}

async function main() {
  handleCallback();
  startSyncTimer();
  initMap();
  setAfterDeleteCallback(fileid => { removeGridItem(fileid); flushPhotoIndex(); reloadTopbarCounts(); });
  setAfterBulkEditCallback(() => reloadTopbarCounts());
  setEditAppliedHandler(syncOpenViews);
  document.getElementById('retry-info-btn').addEventListener('click', () => {
    closeInfoPopup();
    if (retryQueue.length > 0) showRetryDialog(retryQueue);
  });

  setGeotagHandler(geotagThenResume);
  setFixDateHandler(fixDateThenResume);
  setFixTimeHandler(fixTimeThenResume);
  setBulkFixDateHandler((photos, cb) => startBulkFixDate(photos, cb));
  setGeotagStatusFn(setStatus);
  setGeotagProgressFn(setProgress);
  setFixDateStatusFn(setStatus);
  setFixDateProgressFn(setProgress);
  setFixDateBriefStatusFn(showBriefStatus);
  setFixDateReloadCountsFn(reloadTopbarCounts);
  setPhotoEditStatusFn(setStatus);
  setPhotoEditProgressFn(setProgress);
  setEditHandler((photo, thumbSrc) => {
    openPhotoEdit(photo, thumbSrc, ({ newFileid, newThumb }) => {
      // Cache, marker, grid and slideshow already point at the new fileid (see
      // applyPhotoEditToPhoto and syncOpenViews); what's left is the pixels.
      updateGridItem(newFileid, {}, newThumb);
      refreshSlideshowImage(newFileid, newThumb);
      reloadTopbarCounts();
      flushPhotoIndex();
      showBriefStatus('✅ Photo saved');
    });
  });
  // Live "go check now" signal for a share arriving while already running —
  // checkPendingBulkResume's own checkPendingShare call is what actually
  // covers cold start (see MediaExchangePlugin's handleOnNewIntent comment).
  listenForShares(() => appReady, () => reloadTopbarCounts());

  // Handlers for map marker slideshow.
  setMarkerGeotagHandler(geotagThenResume);
  setMarkerFixDateHandler(fixDateThenResume);
  setMarkerFixTimeHandler(fixTimeThenResume);
  setMarkerIgnoreHandler(ignoreOnePhoto);
  setMarkerBulkIgnoreHandler(bulkIgnorePhotos);

  if (!getToken()) return; // login form is shown

  try { await finishSignIn(); }
  catch (err) { loginError.textContent = err.message; }
}

// Common to every way of signing in, and to starting up signed in.
async function finishSignIn() {
  if (await checkAccount()) { location.reload(); return; }
  showApp();
  await enterApp();
}

let appReady = false;
async function enterApp() {
  await startScan();
  setupFacesResumeSync();
  appReady = true;
  await checkPendingBulkResume();
}

const FACES_RESUME_COOLDOWN_MS = 2 * 60 * 1000; // avoid re-checking on every brief app-switch
let _lastFacesRefresh = 0;

// The external tool runs on a laptop, not the phone — the only way the app
// learns a fresh faces.json exists is by checking on resume. A plain startup
// check (already done in startScan) misses regenerations that happen while
// the app is merely backgrounded, not fully restarted.
function setupFacesResumeSync() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!getToken()) return;
    const now = Date.now();
    if (now - _lastFacesRefresh < FACES_RESUME_COOLDOWN_MS) return;
    _lastFacesRefresh = now;
    log('Faces', 'app resumed — checking for a newer faces.json');
    refreshFaces()
      .then(refreshPeopleCount)
      .catch(e => log('Faces refresh error', e.message));
    refreshLocations()
      .catch(e => log('Locations refresh error', e.message));
    refreshFlags().catch(e => log('Flags refresh error', e.message));
  });
}

main();
