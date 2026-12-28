// The list of photos hidden from normal browsing.
import { getCached, putCached, deleteOrphan } from './db.js';
import { removeMarker } from './map.js';
import { createSidecar } from './sidecar.js';
import { log } from './log.js';

const sidecar = createSidecar({
  label: 'Ignored',
  filename: 'ignored.json',
  contentKey: 'mappho_ignored_content',
  parse: data => {
    if (!Array.isArray(data?.fileids)) throw new Error('malformed ignored.json');
    return data.fileids.map(id => [String(id), true]);
  },
  serialize: entries => ({ version: 1, fileids: [...entries.keys()].map(Number) }),
});

export function setIgnoredEntry(fileid) {
  return sidecar.set(fileid, true);
}

export function removeIgnoredEntry(fileid) {
  return sidecar.remove(fileid);
}

// Re-applies ignored flags to any cache records that lost them (e.g. after
// a cache rebuild). Called on startup and after every scan/rebuild.
export async function applyIgnored() {
  let applied = 0;
  for (const [idStr] of await sidecar.entries()) {
    const fileid = Number(idStr);
    const cached = await getCached(fileid);
    if (!cached || cached.ignored) continue;
    await putCached({ ...cached, ignored: 1 });
    await deleteOrphan(fileid);
    removeMarker(fileid);
    applied++;
  }
  if (applied) log('Ignored', `applied ${applied} ignored flags`);
}
