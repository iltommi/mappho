import { vi, test, expect, beforeEach, describe } from 'vitest';
import piexif from 'piexifjs';
import { fetchMoov, extractMP4Meta } from '../src/mp4.js';
import { extractEXIF, toDMS } from '../src/exif.js';
import { hasDate } from '../src/dayrange.js';
import { UNDATED_TS } from '../src/db.js';

const store = new Map();
vi.stubGlobal('localStorage', {
  getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k), clear: () => store.clear(),
});
beforeEach(() => { store.clear(); vi.resetModules(); document.querySelectorAll('[role=dialog]').forEach(d => d.parentElement.remove()); });

test('dates before 1970 count as dates; sentinels do not', () => {
  expect(hasDate(new Date(1965, 5, 1).getTime())).toBe(true);
  for (const ts of [null, undefined, 0, UNDATED_TS, NaN]) expect(hasDate(ts)).toBe(false);
});

test('date taken wins over date digitized', async () => {
  const exif = piexif.dump({ '0th': {}, GPS: {}, '1st': {}, Exif: {
    [piexif.ExifIFD.DateTimeOriginal]: '1985:06:01 10:00:00',
    [piexif.ExifIFD.DateTimeDigitized]: '2020:01:01 10:00:00',
  } });
  const jpg = piexif.insert(exif, '\xff\xd8\xff\xdb\x00\x04\x00\x00\xff\xda\x00\x02\x00\xff\xd9');
  const { ts } = await extractEXIF(Uint8Array.from(jpg, c => c.charCodeAt(0)).buffer);
  expect(new Date(ts).getFullYear()).toBe(1985);
});

test('toDMS never yields 60 seconds', () => {
  expect(toDMS(45.9999999)).toEqual([[46, 1], [0, 1], [0, 1000]]);
});

describe('video metadata', () => {
  const u32 = n => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const box = (type, payload) => [...u32(payload.length + 8), ...[...type].map(c => c.charCodeAt(0)), ...payload];
  const movie = seconds => {
    const text = [...'+48.8566+002.3522/'].map(c => c.charCodeAt(0));
    return box('moov', [
      ...box('mvhd', [0, 0, 0, 0, ...u32(seconds), ...new Array(12).fill(0)]),
      ...box('udta', box('\xa9xyz', [0, text.length, 0, 0, ...text])),
    ]);
  };
  const read = async bytes => {
    const file = Uint8Array.from(bytes);
    const range = vi.fn(async (a, b) => file.slice(a, b + 1).buffer);
    return { meta: extractMP4Meta(await fetchMoov(file.slice(0, 1024).buffer, range)), range };
  };
  const T2020 = 2082844800 + 1577836800;

  test('is found after the video data', async () => {
    const { meta } = await read([...box('ftyp', [0, 0, 0, 0]), ...box('mdat', new Array(20000).fill(7)), ...movie(T2020)]);
    expect(meta).toMatchObject({ lat: 48.8566, lng: 2.3522, ts: 1577836800000 });
  });
  test('costs no request when already in the head', async () => {
    const { meta, range } = await read([...box('ftyp', [0, 0, 0, 0]), ...movie(T2020)]);
    expect(meta.lat).toBe(48.8566);
    expect(range).not.toHaveBeenCalled();
  });
  test('ignores an unset camera clock', async () => {
    expect((await read(movie(5))).meta.ts).toBeUndefined();
  });
});

test('edited photos keep their place in the search corpus', async () => {
  const m = await import('../src/embeddingalias.js');
  m.renameEmbeddingHash('a', 'b');
  m.renameEmbeddingHash('b', 'c');
  expect(m.applyEmbeddingAliases(['a', 'x'])).toEqual(['c', 'x']);
  m.pruneEmbeddingAliases(['c', 'x']);
  expect(m.applyEmbeddingAliases(['a'])).toEqual(['a']);
});

test('"Later" on an interrupted job survives other work', async () => {
  vi.doMock('../src/backgroundsync.js', () => ({ startBackgroundSync: async () => true, updateBackgroundSync() {}, stopBackgroundSync() {} }));
  vi.doMock('../src/photoindex.js', () => ({ flushPhotoIndex() {} }));
  vi.doMock('../src/map.js', () => ({ addMarker() {}, removeMarker() {} }));
  const { createEditQueue } = await import('../src/editqueue.js');
  const { navBack } = await import('../src/nav.js');
  const pending = [{ params: { a: 1 }, fileids: [1, 2] }];
  store.set('q', JSON.stringify(pending));
  const q = createEditQueue({
    storageKey: 'q', resumeLabel: 'job', notificationTitle: '', icon: '', verb: () => '', pastVerb: () => '',
    apply: async () => ({}), resumeReconstruct: async () => null, statusFn: () => null, progressFn: () => null,
  });
  const asked = q.checkPendingResume();
  navBack();
  await asked;
  await new Promise(done => q.enqueue([{ fileid: 9, name: 'x' }], {}, done));
  await new Promise(r => setTimeout(r));
  expect(JSON.parse(store.get('q'))).toEqual(pending);
});
