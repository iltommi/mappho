// GPS/date set by hand on videos, which have no EXIF to write it to.
import { getCached, putCached, putOrphan, deleteOrphan } from './db.js';
import { addMarker, removeMarker } from './map.js';
import { createSidecar } from './sidecar.js';
import { log } from './log.js';

const sidecar = createSidecar({
  label: 'VideoMeta',
  filename: 'temporary-meta.json',
  contentKey: 'mappho_videometa_content',
  parse: data => {
    if (!data?.entries || typeof data.entries !== 'object') throw new Error('malformed temporary-meta.json');
    return Object.entries(data.entries);
  },
  serialize: entries => ({ version: 1, entries: Object.fromEntries(entries) }),
});

// Merges { lat, lng, ts } into the video's entry. Pass dateFixed when the user
// set the date by hand, so it wins over the date read from the file.
export async function setVideoMetaEntry(fileid, patch) {
  return sidecar.set(fileid, { ...await sidecar.get(fileid), ...patch });
}

export function removeVideoMetaEntry(fileid) {
  return sidecar.remove(fileid);
}

// Applies stored GPS to cache records that have none, and hand-set dates to
// any that differ. Called on startup and after each scan so manually tagged
// videos survive a rebuild.
export async function applyVideoMeta() {
  let applied = 0;
  for (const [idStr, { lat, lng, ts, dateFixed }] of await sidecar.entries()) {
    const fileid = Number(idStr);
    const cached = await getCached(fileid);
    if (!cached) continue;
    const needGps  = cached.lat == null && lat != null;
    const needDate = dateFixed && ts != null && ts !== cached.ts;
    if (!needGps && !needDate) continue;
    const updated = {
      ...cached,
      ...(needGps ? { lat, lng } : {}),
      ts: ts ?? cached.ts,
    };
    await putCached(updated);
    applied++;
    if (updated.ignored) continue;
    if (updated.lat == null) { await putOrphan(updated); continue; }
    await deleteOrphan(fileid);
    removeMarker(fileid);
    addMarker(updated);
  }
  if (applied) log('VideoMeta', `applied ${applied} entries`);
}
