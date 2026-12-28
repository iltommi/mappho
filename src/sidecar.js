// A small JSON file in Photos/ holding metadata that exists nowhere else
// (video GPS, ignored photos), mirrored to localStorage.
//
// The pCloud copy is only ever overwritten once it has actually been read, or
// pCloud has confirmed there isn't one. If it can't be reached, edits are kept
// locally, marked partial, and merged into the remote copy later — treating
// "couldn't load" as "empty" would replace the whole list with the one new edit.
import { uploadJsonToFolder, downloadJsonFile, statByPath, isNotFoundError } from './pcloud.js';
import { getMapphoRoot } from './organize.js';
import { scheduleUpload } from './syncmanager.js';
import { log } from './log.js';

// parse(data) → [[key, value], …], throwing if malformed; serialize(Map) → data.
export function createSidecar({ label, filename, contentKey, parse, serialize }) {
  let entries   = new Map(); // string key → value
  let removed   = new Set(); // keys removed before the remote copy was read
  let complete  = false;     // `entries` includes everything in the remote copy
  let localRead = false;
  let loading   = null;

  function saveLocal() {
    const data = serialize(entries);
    if (!complete) { data.partial = true; data.removed = [...removed]; }
    localStorage.setItem(contentKey, JSON.stringify(data));
  }

  function readLocal() {
    localRead = true;
    const raw = localStorage.getItem(contentKey);
    if (!raw) return;
    try {
      const data = JSON.parse(raw);
      entries  = new Map(parse(data));
      removed  = new Set(data.removed ?? []);
      complete = !data.partial;
      log(label, `loaded ${entries.size} entries from local cache${complete ? '' : ' (not merged with pCloud yet)'}`);
    } catch { localStorage.removeItem(contentKey); }
  }

  async function fetchRemote() {
    let stat;
    try { stat = await statByPath(`/Photos/${filename}`); }
    catch (e) { if (isNotFoundError(e)) return []; throw e; }
    return parse(await downloadJsonFile(stat.fileid));
  }

  function load() {
    if (!localRead) readLocal();
    if (complete) return Promise.resolve();
    loading ??= (async () => {
      try {
        const merged = new Map(await fetchRemote());
        const hadLocalEdits = entries.size > 0 || removed.size > 0;
        for (const key of removed) merged.delete(key);
        for (const [key, value] of entries) merged.set(key, value);
        entries = merged;
        removed.clear();
        complete = true;
        saveLocal();
        if (hadLocalEdits) scheduleUpload(filename, upload);
        log(label, `loaded ${entries.size} entries from pCloud`);
      } catch (e) {
        log(label, `pCloud copy unavailable, will retry: ${e.message}`);
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  async function upload() {
    await load();
    if (!complete) throw new Error(`${filename} on pCloud could not be read yet`);
    await uploadJsonToFolder(await getMapphoRoot(), filename, JSON.stringify(serialize(entries)));
    log(label, `uploaded ${entries.size} entries`);
  }

  function commit() {
    saveLocal();
    scheduleUpload(filename, upload);
  }

  return {
    async entries() { await load(); return [...entries]; },
    async get(key) { await load(); return entries.get(String(key)); },
    async set(key, value) {
      await load();
      entries.set(String(key), value);
      removed.delete(String(key));
      commit();
    },
    async remove(key) {
      await load();
      const had = entries.delete(String(key));
      if (complete && !had) return;
      if (!complete) removed.add(String(key));
      commit();
    },
  };
}
