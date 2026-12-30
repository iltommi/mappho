import { CapacitorHttp, Capacitor } from '@capacitor/core';
import { FileTransfer } from '@capacitor/file-transfer';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { getToken, getApiHost } from './auth.js';
import { log } from './log.js';

const API_TIMEOUT = 20000;  // ms — pCloud JSON API calls
const CDN_TIMEOUT = 30000;  // ms — binary CDN downloads (photos/videos)

// For large synced assets (ML text-tower model, embeddings corpus — tens of
// MB). Only matters for downloadFullFileNative below now — see its comment
// for why CapacitorHttp itself (30s CDN_TIMEOUT) can't just be given more
// time here instead.
export const LARGE_FILE_TIMEOUT = 600000; // ms (10 min)

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Request timed out after ${ms}ms`)), ms)),
  ]);
}

function buildUrl(endpoint, params = {}) {
  const url = new URL(`${getApiHost()}/${endpoint}`);
  url.searchParams.set('auth', getToken());
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  return url;
}

async function api(endpoint, params = {}) {
  const url = buildUrl(endpoint, params);
  const resp = await withTimeout(
    CapacitorHttp.request({ method: 'GET', url: url.toString(), connectTimeout: API_TIMEOUT, readTimeout: API_TIMEOUT }),
    API_TIMEOUT,
  );
  const data = resp.data;
  if (data.result !== 0) {
    const err = new Error(`pCloud ${data.result}: ${data.error}`);
    err.pcloudResult = data.result; // lets callers detect e.g. 2009 "file not found" specifically
    throw err;
  }
  return data;
}

// True when pCloud positively reports the file/folder doesn't exist — as
// opposed to a network failure or timeout, which says nothing either way.
export function isNotFoundError(e) {
  return [2002, 2005, 2009, 2055].includes(e?.pcloudResult);
}

// Retries failures where pCloud never gave an answer (timeout, dropped
// connection). A pCloud error code is a definite answer, so it isn't retried.
async function withRetry(fn, attempts = 3) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (e.pcloudResult || i >= attempts) throw e;
      await new Promise(r => setTimeout(r, 1000 * i));
    }
  }
}

// Identifies the signed-in account. User ids are per datacenter.
export async function getAccountId() {
  const { userid } = await api('userinfo');
  if (userid == null) throw new Error('pCloud did not identify the account');
  return `${new URL(getApiHost()).host}:${userid}`;
}

export async function listFolders(folderid = 0) {
  const data = await api('listfolder', { folderid, nofiles: 1 });
  return (data.metadata.contents ?? []).filter(i => i.isfolder);
}

// Resolves false only when pCloud confirms the folder is gone (2005).
// Network/transient errors throw so callers don't mistake them for deletion.
export async function folderExists(folderid) {
  try {
    await api('stat', { folderid });
    return true;
  } catch (e) {
    if (/pCloud 2005:/.test(e.message ?? '')) return false;
    throw e;
  }
}

// By default a folder that fails to list is logged and skipped. Pass
// strict:true when the result is treated as the complete library (rebuild,
// hash index): there a silently missing folder means dropping its photos, so
// the listing throws instead.
export async function* listImages(folderid = 0, excludeFolderId = null, { strict = false } = {}) {
  const queue = [folderid];
  while (queue.length > 0) {
    const fid = queue.shift();
    if (excludeFolderId != null && fid === excludeFolderId) continue;
    let data;
    try {
      data = strict
        ? await withRetry(() => api('listfolder', { folderid: fid }))
        : await api('listfolder', { folderid: fid });
    } catch (e) {
      if (strict) throw e;
      log(`listfolder error (id=${fid})`, e.message);
      continue;
    }
    log(`traversing folder`, `${data.metadata.name} (id=${fid})`);
    for (const item of data.metadata.contents ?? []) {
      if (item.isfolder) {
        if (excludeFolderId == null || item.folderid !== excludeFolderId) queue.push(item.folderid);
      } else if (/\.(jpe?g|heic|mp4|mov|3gp|3gpp|avi)$/i.test(item.name)) {
        yield item;
      }
    }
  }
}

// Names of every file directly inside a folder (any type).
export async function listFileNames(folderid) {
  const data = await api('listfolder', { folderid });
  return (data.metadata.contents ?? []).filter(i => !i.isfolder).map(i => i.name);
}

// Returns pCloud metadata for a file at an absolute path, or throws if not found.
export async function statByPath(path) {
  const data = await api('stat', { path });
  return data.metadata;
}

// Idempotently create a folder under `folderid`, returns the (new or existing) folderid.
export async function createFolderIfNotExists(folderid, name) {
  const data = await api('createfolderifnotexists', { folderid, name });
  return data.metadata.folderid;
}

// Server-side copy — no bandwidth cost regardless of file size. Returns the new fileid.
// Never overwrites: if the destination already has a file of that name (2004),
// the copy gets a distinct one instead.
export async function copyFile(fileid, tofolderid) {
  let data;
  try {
    data = await api('copyfile', { fileid, tofolderid, noover: 1 });
  } catch (e) {
    if (e.pcloudResult !== 2004) throw e;
    const { name } = await getFileStat(fileid);
    const toname = name.replace(/(\.[^.]+)?$/, `_copy${fileid}$1`);
    data = await api('copyfile', { fileid, tofolderid, toname, noover: 1 });
  }
  return data.metadata.fileid;
}

async function getCdnUrl(fileid) {
  const linkResp = await withTimeout(
    CapacitorHttp.request({ method: 'GET', url: buildUrl('getfilelink', { fileid }).toString(), connectTimeout: API_TIMEOUT, readTimeout: API_TIMEOUT }),
    API_TIMEOUT,
  );
  const linkData = linkResp.data;
  if (linkData.result !== 0) {
    const err = new Error(`pCloud ${linkData.result}: ${linkData.error}`);
    err.pcloudResult = linkData.result; // lets callers detect e.g. 2009 "file not found" specifically
    throw err;
  }
  const host = linkData.hosts?.[0];
  if (!host) throw new Error('pCloud getfilelink returned no CDN host');
  return `https://${host}${linkData.path}`;
}

export function base64ToArrayBuffer(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const buf = new ArrayBuffer(bin.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
  return buf;
}

// Chunked to avoid String.fromCharCode(...bytes) blowing the call stack on
// multi-megabyte buffers.
export function bufToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192)
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)));
  return btoa(bin);
}

// Shared by every raw-bytes CDN fetch below. CapacitorHttp resolves even for
// a non-2xx response (it doesn't reject like fetch()'s network-error cases
// do) — without this check, an edge/CDN hiccup (a transient 5xx, a rate
// limit) hands back its error body (HTML/JSON, a handful of bytes) as if it
// were the file, which then only surfaces much later and far more
// confusingly: e.g. piexifjs's "Given data isn't JPEG." when that garbage
// reaches injectExif, for a file that's perfectly valid on pCloud. Failing
// here instead gives callers (fix-date/geotag's existing retry prompts) a
// clear, correctly-classified network error to act on.
function assertOkCdnResponse(resp, label) {
  if (resp.status != null && (resp.status < 200 || resp.status >= 300)) {
    throw new Error(`${label}: CDN returned HTTP ${resp.status}`);
  }
}

export async function fetchFileHead(fileid, bytes = 131072) {
  const cdnUrl = await getCdnUrl(fileid);
  const dlResp = await withTimeout(
    CapacitorHttp.request({ method: 'GET', url: cdnUrl, headers: { Range: `bytes=0-${bytes - 1}` }, responseType: 'arraybuffer', connectTimeout: CDN_TIMEOUT, readTimeout: CDN_TIMEOUT }),
    CDN_TIMEOUT,
  );
  assertOkCdnResponse(dlResp, 'fetchFileHead');
  const raw = dlResp.data;
  if (!raw) throw new Error('Empty CDN response');
  return typeof raw === 'string' ? base64ToArrayBuffer(raw) : raw;
}

export async function fetchFileRange(fileid, from, to) {
  const cdnUrl = await getCdnUrl(fileid);
  const dlResp = await withTimeout(
    CapacitorHttp.request({ method: 'GET', url: cdnUrl, headers: { Range: `bytes=${from}-${to}` }, responseType: 'arraybuffer', connectTimeout: CDN_TIMEOUT, readTimeout: CDN_TIMEOUT }),
    CDN_TIMEOUT,
  );
  assertOkCdnResponse(dlResp, 'fetchFileRange');
  const raw = dlResp.data;
  if (!raw) throw new Error('Empty CDN response');
  return typeof raw === 'string' ? base64ToArrayBuffer(raw) : raw;
}

// For photos/videos (a few MB at most) — routes bytes through the JS<->native
// bridge as base64, which is fine at this size. For tens-of-MB downloads
// (the ML model, embeddings corpus) use downloadFullFileNative instead; see
// its comment for why this path doesn't just scale up with a longer timeout.
export async function downloadFullFile(fileid, timeoutMs = CDN_TIMEOUT) {
  const cdnUrl = await getCdnUrl(fileid);
  const dlResp = await withTimeout(
    CapacitorHttp.request({ method: 'GET', url: cdnUrl, responseType: 'arraybuffer', connectTimeout: timeoutMs, readTimeout: timeoutMs }),
    timeoutMs,
  );
  assertOkCdnResponse(dlResp, 'downloadFullFile');
  const raw = dlResp.data;
  if (!raw) throw new Error('Empty file response');
  return typeof raw === 'string' ? base64ToArrayBuffer(raw) : raw;
}

// Downloads a large file via the native FileTransfer plugin instead of
// CapacitorHttp. CapacitorHttp routes response bytes through the JS<->native
// bridge as base64 — fine for a few MB, but for tens of MB that's real
// CPU/memory-bound serialization overhead that a fast connection doesn't
// help with (confirmed: timed out at 600s over WiFi). FileTransfer instead
// writes straight to native storage with no bridge involvement for the
// bytes, and reports real progress. Reading the result back also avoids the
// bridge: Capacitor.convertFileSrc() + fetch() goes through the WebView's
// own resource handler rather than a plugin RPC call. Falls back to
// Filesystem.readFile (which does cross the bridge, base64-encoded) only if
// that fails, so a change in Capacitor's local-file-serving behavior
// degrades gracefully instead of breaking the sync outright.
export async function downloadFullFileNative(fileid, { onProgress } = {}) {
  const cdnUrl = await getCdnUrl(fileid);
  // FileTransfer's `path` must be a complete resolved path — unlike
  // Filesystem's own methods, it has no separate `directory` option (a
  // bare relative name here fails native-side path validation, not
  // silently, and not obviously: the plugin rejects it as "input
  // parameters aren't valid" with no mention of the path itself). Resolve
  // one via Filesystem.getUri first, matching the plugin's own docs
  // ("You may use a plugin like @capacitor/filesystem to get a complete
  // file path").
  const { uri: path } = await Filesystem.getUri({ path: `mappho-dl-${fileid}-${Date.now()}`, directory: Directory.Cache });

  let listener = null;
  if (onProgress) {
    listener = await FileTransfer.addListener('progress', p => {
      if (p.url === cdnUrl) onProgress(p.bytes, p.contentLength);
    });
  }
  try {
    const result = await FileTransfer.downloadFile({
      url: cdnUrl, path, progress: !!onProgress,
      connectTimeout: LARGE_FILE_TIMEOUT, readTimeout: LARGE_FILE_TIMEOUT,
    });
    if (!result.path) throw new Error('FileTransfer.downloadFile returned no path');

    try {
      const src = Capacitor.convertFileSrc(result.path);
      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`local file fetch failed: ${resp.status}`);
      return await resp.arrayBuffer();
    } catch (e) {
      log('pcloud', `convertFileSrc/fetch read-back failed (${e.message}), falling back to Filesystem.readFile`);
      const { data } = await Filesystem.readFile({ path: result.path });
      return typeof data === 'string' ? base64ToArrayBuffer(data) : data;
    } finally {
      Filesystem.deleteFile({ path: result.path }).catch(() => {});
    }
  } finally {
    if (listener) listener.remove();
  }
}

export async function fetchVideoSrc(fileid) {
  return getCdnUrl(fileid);
}

export async function getFileStat(fileid) {
  const data = await api('stat', { fileid });
  return data.metadata;
}

// Returns the full pCloud path for a file (e.g. /Photos/2023/06/photo.jpg).
export async function getFileFullPath(fileid) {
  const meta = await getFileStat(fileid);
  const parts = [meta.name];
  let fid = meta.parentfolderid;
  while (fid) {
    const folder = await _statFolder(fid);
    if (!folder.name) break;
    parts.unshift(folder.name);
    fid = folder.parentfolderid;
  }
  return '/' + parts.join('/');
}

export async function getPublicLink(fileid) {
  const data = await api('getfilepublink', { fileid });
  return data.link;
}

const _fileParentCache = new Map();
const _folderNameCache   = new Map(); // folderid → name
const _folderParentCache = new Map(); // folderid → parentfolderid

const MAX_FILE_CACHE = 2000;
function _cacheSet(map, k, v) {
  map.set(k, v);
  if (map.size > MAX_FILE_CACHE) map.delete(map.keys().next().value);
}

async function _statFolder(folderid) {
  if (_folderNameCache.has(folderid)) {
    return { name: _folderNameCache.get(folderid), parentfolderid: _folderParentCache.get(folderid) ?? 0 };
  }
  try {
    const data = await api('stat', { folderid });
    const name = data.metadata?.name ?? '';
    const parent = data.metadata?.parentfolderid ?? 0;
    _folderNameCache.set(folderid, name);
    _folderParentCache.set(folderid, parent);
    return { name, parentfolderid: parent };
  } catch {
    _folderNameCache.set(folderid, '');
    _folderParentCache.set(folderid, 0);
    return { name: '', parentfolderid: 0 };
  }
}

// Returns the parent folder name for display. Photos inside Photos/YYYY/MM
// return '' — the filename already encodes the date. Everything else returns
// the immediate parent folder name.
export async function getFileFolderName(fileid) {
  if (!_fileParentCache.has(fileid)) {
    try {
      const meta = await getFileStat(fileid);
      _cacheSet(_fileParentCache, fileid, meta.parentfolderid ?? null);
    } catch {
      _cacheSet(_fileParentCache, fileid, null);
      return '';
    }
  }
  const parentfolderid = _fileParentCache.get(fileid);
  if (!parentfolderid) return '';

  const level1 = await _statFolder(parentfolderid);           // MM (or immediate folder)
  if (!level1.name || !level1.parentfolderid) return level1.name;

  const level2 = await _statFolder(level1.parentfolderid);    // YYYY
  if (!level2.name || !level2.parentfolderid) return level1.name;

  const level3 = await _statFolder(level2.parentfolderid);    // Photos (or higher)
  if (level3.name === 'Photos') return '';

  return level1.name;
}

// Uploads via the native FileTransfer plugin rather than CapacitorHttp's
// base64 JS bridge. The bridge is fine size-wise for a photo (a few MB — see
// downloadFullFile's comment above), but only FileTransfer reports transfer
// progress, and geotag/fix-date want to show that while re-uploading an
// edited photo. `onProgress(bytesSent, totalBytes)` is optional; omit it for
// a plain upload with no progress tracking.
//
// pCloud's default on a name clash is to overwrite the existing file. Pass
// renameIfExists for any upload that creates a new file; the final name can
// then differ from `filename` ("x (2).jpg"), so read it back with getFileStat.
export async function uploadFile(folderid, filename, arrayBuffer, { onProgress, renameIfExists = false } = {}) {
  // Write to a resolved cache path first — FileTransfer takes a complete
  // file path, not raw bytes, and (per downloadFullFileNative) derives the
  // multipart filename from this path's basename, so it must match `filename`.
  const { uri: path } = await Filesystem.writeFile({
    path: filename, data: bufToBase64(arrayBuffer), directory: Directory.Cache,
  });
  const url = buildUrl('uploadfile', { folderid, nopartial: 1, ...(renameIfExists ? { renameifexists: 1 } : {}) }).toString();

  let listener = null;
  if (onProgress) {
    listener = await FileTransfer.addListener('progress', p => {
      if (p.type === 'upload' && p.url === url) onProgress(p.bytes, p.contentLength);
    });
  }
  try {
    const result = await FileTransfer.uploadFile({
      url, path, method: 'POST', mimeType: 'image/jpeg', fileKey: 'file',
      progress: !!onProgress, connectTimeout: CDN_TIMEOUT, readTimeout: CDN_TIMEOUT,
    });
    // pCloud returns HTTP 200 with a {result: N} body even for API-level
    // errors, same as every other endpoint here — only network/HTTP-level
    // failures reject the FileTransfer promise itself.
    const data = JSON.parse(result.response ?? '{}');
    if (data.result !== 0) throw new Error(`pCloud upload error ${data.result}: ${data.error}`);
    const newFileid = data.fileids?.[0] ?? data.metadata?.[0]?.fileid;
    if (!newFileid) throw new Error('Upload succeeded but pCloud returned no file ID');
    return newFileid;
  } finally {
    if (listener) listener.remove();
    Filesystem.deleteFile({ path }).catch(() => {});
  }
}

export async function deleteFile(fileid) {
  await api('deletefile', { fileid });
}

// Rename and/or move a file server-side. Returns the (unchanged) fileid.
// CAUTION: pCloud silently replaces a file that already has the target name,
// so callers must make sure `toname` is free first.
export async function renameFile(fileid, { toname, tofolderid } = {}) {
  const params = { fileid };
  if (toname != null)     params.toname = toname;
  if (tofolderid != null) params.tofolderid = tofolderid;
  await api('renamefile', params);
  return fileid;
}

// Renames an uploaded temp file to `name`, replacing the current `name` in the
// same folder. pCloud documents renamefile as an atomic replace, so the old
// file is never deleted before the new one has taken its place. If the server
// turns out to refuse (2004) or to keep both, the old file is removed
// explicitly — only at that point, with the new content already uploaded —
// and the rename repeated.
async function moveIntoPlace(tmpFileid, folderid, name) {
  const ATTEMPTS = 3;
  for (let i = 1; ; i++) {
    try {
      const { metadata } = await api('renamefile', { fileid: tmpFileid, toname: name });
      if (metadata?.name == null || metadata.name === name) return;
      log('pcloud', `rename kept both files (got ${metadata.name}) — removing the old ${name}`);
    } catch (e) {
      if (e.pcloudResult && e.pcloudResult !== 2004) throw e;
      if (!e.pcloudResult) {
        // No answer: the rename may still have gone through.
        const done = await getFileStat(tmpFileid).then(m => m.name === name).catch(() => false);
        if (done) return;
        if (i >= ATTEMPTS) throw e;
        await new Promise(r => setTimeout(r, 1000 * i));
        continue;
      }
    }
    if (i >= ATTEMPTS) throw new Error(`Could not replace ${name}`);
    const { metadata: folder } = await api('listfolder', { folderid });
    const old = (folder.contents ?? []).find(f => !f.isfolder && f.name === name && f.fileid !== tmpFileid);
    if (old) await deleteFile(old.fileid);
  }
}

// Replaces a file's content. Returns the NEW fileid.
export async function overwriteFile(fileid, arrayBuffer, { onProgress } = {}) {
  const { name, parentfolderid } = await getFileStat(fileid);
  // Upload under a temp name, then swap it in, so the original survives any
  // failure along the way. The temp suffix keeps the file out of listImages'
  // extension filter, and is deterministic so a retry overwrites a leftover
  // temp instead of piling up.
  const newFileid = await uploadFile(parentfolderid, `${name}.mappho-tmp`, arrayBuffer, { onProgress });
  await moveIntoPlace(newFileid, parentfolderid, name);
  return newFileid;
}

// Creates or replaces a JSON file, with the same temp-then-swap as
// overwriteFile so a failed upload leaves the previous copy intact.
export async function uploadJsonToFolder(folderid, filename, jsonStr) {
  const boundary = 'Mappho' + crypto.randomUUID().replace(/-/g, '');
  const crlf = '\r\n';
  const body = `--${boundary}${crlf}Content-Disposition: form-data; name="file"; filename="${filename}.mappho-tmp"${crlf}Content-Type: application/json${crlf}${crlf}${jsonStr}${crlf}--${boundary}--`;
  const resp = await CapacitorHttp.request({
    method: 'POST',
    url: buildUrl('uploadfile', { folderid, nopartial: 1 }).toString(),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    data: body,
    connectTimeout: CDN_TIMEOUT, readTimeout: CDN_TIMEOUT,
  });
  if (resp.data?.result !== 0) throw new Error(`pCloud upload ${resp.data?.result}: ${resp.data?.error}`);
  const newFileid = resp.data.fileids?.[0];
  if (!newFileid) throw new Error('Upload succeeded but pCloud returned no file ID');
  await moveIntoPlace(newFileid, folderid, filename);
  return newFileid;
}

export async function downloadJsonFile(fileid, timeoutMs = CDN_TIMEOUT) {
  const link = await api('getfilelink', { fileid });
  const host = link.hosts?.[0];
  if (!host) throw new Error('pCloud getfilelink: no CDN host');
  const resp = await CapacitorHttp.request({
    method: 'GET',
    url: `https://${host}${link.path}`,
    connectTimeout: timeoutMs, readTimeout: timeoutMs,
  });
  assertOkCdnResponse(resp, 'downloadJsonFile');
  const raw = resp.data;
  if (typeof raw !== 'string') return raw;
  // A 200 with a non-JSON body still happens (a CDN error page served with a
  // 200) — turn JSON.parse's cryptic "Unexpected token" into something that
  // names the actual cause, since these are the critical sync files
  // (index.json / faces.json / locations.json / embeddings-manifest.json).
  try { return JSON.parse(raw); }
  catch { throw new Error(`downloadJsonFile: CDN returned a non-JSON body (${raw.length} bytes) — likely a transient error page, not the file`); }
}


// Rotates a data: URL by `deg` (0/90/180/270) via canvas, swapping the
// canvas width/height for 90/270 so the result renders upright. pCloud's
// getthumb does not apply a video's tkhd rotation matrix to the poster it
// generates, so callers pass the video's stored rotation (see mp4.js) to
// correct it here, once, rather than in every place a thumbnail is shown.
async function rotateDataUrl(dataUrl, deg) {
  const img = await new Promise((resolve, reject) => {
    const im = new Image();
    im.onload  = () => resolve(im);
    im.onerror = () => reject(new Error('rotateDataUrl: image decode failed'));
    im.src = dataUrl;
  });
  const odd = deg === 90 || deg === 270;
  const cw = odd ? img.naturalHeight : img.naturalWidth;
  const ch = odd ? img.naturalWidth  : img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  return canvas.toDataURL('image/jpeg', 0.85);
}

export async function fetchThumbSrc(fileid, size = '512x512', rotation = 0) {
  if (!/^\d+$/.test(String(fileid))) return null;
  const url = new URL(`${getApiHost()}/getthumb`);
  url.searchParams.set('auth', getToken());
  url.searchParams.set('fileid', fileid);
  url.searchParams.set('size', size);
  url.searchParams.set('type', 'jpg');
  // Note: never log the URL — it carries the auth token, and the debug log
  // is user-shareable.
  try {
    const resp = await CapacitorHttp.request({
      method: 'GET', url: url.toString(), responseType: 'arraybuffer',
      connectTimeout: API_TIMEOUT, readTimeout: API_TIMEOUT,
    });
    // A non-2xx here (transient gateway 5xx, rate limit) otherwise hands back
    // an error body that becomes a `data:image/jpeg;base64,<garbage>` URL —
    // rendered as a broken tile rather than recognised as a soft failure.
    // Returning null instead keeps it a transient miss the caller can retry
    // (grid.js/loadThumb's retry schedule), same as an empty response.
    if (resp.status != null && (resp.status < 200 || resp.status >= 300)) {
      log('fetchThumb', `HTTP ${resp.status}`);
      return null;
    }
    const raw = resp.data;
    if (!raw) { log('fetchThumb', 'empty response'); return null; }
    if (typeof raw === 'object' && raw.result !== undefined) {
      const err = new Error(`pCloud ${raw.result}: ${raw.error ?? 'unknown error'}`);
      err.pcloudResult = raw.result;
      throw err;
    }
    const b64 = (typeof raw === 'string' ? raw : bufToBase64(raw)).replace(/\s/g, '');
    const dataUrl = `data:image/jpeg;base64,${b64}`;
    if (!rotation) return dataUrl;
    try { return await rotateDataUrl(dataUrl, rotation); }
    catch (e) { log('fetchThumb rotate error', e.message); return dataUrl; }
  } catch (e) {
    if (e.pcloudResult) throw e; // propagate pCloud errors (e.g. 2009 file not found)
    log('fetchThumb error', e.message);
    return null;
  }
}
