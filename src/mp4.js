const TOP_LEVEL_BOXES = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'uuid', 'meta', 'moof', 'sidx', 'styp']);
const HOP_BYTES      = 4096;
const MAX_MOOV_BYTES = 4 * 1024 * 1024;

// Returns the bytes extractMP4Meta needs. Phones usually write moov after the
// video data, so when it isn't in the head this follows the top-level box
// sizes to it, costing one small request per box. Falls back to the head.
// fetchRange(from, to) takes inclusive byte offsets.
export async function fetchMoov(head, fetchRange) {
  let buf = head, base = 0, pos = 0;
  try {
    for (let hop = 0; hop < 12; hop++) {
      if (pos - base + 16 > buf.byteLength) {
        if (pos === base && hop > 0) return head;
        buf  = await fetchRange(pos, pos + HOP_BYTES - 1);
        base = pos;
        if (buf.byteLength < 16) return head;
      }
      const off  = pos - base;
      const view = new DataView(buf);
      const type = String.fromCharCode(...new Uint8Array(buf, off + 4, 4));
      if (!TOP_LEVEL_BOXES.has(type)) return head;
      let size = view.getUint32(off, false);
      if (size === 1) size = Number(view.getBigUint64(off + 8, false)); // 64-bit size
      if (type === 'moov') {
        const len = size === 0 ? MAX_MOOV_BYTES : Math.min(size, MAX_MOOV_BYTES);
        if (off + len <= buf.byteLength) return buf.slice(off, off + len);
        return await fetchRange(pos, pos + len - 1);
      }
      if (size < 8) return head; // 0 = runs to end of file, so no moov follows
      pos += size;
    }
  } catch { /* e.g. range past the end of the file */ }
  return head;
}

// Parse GPS and creation date from an MP4/QuickTime file's moov box, which
// must be in `buffer` — see fetchMoov.
export function extractMP4Meta(buffer) {
  const view = new DataView(buffer);
  const end  = buffer.byteLength;

  function u8(o)  { return view.getUint8(o); }
  function u32(o) { return view.getUint32(o, false); }
  function u16(o) { return view.getUint16(o, false); }
  function s4(o)  { return String.fromCharCode(u8(o), u8(o+1), u8(o+2), u8(o+3)); }

  function findBox(start, stop, type) {
    let p = start;
    while (p + 8 <= stop) {
      const sz = u32(p);
      if (sz < 8) break;
      if (s4(p + 4) === type) return { ps: p + 8, end: Math.min(p + sz, stop) };
      p += sz;
    }
    return null;
  }

  function findAllBoxes(start, stop, type) {
    const found = [];
    let p = start;
    while (p + 8 <= stop) {
      const sz = u32(p);
      if (sz < 8) break;
      if (s4(p + 4) === type) found.push({ ps: p + 8, end: Math.min(p + sz, stop) });
      p += sz;
    }
    return found;
  }

  const moov = findBox(0, end, 'moov');
  if (!moov) return {};

  const result = {};

  // trak/tkhd: rotation from the track's transformation matrix. Real-world
  // camera apps only ever emit axis-aligned 0/90/180/270 rotations even
  // though the matrix format technically supports arbitrary transforms, so
  // atan2(b, a) rounded to the nearest 90° recovers it reliably (this is the
  // same value exiftool reports as the composite "Rotation" tag). pCloud's
  // getthumb does not appear to apply this to the video poster it generates,
  // so it's corrected for client-side wherever a thumbnail is displayed.
  for (const trak of findAllBoxes(moov.ps, moov.end, 'trak')) {
    const tkhd = findBox(trak.ps, trak.end, 'tkhd');
    if (!tkhd) continue;
    const ver = u8(tkhd.ps);
    const matrixOff = tkhd.ps + (ver === 1 ? 52 : 40);
    if (matrixOff + 44 > end) continue;
    const width  = u32(matrixOff + 36) / 65536;
    const height = u32(matrixOff + 40) / 65536;
    if (width <= 0 || height <= 0) continue; // audio/other non-visual tracks have 0x0 here
    const s32 = o => view.getInt32(o, false);
    const a = s32(matrixOff) / 65536, b = s32(matrixOff + 4) / 65536;
    const deg = (Math.round(Math.atan2(b, a) * 180 / Math.PI / 90) * 90 + 360) % 360;
    if (deg) result.rotation = deg;
    break; // first video track found
  }

  // mvhd: creation time in seconds since 1904-01-01 (QuickTime epoch)
  const mvhd = findBox(moov.ps, moov.end, 'mvhd');
  if (mvhd) {
    const ver = u8(mvhd.ps);
    const ct  = ver === 1
      ? Number(view.getBigUint64(mvhd.ps + 4, false))
      : u32(mvhd.ps + 4);
    // An unset camera clock gives a date around 1904; no video predates 1970.
    const ts = (ct - 2082844800) * 1000;
    if (ts > 0) result.ts = ts;
  }

  // udta/©xyz: ISO 6709 GPS string e.g. "+48.8566+002.3522/"
  const udta = findBox(moov.ps, moov.end, 'udta');
  if (udta) {
    let p = udta.ps;
    while (p + 8 <= udta.end) {
      const sz = u32(p);
      if (sz < 8) break;
      // ©xyz = 0xA9 0x78 0x79 0x7A
      if (u8(p+4) === 0xA9 && u8(p+5) === 0x78 && u8(p+6) === 0x79 && u8(p+7) === 0x7A) {
        const textLen = u16(p + 8);
        if (p + 12 + textLen <= end) {
          const str = new TextDecoder().decode(new Uint8Array(buffer, p + 12, textLen));
          const m = str.match(/([+-]\d+\.?\d*)([+-]\d+\.?\d*)/);
          if (m) {
            const lat = parseFloat(m[1]), lng = parseFloat(m[2]);
            if (!isNaN(lat) && !isNaN(lng)) { result.lat = lat; result.lng = lng; }
          }
        }
        break;
      }
      p += sz;
    }
  }

  return result;
}

export const isVideo = name => /\.(mp4|mov|3gp|3gpp|avi)$/i.test(name ?? '');
