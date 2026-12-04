// Reads what the shelf needs from an IPA: identity from Info.plist and the largest app icon,
// converted from Apple's CgBI-crushed PNG to a standard one with `sips` (checked on a real IPA:
// sips swaps BGRA to RGB and drops the CgBI chunk).
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnBounded } from "@treycausey/kit/spawn";

export type IpaInfo = {
  bundleId: string;
  /** CFBundleVersion. */
  build: string;
  /** CFBundleShortVersionString, or the build number when absent. */
  version: string;
  name: string;
};

export class IpaError extends Error {}

const run = async (argv: string[], timeoutMs = 30_000): Promise<string | null> => {
  const r = await spawnBounded(argv, { timeoutMs });
  return r.code === 0 ? r.stdout : null;
};

/** One Info.plist value as text, or null when the key is missing. */
const plistValue = async (plist: string, keyPath: string, format: "raw" | "json") => {
  const out = await run(["/usr/bin/plutil", "-extract", keyPath, format, "-o", "-", plist], 10_000);
  return out === null ? null : out.replace(/\n$/, "");
};

export const MAX_PNG_BYTES = 10 * 1024 ** 2;
export const MAX_PNGS_TOTAL_BYTES = 50 * 1024 ** 2;

/** Member name → uncompressed size, from `unzip -l` ("  Length  MM-DD-YYYY HH:MM   Name"). */
export const memberSizes = (listing: string): Map<string, number> => {
  const out = new Map<string, number>();
  for (const line of listing.split("\n")) {
    const m = /^\s*(\d+)\s+\d{2}-\d{2}-\d{2,4}\s+\d{2}:\d{2}\s{3}(.+)$/.exec(line);
    if (m) out.set(m[2]!, Number(m[1]));
  }
  return out;
};

/** unzip treats these as wildcards in member names. */
const literal = (name: string): string => name.replace(/[[\]*?\\]/g, (c) => `\\${c}`);

const pngWidth = (path: string): number => {
  try {
    const d = readFileSync(path);
    // The IHDR chunk follows the signature, or a CgBI chunk (16 bytes) in a crushed PNG.
    for (const at of [8, 24]) {
      if (d.toString("latin1", at + 4, at + 8) === "IHDR") return d.readUInt32BE(at + 8);
    }
  } catch {}
  return 0;
};

const iconNames = async (plist: string): Promise<string[]> => {
  const names = new Set<string>();
  for (const key of [
    "CFBundleIcons.CFBundlePrimaryIcon.CFBundleIconFiles",
    "CFBundleIcons~ipad.CFBundlePrimaryIcon.CFBundleIconFiles",
    "CFBundleIconFiles",
  ]) {
    const raw = await plistValue(plist, key, "json");
    if (!raw) continue;
    try {
      const list: unknown = JSON.parse(raw);
      if (Array.isArray(list)) for (const n of list) if (typeof n === "string") names.add(n);
    } catch {}
  }
  return [...names];
};

/**
 * Reads `ipa` and, when it has an icon, writes the largest one as a standard PNG to `iconOut`.
 * Throws IpaError for anything that is not an iOS app archive.
 */
export const readIpa = async (
  ipa: string,
  iconOut: string,
): Promise<IpaInfo & { hasIcon: boolean }> => {
  const listing = await run(["/usr/bin/unzip", "-Z1", ipa]);
  if (listing === null) throw new IpaError("not a valid .ipa (zip) file");
  const members = listing.split("\n").filter(Boolean);
  const infos = members.filter(
    (n) => n.startsWith("Payload/") && n.endsWith(".app/Info.plist") && n.split("/").length === 3,
  );
  if (infos.length !== 1) {
    throw new IpaError(
      infos.length === 0
        ? "no Payload/*.app/Info.plist in the IPA: is this a real iOS app archive?"
        : `expected one app bundle, found ${infos.length}`,
    );
  }
  const info = infos[0]!;
  const appDir = info.slice(0, -"/Info.plist".length);
  // Extract root-level PNGs by their declared (uncompressed) sizes, so a hostile archive cannot
  // fill the disk: skip any member over 10 MB and stop at 50 MB in total.
  const sizes = memberSizes((await run(["/usr/bin/unzip", "-l", ipa])) ?? "");
  let total = 0;
  const rootPngs = members.filter((n) => {
    if (!(n.startsWith(`${appDir}/`) && n.split("/").length === 3 && n.endsWith(".png"))) return false;
    const size = sizes.get(n);
    if (size === undefined || size > MAX_PNG_BYTES || total + size > MAX_PNGS_TOTAL_BYTES) return false;
    total += size;
    return true;
  });

  const work = mkdtempSync(join(tmpdir(), "shelf-ipa-"));
  try {
    const extract = await spawnBounded(
      ["/usr/bin/unzip", "-o", "-q", ipa, literal(info), ...rootPngs.map(literal), "-d", work],
      { timeoutMs: 60_000 },
    );
    if (extract.code !== 0) throw new IpaError("could not extract Info.plist from the IPA");
    const plist = join(work, info);
    const bundleId = await plistValue(plist, "CFBundleIdentifier", "raw");
    if (!bundleId) throw new IpaError("Info.plist is missing CFBundleIdentifier");
    const short = await plistValue(plist, "CFBundleShortVersionString", "raw");
    const build = (await plistValue(plist, "CFBundleVersion", "raw")) ?? short;
    if (!build) throw new IpaError("Info.plist has neither CFBundleVersion nor CFBundleShortVersionString");
    const name =
      (await plistValue(plist, "CFBundleDisplayName", "raw")) ||
      (await plistValue(plist, "CFBundleName", "raw")) ||
      basename(appDir, ".app");

    const wanted = await iconNames(plist);
    const candidates = rootPngs.filter((n) => {
      const file = basename(n);
      return file.startsWith("AppIcon") || wanted.some((w) => file.startsWith(w));
    });
    let best: string | null = null;
    let bestWidth = 0;
    for (const c of candidates) {
      const w = pngWidth(join(work, c));
      if (w > bestWidth) {
        best = c;
        bestWidth = w;
      }
    }
    let hasIcon = false;
    if (best) {
      // Convert to a temp name beside the target and rename, so a reader never sees half a PNG.
      const partial = `${iconOut}.${process.pid}.${Date.now()}.tmp.png`;
      const conv = await spawnBounded(
        ["/usr/bin/sips", "-s", "format", "png", join(work, best), "--out", partial],
        { timeoutMs: 30_000 },
      );
      hasIcon = conv.code === 0 && isStandardPng(partial);
      if (hasIcon) renameSync(partial, iconOut);
      else rmSync(partial, { force: true });
    }
    return { bundleId, build, version: short ?? build, name, hasIcon };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

/** True when `path` is a PNG a browser can show: the signature, then IHDR (no CgBI chunk). */
export const isStandardPng = (path: string): boolean => {
  try {
    if (statSync(path).size < 33) return false;
    const d = readFileSync(path);
    return (
      d.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
      d.toString("latin1", 12, 16) === "IHDR"
    );
  } catch {
    return false;
  }
};
