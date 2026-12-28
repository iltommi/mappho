// Regression tests for paths that could overwrite or lose data on pCloud,
// run against a small in-memory pCloud that behaves like the real one:
// renames and uploads silently replace a file with the same name.
import { vi, test, expect, beforeEach, describe } from 'vitest';

const h = vi.hoisted(() => ({ files: new Map(), nextId: 100, fail: null, calls: [], idb: new Map(), cache: new Map() }));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android', convertFileSrc: x => x },
  registerPlugin: () => new Proxy({}, { get: () => async () => ({}) }),
  CapacitorHttp: { get: o => request(o), post: o => request(o), request: o => request(o) },
}));

const ok   = data => ({ status: 200, data: { result: 0, ...data } });
const err  = (result, error) => ({ status: 200, data: { result, error } });
const meta = f => ({ fileid: f.id, name: f.name, parentfolderid: f.folder, hash: f.hash, isfolder: false, size: 1 });
const find = (folder, name) => [...h.files.values()].find(f => f.folder === folder && f.name === name);

async function request({ url, params, data }) {
  const u = new URL(url);
  const p = { ...Object.fromEntries(u.searchParams), ...(params ?? {}) };
  const method = u.pathname.slice(1);
  h.calls.push(method);
  if (h.fail?.(method, p)) throw new Error('network down');
  const file = h.files.get(Number(p.fileid));
  switch (method) {
    case 'listfolder': {
      const id = Number(p.folderid);
      const contents = [...h.files.values()].filter(f => f.folder === id).map(meta);
      if (id === 0) contents.push({ isfolder: true, folderid: 1, name: 'Photos' });
      if (id === 1) contents.push({ isfolder: true, folderid: 2, name: '2005' });
      if (id === 2) contents.push({ isfolder: true, folderid: 3, name: '06' });
      return ok({ metadata: { folderid: id, contents } });
    }
    case 'createfolderifnotexists': {
      const id = { Photos: 1, 2005: 2, '06': 3 }[p.name] ?? 50;
      return ok({ metadata: { folderid: id } });
    }
    case 'stat': {
      const f = p.path ? find(1, p.path.replace('/Photos/', '')) : file;
      return f ? ok({ metadata: meta(f) }) : err(2009, 'File not found.');
    }
    case 'renamefile': {
      if (!file) return err(2009, 'File not found.');
      const folder = p.tofolderid != null ? Number(p.tofolderid) : file.folder;
      const name = p.toname ?? file.name;
      const old = find(folder, name);
      if (old && old !== file) h.files.delete(old.id);
      Object.assign(file, { folder, name });
      return ok({ metadata: meta(file) });
    }
    case 'deletefile': h.files.delete(Number(p.fileid)); return ok({});
    case 'uploadfile': {
      const name = data.match(/filename="([^"]+)"/)[1];
      const body = data.split('\r\n\r\n')[1].split('\r\n--')[0];
      const old = find(Number(p.folderid), name);
      if (old) h.files.delete(old.id);
      const id = add({ folder: Number(p.folderid), name, body });
      return ok({ fileids: [id], metadata: [meta(h.files.get(id))] });
    }
    case 'getfilelink': return ok({ hosts: ['cdn'], path: `/dl/${p.fileid}` });
    default: {
      const m = u.pathname.match(/^\/dl\/(\d+)/);
      if (m) return { status: 200, data: h.files.get(Number(m[1])).body };
      throw new Error(`unmocked ${method}`);
    }
  }
}

function add({ folder, name, hash = null, body = '' }) {
  const id = h.nextId++;
  h.files.set(id, { id, folder, name, hash, body });
  return id;
}

vi.mock('../src/db.js', async importOriginal => {
  const real = await importOriginal();
  const stubs = Object.fromEntries(Object.entries(real).map(([k, v]) => [k, typeof v === 'function' ? async () => undefined : v]));
  return {
    ...stubs,
    getAllMapphoIndex: async () => [...h.idb.values()],
    clearMapphoIndex: async () => { h.idb.clear(); },
    bulkPutMapphoIndex: async es => { for (const e of es) h.idb.set(e.hash, e); },
    putMapphoIndexEntry: async e => { h.idb.set(e.hash, e); },
    deleteMapphoIndexEntry: async k => { h.idb.delete(k); },
    getAllCached: async () => [...h.cache.values()],
    bulkPutCached: async rs => { for (const r of rs) h.cache.set(r.fileid, r); },
  };
});
for (const m of ['faces', 'flags', 'locations']) {
  vi.doMock(`../src/${m}.js`, () => new Proxy({}, {
    has: () => true,
    get: (_, k) => (k === 'then' ? undefined : async () => undefined),
  }));
}
vi.mock('../src/map.js', () => ({ addMarker() {}, removeMarker() {}, updateMarkerName() {} }));

const store = new Map();
vi.stubGlobal('localStorage', {
  getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k), clear: () => store.clear(),
});

const TS = new Date(2005, 5, 1, 12, 0, 0).getTime();
const remoteJson = name => JSON.parse(find(1, name).body);

beforeEach(() => {
  vi.resetModules();
  h.files.clear(); h.idb.clear(); h.cache.clear();
  h.fail = null; h.calls = [];
  store.clear();
  store.set('pcloud_token', 't');
});

describe('organize index', () => {
  test('a date fix in a fresh session does not replace a photo with the same date', async () => {
    const existing = add({ folder: 3, name: '2005-06-01_12-00-00_1.jpg', hash: '1' });
    const edited   = add({ folder: 50, name: 'b.jpg', hash: '2' });
    h.idb.set('1', { hash: '1', fileid: existing, folderid: 3, name: '2005-06-01_12-00-00_1.jpg' });
    h.idb.set('2', { hash: '2', fileid: edited, folderid: 50, name: 'b.jpg' });
    const { syncMapphoOnEdit } = await import('../src/organize.js');
    const name = await syncMapphoOnEdit({ oldHash: '2', newFileid: edited, newHash: '22', ts: TS });
    expect(name).toBe('2005-06-01_12-00-00_2.jpg');
    expect(h.files.has(existing)).toBe(true);
    expect(h.files.has(edited)).toBe(true);
  });

  test('a name present on pCloud but missing from the index is not reused', async () => {
    const stray  = add({ folder: 3, name: '2005-06-01_12-00-00_1.jpg', hash: '1' });
    const edited = add({ folder: 50, name: 'b.jpg', hash: '2' });
    h.idb.set('2', { hash: '2', fileid: edited, folderid: 50, name: 'b.jpg' });
    const { syncMapphoOnEdit } = await import('../src/organize.js');
    await syncMapphoOnEdit({ oldHash: '2', newFileid: edited, newHash: '22', ts: TS });
    expect(h.files.has(stray)).toBe(true);
  });

  test('deleting in a fresh session drops the entry and backs up the full index', async () => {
    for (const n of ['1', '2', '3']) h.idb.set(n, { hash: n, fileid: Number(n), folderid: 3, name: `${n}.jpg` });
    const { removeOrganizedEntry } = await import('../src/organize.js');
    const { flushAll } = await import('../src/syncmanager.js');
    await removeOrganizedEntry(3);
    expect([...h.idb.keys()]).toEqual(['1', '2']);
    await flushAll();
    expect(remoteJson('hash-index.json').entries).toHaveLength(2);
  });

  test('an incomplete Photos/ listing keeps the previous index', async () => {
    vi.useFakeTimers();
    try {
      h.idb.set('1', { hash: '1', fileid: 1, folderid: 3, name: 'a.jpg' });
      h.fail = (m, p) => m === 'listfolder' && Number(p.folderid) === 3;
      const { loadOrganizeIndex } = await import('../src/organize.js');
      const rejected = expect(loadOrganizeIndex(1, null, { forceRebuild: true })).rejects.toThrow();
      await vi.runAllTimersAsync();
      await rejected;
      expect(h.idb.size).toBe(1);
    } finally { vi.useRealTimers(); }
  });
});

test('importing a photo already in the library keeps one copy', async () => {
  const existing = add({ folder: 3, name: 'a.jpg', hash: 'null-hash' });
  h.idb.set('null-hash', { hash: 'null-hash', fileid: existing, folderid: 3, name: 'a.jpg' });
  vi.doMock('../src/pcloud.js', async importOriginal => ({
    ...await importOriginal(), uploadFile: async (folder, name) => add({ folder, name, hash: 'null-hash' }),
  }));
  try {
    const { importNewFile } = await import('../src/organize.js');
    const r = await importNewFile({ buf: new ArrayBuffer(1), filename: 'copy.jpg', ts: TS });
    expect(r).toMatchObject({ fileid: existing, duplicate: true });
    expect([...h.files.keys()]).toEqual([existing]);
  } finally { vi.doUnmock('../src/pcloud.js'); }
});

test('a hand-set video date reaches the sidecar without losing its location', async () => {
  add({ folder: 1, name: 'temporary-meta.json', body: JSON.stringify({ version: 1, entries: { 7: { lat: 1, lng: 2, ts: 3 } } }) });
  const { setVideoMetaEntry } = await import('../src/videometa.js');
  await setVideoMetaEntry(7, { ts: 99, dateFixed: true });
  await (await import('../src/syncmanager.js')).flushAll();
  expect(remoteJson('temporary-meta.json').entries[7]).toEqual({ lat: 1, lng: 2, ts: 99, dateFixed: true });
});

describe('sidecar files', () => {
  const remote = { version: 1, entries: { 1: { lat: 1, lng: 1, ts: 1 } } };

  test('an edit made while pCloud is unreachable is merged, not written over the list', async () => {
    add({ folder: 1, name: 'temporary-meta.json', body: JSON.stringify(remote) });
    h.fail = () => true;
    const { setVideoMetaEntry } = await import('../src/videometa.js');
    const { flushAll } = await import('../src/syncmanager.js');
    await setVideoMetaEntry(5, { lat: 5, lng: 5, ts: 5 });
    await flushAll();
    expect(remoteJson('temporary-meta.json')).toEqual(remote);
    h.fail = null;
    await flushAll();
    expect(Object.keys(remoteJson('temporary-meta.json').entries)).toEqual(['1', '5']);
  });

  test('offline edits survive a restart', async () => {
    add({ folder: 1, name: 'ignored.json', body: JSON.stringify({ version: 1, fileids: [1, 2] }) });
    h.fail = () => true;
    let m = await import('../src/ignoremeta.js');
    await m.setIgnoredEntry(5);
    await m.removeIgnoredEntry(2);
    vi.resetModules();
    h.fail = null;
    m = await import('../src/ignoremeta.js');
    await m.applyIgnored();
    await (await import('../src/syncmanager.js')).flushAll();
    expect(remoteJson('ignored.json').fileids).toEqual([1, 5]);
  });
});

describe('index.json backup', () => {
  test('is not overwritten while the cache is incomplete, then merges', async () => {
    add({ folder: 1, name: 'index.json', body: JSON.stringify({ version: 1, entries: [{ fileid: 1 }, { fileid: 2 }] }) });
    h.cache.set(3, { fileid: 3 });
    const pi = await import('../src/photoindex.js');
    const { flushAll } = await import('../src/syncmanager.js');
    pi.setCacheIncomplete(true);
    pi.flushPhotoIndex();
    await flushAll();
    expect(remoteJson('index.json').entries).toHaveLength(2);
    expect(await pi.loadPhotoIndex()).toBe(2);
    pi.flushPhotoIndex();
    await flushAll();
    expect(remoteJson('index.json').entries).toHaveLength(3);
  });

  test('a restore that could not reach pCloud leaves the backup protected', async () => {
    h.fail = () => true;
    const pi = await import('../src/photoindex.js');
    await pi.loadPhotoIndex();
    expect(pi.isCacheIncomplete()).toBe(true);
  });
});

test('replacing a file never leaves pCloud without a copy under its name', async () => {
  vi.useFakeTimers();
  try {
    add({ folder: 1, name: 'x.json', body: 'old' });
    h.fail = m => m === 'renamefile';
    const { uploadJsonToFolder } = await import('../src/pcloud.js');
    const rejected = expect(uploadJsonToFolder(1, 'x.json', 'new')).rejects.toThrow();
    await vi.runAllTimersAsync();
    await rejected;
    expect(find(1, 'x.json').body).toBe('old');
    h.fail = null;
    await uploadJsonToFolder(1, 'x.json', 'new');
    expect(find(1, 'x.json').body).toBe('new');
    expect([...h.files.values()].filter(f => f.name.startsWith('x.json'))).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});
