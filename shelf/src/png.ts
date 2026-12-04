// A tiny PNG writer for the two images the shelf draws itself: the home-screen web clip and
// the placeholder for an IPA without a readable icon. Both are the paper-cut stack from
// TASTE.md, drawn with a rounded-rectangle distance function and 4x supersampling.
import { deflateSync } from "node:zlib";

type Rgb = [number, number, number];

const hex = (h: string): Rgb => [
  Number.parseInt(h.slice(1, 3), 16),
  Number.parseInt(h.slice(3, 5), 16),
  Number.parseInt(h.slice(5, 7), 16),
];

const chunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)) >>> 0);
  return out;
};

/** Encodes an opaque RGB image (row-major, 3 bytes per pixel). */
export const encodePng = (width: number, height: number, rgb: Uint8Array): Uint8Array<ArrayBuffer> => {
  const raw = new Uint8Array(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0; // filter: none
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit, truecolour
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Signed distance from (px, py) to a rounded rectangle; negative inside. */
const roundedRect = (
  px: number,
  py: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): number => {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const qx = Math.abs(px - cx) - w / 2 + r;
  const qy = Math.abs(py - cy) - h / 2 + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};

type Shape = { color: Rgb; inside: (x: number, y: number) => boolean };

const render = (size: number, background: Rgb, shapes: Shape[]): Uint8Array<ArrayBuffer> => {
  const ss = 4;
  const rgb = new Uint8Array(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) / size;
          const w = (y + (sy + 0.5) / ss) / size;
          let c = background;
          for (const s of shapes) if (s.inside(u, w)) c = s.color;
          r += c[0];
          g += c[1];
          b += c[2];
        }
      }
      const i = (y * size + x) * 3;
      rgb[i] = Math.round(r / (ss * ss));
      rgb[i + 1] = Math.round(g / (ss * ss));
      rgb[i + 2] = Math.round(b / (ss * ss));
    }
  }
  return encodePng(size, size, rgb);
};

/** Three cut planes, the top one carrying a signal dot. Coordinates are in 0..1. */
const stack = (size: number, dot: boolean): Uint8Array<ArrayBuffer> => {
  const plane = (dx: number, color: string): Shape => ({
    color: hex(color),
    inside: (x, y) => roundedRect(x, y, 0.2 + dx, 0.22 + dx, 0.5, 0.5, 0.09) < 0,
  });
  const shadow = (dx: number): Shape => ({
    color: hex("#10251f"),
    inside: (x, y) => roundedRect(x, y, 0.2 + dx + 0.02, 0.22 + dx + 0.03, 0.5, 0.5, 0.09) < 0,
  });
  const shapes: Shape[] = [
    shadow(0.12),
    plane(0.12, "#1d3a34"),
    shadow(0.06),
    plane(0.06, "#24453f"),
    shadow(0),
    plane(0, "#2f5a50"),
    {
      color: hex("#8fae9a"),
      inside: (x, y) => roundedRect(x, y, 0.27, 0.31, 0.26, 0.05, 0.025) < 0,
    },
    {
      color: hex("#8fae9a"),
      inside: (x, y) => roundedRect(x, y, 0.27, 0.4, 0.17, 0.05, 0.025) < 0,
    },
  ];
  if (dot) {
    shapes.push({
      color: hex("#f2b84b"),
      inside: (x, y) => Math.hypot(x - 0.6, y - 0.6) < 0.055,
    });
  }
  return render(size, hex("#16302b"), shapes);
};

let webClip: Uint8Array<ArrayBuffer> | null = null;
let placeholder: Uint8Array<ArrayBuffer> | null = null;

/** 180x180 apple-touch-icon. */
export const webClipPng = (): Uint8Array<ArrayBuffer> => {
  webClip ??= stack(180, true);
  return webClip;
};

/** 180x180 stand-in for an app whose IPA has no readable icon. */
export const placeholderIconPng = (): Uint8Array<ArrayBuffer> => {
  placeholder ??= stack(180, false);
  return placeholder;
};
