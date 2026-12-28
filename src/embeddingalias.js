// The search corpus is keyed by content hash and generated outside the app, so
// a photo edited here (new hash) would vanish from description search until the
// corpus is regenerated. This remembers new hash → hash the corpus knows.
const KEY = 'mappho_embedding_aliases';

let aliases = null;
function load() {
  if (!aliases) {
    try { aliases = new Map(Object.entries(JSON.parse(localStorage.getItem(KEY)) ?? {})); }
    catch { aliases = new Map(); }
  }
  return aliases;
}
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(aliases))); } catch {}
}

export function renameEmbeddingHash(oldHash, newHash) {
  if (!oldHash || !newHash || oldHash === newHash) return;
  const map = load();
  const origin = map.get(oldHash) ?? oldHash;
  map.delete(oldHash);
  if (origin !== newHash) map.set(newHash, origin);
  save();
}

// Corpus hashes with edited photos' entries renamed to their current hash.
export function applyEmbeddingAliases(hashes) {
  const map = load();
  if (!map.size) return hashes;
  const current = new Map([...map].map(([now, origin]) => [origin, now]));
  return hashes.map(h => current.get(h) ?? h);
}

// After syncing a new corpus: drop aliases it no longer needs.
export function pruneEmbeddingAliases(hashes) {
  const map = load();
  if (!map.size) return;
  const known = new Set(hashes);
  for (const [now, origin] of map) if (known.has(now) || !known.has(origin)) map.delete(now);
  save();
}
