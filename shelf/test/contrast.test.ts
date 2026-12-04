// WCAG contrast for every text/background token pair the page's CSS uses (TASTE.md quality
// bar). Token values are read from the page's own :root, so a palette change is checked.
import { expect, test } from "bun:test";
import { CSS } from "../src/page.ts";

const tokens = Object.fromEntries(
  [...(/:root\{([^}]*)\}/.exec(CSS)?.[1] ?? "").matchAll(/--([a-z0-9]+):(#[0-9a-f]{6})/gi)].map((m) => [m[1]!, m[2]!]),
);

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const ratio =(a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

type Pair = { fg: string; bg: string; min: 4.5 | 3; where: string };

// Every place a token colours text or a UI part, and the surface it sits on.
const PAIRS: Pair[] = [
  { fg: "ink", bg: "page", min: 4.5, where: "header h1" },
  { fg: "ink", bg: "plane", min: 4.5, where: "h2, version, state words, notes" },
  { fg: "sage", bg: "page", min: 4.5, where: "header .live, .hint" },
  { fg: "sage", bg: "plane", min: 4.5, where: "meta, (build), Install again, N more, byte counts" },
  { fg: "sage", bg: "deep1", min: 4.5, where: "text over the first under-plane" },
  { fg: "sage", bg: "deep2", min: 4.5, where: "text over the second under-plane" },
  { fg: "signal", bg: "page", min: 4.5, where: "header .live.off" },
  { fg: "signal", bg: "plane", min: 4.5, where: ".word.signal, .tell" },
  { fg: "page", bg: "ink", min: 4.5, where: ".btn label" },
  { fg: "page", bg: "sage", min: 4.5, where: ".btn:active label" },
  { fg: "sage", bg: "edge", min: 3, where: ".icon.ph letter (26 px semibold: large text)" },
  { fg: "sage", bg: "deep2", min: 3, where: "progress fill on its track" },
  { fg: "sage", bg: "plane", min: 3, where: ":target ring" },
  { fg: "signal", bg: "plane", min: 3, where: "New dot" },
  { fg: "ink", bg: "plane", min: 3, where: ".btn shape on the card" },
];

test("the palette is the one TASTE.md names, with every token a 6-digit hex", () => {
  for (const t of ["page", "plane", "edge", "deep1", "deep2", "sage", "ink", "signal"]) {
    expect(tokens[t]).toMatch(/^#[0-9a-f]{6}$/i);
  }
});

for (const p of PAIRS) {
  test(`${p.fg} on ${p.bg} ≥ ${p.min}:1 (${p.where})`, () => {
    const r = ratio(tokens[p.fg]!, tokens[p.bg]!);
    expect(r).toBeGreaterThanOrEqual(p.min); // unrounded: 4.49 fails
  });
}

test("every token the CSS uses as a text colour is in the pair table", () => {
  const used = new Set([...CSS.matchAll(/(?:^|[;{])color:var\(--([a-z0-9]+)\)/g)].map((m) => m[1]!));
  const covered = new Set(PAIRS.map((p) => p.fg));
  expect([...used].filter((t) => !covered.has(t))).toEqual([]);
  expect(used.size).toBeGreaterThan(0);
});
