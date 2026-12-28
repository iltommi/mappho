// GPS/date set by hand on videos, which have no EXIF to write it to.
import { getCached, putCached, deleteOrphan } from './db.js';
import { addMarker } from './map.js';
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

export function setVideoMetaEntry(fileid, { lat, lng, ts }) {
  return sidecar.set(fileid, { lat, lng, ts });
}

export function removeVideoMetaEntry(fileid) {
  return sidecar.remove(fileid);
}

// Applies stored GPS to any cache records that still have lat==null.
// Called on startup and after each scan so manually-tagged videos
// survive cache reloads without a full backup/restore.
export async function applyVideoMeta() {
  let applied = 0;
  for (const [idStr, { lat, lng, ts }] of await sidecar.entries()) {
    const fileid = Number(idStr);
    const cached = await getCached(fileid);
    if (!cached || cached.lat != null) continue;
    const updated = { ...cached, lat, lng, ts: ts ?? cached.ts };
    await putCached(updated);
    await deleteOrphan(fileid);
    addMarker(updated);
    applied++;
  }
  if (applied) log('VideoMeta', `applied ${applied} GPS entries`);
}
