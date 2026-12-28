import { registerPlugin } from '@capacitor/core';
import { base64ToArrayBuffer } from './pcloud.js';
import { extractEXIF } from './exif.js';
import { importNewFile, flushOrganizeIndex } from './organize.js';
import { putCached, putOrphan } from './db.js';
import { hasDate } from './dayrange.js';
import { addMarker } from './map.js';
import { flushPhotoIndex } from './photoindex.js';
import { startBackgroundSync, updateBackgroundSync, stopBackgroundSync } from './backgroundsync.js';
import { BULK_CONCURRENCY } from './editqueue.js';
import { showStatus } from './status.js';
import { log } from './log.js';

// Native (Android-only) bridge to MediaExchangePlugin.java's share-receiving
// side — see that plugin's own comments. Mappho is registered as an
// ACTION_SEND/ACTION_SEND_MULTIPLE target for image/*, so another app's
// share sheet (Gallery, Files, ...) can hand photos to Mappho the same way
// it would hand them to any other app.
const MediaExchange = registerPlugin('MediaExchange');

// Unlike bulk geotag/fix-date/photo-edit/external-edit, this deliberately
// does NOT go through editqueue.js: that engine's resume-after-kill is keyed
// on re-deriving an existing photo from the cache by fileid, which doesn't
// fit "resume an upload that never got a fileid because we hadn't uploaded
// it yet." Import is not resumable across an app kill — the shared bytes
// only ever live in JS memory here, and a share-import is typically small/
// fast next to a bulk geotag run, so a second, differently-shaped resume
// mechanism isn't worth building for it. It does still reuse
// backgroundsync.js directly (a generic, reference-counted module regardless
// of shape) so a multi-photo share survives being backgrounded mid-upload.

const plural = n => `${n} photo${n === 1 ? '' : 's'}`;

async function importOnePhoto(item) {
  const { buf, filename } = item;
  const exif = await extractEXIF(buf, null, filename);
  const hasGps = exif.lat != null;
  const ts = hasDate(exif.ts) ? exif.ts : null;

  const { fileid, name, hash, duplicate } = await importNewFile({ buf, filename, ts });
  if (duplicate) { log('Import', `${filename}: already in the library as ${name}`); return { duplicate: true }; }

  // Matches the exact record shape a normal scan builds (main.js's
  // processFile) — ts: null (not UNDATED_TS) for the cache; putOrphan
  // applies its own UNDATED_TS fallback internally.
  const record = {
    fileid, name,
    lat: hasGps ? exif.lat : null,
    lng: hasGps ? exif.lng : null,
    ts: ts ?? null,
    hash: hash ?? null,
    rotation: null,
  };
  await putCached(record);
  if (hasGps) addMarker(record);
  else await putOrphan(record);
  return { duplicate: false };
}

// items: [{ buf: ArrayBuffer, filename: string }]. `onDone` receives
// { success, count, failed } once every item has settled (no retry-round
// concept here, unlike editqueue.js — a failed import is just reported;
// re-sharing the photo is the retry).
export async function importSharedPhotos(items, onDone) {
  if (!items.length) { onDone?.({ success: false, count: 0, failed: 0 }); return; }

  const protectedRun = await startBackgroundSync('Mappho — importing', `Importing… 0/${items.length}`);
  const bgNote = protectedRun ? '' : ' — keep Mappho open, background sync unavailable';

  let ok = 0, failed = 0, duplicates = 0, done = 0;
  showStatus(`📥 Importing ${plural(items.length)}…${bgNote}`, 0);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const item = items[nextIndex++];
      log('Import', item.filename);
      try {
        if ((await importOnePhoto(item)).duplicate) duplicates++;
        else ok++;
      } catch (e) {
        failed++;
        log('Import error', `${item.filename}: ${e.message}`);
      }
      done++;
      showStatus(`📥 Importing… ${done}/${items.length}${bgNote}`, 0);
      updateBackgroundSync('Mappho — importing', `Importing… ${done}/${items.length}${bgNote}`);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, items.length) }, worker));
  } finally {
    flushOrganizeIndex();
    flushPhotoIndex();
    stopBackgroundSync();
  }
  const notes = [
    duplicates ? `${duplicates} already in your library` : '',
    failed ? `${failed} failed — share again to retry` : '',
  ].filter(Boolean).join(', ');
  showStatus(`${failed ? '⚠️' : '📥'} Imported ${plural(ok)}${notes ? ` (${notes})` : ''}`, failed ? 10000 : 6000);
  onDone?.({ success: ok > 0, count: ok, failed });
}

// Pulls whatever photo(s) were shared into Mappho — via the OS share sheet,
// received natively before this ever runs (see MediaExchangePlugin's
// handleOnNewIntent) — and imports them. Called once at startup, and again
// whenever the plugin's 'shareReceived' event fires while already running.
export async function checkPendingShare(onDone) {
  const result = await MediaExchange.getPendingShare().catch(() => null);
  if (result?.unreadable) showStatus(`❌ ${plural(result.unreadable)} shared to Mappho could not be read.`, 8000);
  const items = result?.items;
  if (!items?.length) return;
  try {
    const decoded = items.map(({ base64Data, filename }) => ({ buf: base64ToArrayBuffer(base64Data), filename }));
    await importSharedPhotos(decoded, onDone);
  } catch (e) {
    log('Import error', e.message);
    showStatus(`❌ Import failed: ${e.message}`, 8000);
  }
}

// Same "swallow, don't throw" contract as every other native-plugin call in
// backgroundsync.js — addListener rejects outright (an unhandled rejection,
// not just a resolved-with-error) if MediaExchange isn't implemented on this
// platform, which is never true on a real Android build but is true for the
// web dev server this app is also previewed in.
// `isReady` is false until the user is signed in and the cache is loaded; a
// share arriving before that stays pending for the startup check.
export function listenForShares(isReady, onDone) {
  MediaExchange.addListener('shareReceived', () => { if (isReady()) checkPendingShare(onDone); })
    .catch(e => log('Import', `listenForShares unavailable: ${e.message}`));
}
