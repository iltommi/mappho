import { vi, test, expect, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ id: 'eu:1', cleared: 0 }));
vi.mock('../src/pcloud.js', () => ({ getAccountId: async () => { if (!h.id) throw new Error('offline'); return h.id; } }));
vi.mock('../src/db.js', () => ({ clearAllStores: async () => { h.cleared++; } }));

const store = {};
const fake = Object.defineProperties(store, Object.fromEntries(Object.entries({
  getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; },
}).map(([k, value]) => [k, { value, enumerable: false }])));
vi.stubGlobal('localStorage', fake);

const { checkAccount } = await import('../src/account.js');
const { saveToken, getToken, logout } = await import('../src/auth.js');

beforeEach(async () => {
  for (const k of Object.keys(store)) delete store[k];
  Object.assign(h, { id: 'eu:1', cleared: 0 });
  saveToken('t1');
  await checkAccount();
  store.pcloud_folders = '[1]';
  logout();
});

test('same account keeps its local data', async () => {
  saveToken('t2');
  expect(await checkAccount()).toBe(false);
  expect(h.cleared).toBe(0);
  expect(store.pcloud_folders).toBe('[1]');
});

test('another account starts clean but stays signed in', async () => {
  h.id = 'eu:2';
  saveToken('t2');
  expect(await checkAccount()).toBe(true);
  expect(h.cleared).toBe(1);
  expect(store.pcloud_folders).toBeUndefined();
  expect(getToken()).toBe('t2');
  expect(await checkAccount()).toBe(false);
});

test('an unidentifiable sign-in is refused, with the data left alone', async () => {
  h.id = null;
  saveToken('t2');
  await expect(checkAccount()).rejects.toThrow('offline');
  expect(getToken()).toBeNull();
  expect(h.cleared).toBe(0);
});
