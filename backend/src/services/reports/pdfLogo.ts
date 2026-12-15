/**
 * Space Automation logo for PDF reports (backend/assets/space-automation-logo.png, a copy of the
 * frontend's public/icon.png so backend builds are self-contained).
 *
 * Dependency-free: the PNG (8-bit, non-interlaced, RGB or RGBA) is decoded once, cropped to its
 * opaque area, downsampled with an alpha-weighted box filter (no dark fringes) and cached as two
 * deflated planes: RGB for the Image XObject and alpha for its /SMask. Any problem (missing file,
 * unsupported PNG) returns null and the PDF falls back to a vector emblem.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

export interface PdfImage {
  width: number;
  height: number;
  /** Deflated RGB samples (8 bits per component). */
  rgb: Buffer;
  /** Deflated alpha samples (8 bits), or null when the image is opaque. */
  alpha: Buffer | null;
}

/** Same depth from src/services/reports and dist/services/reports. */
export const LOGO_PATH = path.resolve(__dirname, '..', '..', '..', 'assets', 'space-automation-logo.png');
const MAX_HEIGHT_PX = 160;   // ~4x the printed height (40 pt): crisp when zoomed or printed

interface Raster { width: number; height: number; channels: 3 | 4; data: Uint8Array }

/** Decode an 8-bit, non-interlaced RGB / RGBA PNG; null for anything else. */
export function decodePng(buf: Buffer): Raster | null {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  let off = 8;
  let width = 0, height = 0, colorType = -1, bitDepth = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const body = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      bitDepth = body[8]; colorType = body[9]; interlace = body[12];
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6) || !width || !height || width * height > 16_000_000) return null;
  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return null;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[dst + x - channels] : 0;
      const b = y > 0 ? out[dst - stride + x] : 0;
      const c = x >= channels && y > 0 ? out[dst - stride + x - channels] : 0;
      let v = raw[src + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) return null;
      out[dst + x] = v & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

/** Crop to the opaque area and downsample to at most maxHeight rows; RGB + alpha planes (raw). */
export function prepareLogo(r: Raster, maxHeight = MAX_HEIGHT_PX): { width: number; height: number; rgb: Uint8Array; alpha: Uint8Array | null } {
  const alphaAt = (x: number, y: number) => (r.channels === 4 ? r.data[(y * r.width + x) * 4 + 3] : 255);
  let x0 = r.width, y0 = r.height, x1 = -1, y1 = -1;
  for (let y = 0; y < r.height; y++) for (let x = 0; x < r.width; x++) {
    if (alphaAt(x, y) > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = r.width - 1; y1 = r.height - 1; }
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const scale = Math.min(1, maxHeight / ch);
  const w = Math.max(1, Math.round(cw * scale)), h = Math.max(1, Math.round(ch * scale));
  const rgb = new Uint8Array(w * h * 3);
  const alpha = r.channels === 4 ? new Uint8Array(w * h) : null;
  for (let oy = 0; oy < h; oy++) {
    const sy0 = y0 + Math.floor((oy * ch) / h), sy1 = Math.max(sy0 + 1, y0 + Math.floor(((oy + 1) * ch) / h));
    for (let ox = 0; ox < w; ox++) {
      const sx0 = x0 + Math.floor((ox * cw) / w), sx1 = Math.max(sx0 + 1, x0 + Math.floor(((ox + 1) * cw) / w));
      let sr = 0, sg = 0, sb = 0, sa = 0, n = 0;
      for (let y = sy0; y < sy1; y++) for (let x = sx0; x < sx1; x++) {
        const i = (y * r.width + x) * r.channels;
        const a = r.channels === 4 ? r.data[i + 3] : 255;
        sr += r.data[i] * a; sg += r.data[i + 1] * a; sb += r.data[i + 2] * a; sa += a; n++;
      }
      const o = oy * w + ox;
      // Alpha-weighted colour: transparent pixels never darken the edge.
      rgb[o * 3] = sa ? Math.round(sr / sa) : 255;
      rgb[o * 3 + 1] = sa ? Math.round(sg / sa) : 255;
      rgb[o * 3 + 2] = sa ? Math.round(sb / sa) : 255;
      if (alpha) alpha[o] = Math.round(sa / n);
    }
  }
  return { width: w, height: h, rgb, alpha };
}

let cached: PdfImage | null | undefined;

/** The prepared logo (decoded once per process), or null when unavailable. */
export function loadLogo(file = LOGO_PATH): PdfImage | null {
  if (file === LOGO_PATH && cached !== undefined) return cached;
  let result: PdfImage | null = null;
  try {
    const raster = decodePng(fs.readFileSync(file));
    if (raster) {
      const p = prepareLogo(raster);
      result = {
        width: p.width, height: p.height,
        rgb: zlib.deflateSync(Buffer.from(p.rgb)),
        alpha: p.alpha ? zlib.deflateSync(Buffer.from(p.alpha)) : null,
      };
    }
  } catch {
    result = null;
  }
  if (file === LOGO_PATH) cached = result;
  return result;
}
