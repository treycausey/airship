// Build numbers (CFBundleVersion) are compared as tuples of dotted integers (plan R2,
// build-number policy). Anything else is refused with the stamping hint.

export const STAMP_HINT =
  "stamp the build number with CURRENT_PROJECT_VERSION=$(git rev-list --count HEAD) " +
  "(airship pack --project … does this for you)";

const DOTTED = /^\d+(\.\d+)*$/;

/** The integer parts of a build number, or null when it is not dotted integers. */
export const parseBuild = (raw: string): number[] | null => {
  const s = raw.trim();
  if (!DOTTED.test(s) || s.length > 64) return null;
  const parts = s.split(".").map((p) => Number(p));
  return parts.every((n) => Number.isSafeInteger(n)) ? parts : null;
};

/** -1, 0 or 1. Missing parts count as 0, so "1" equals "1.0". Both must parse. */
export const compareBuilds = (a: string, b: string): number => {
  const x = parseBuild(a);
  const y = parseBuild(b);
  if (!x || !y) throw new Error(`not a dotted-integer build number: ${!x ? a : b}`);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
};

/** The highest of `builds` that parse, or null. */
export const maxBuild = (builds: readonly string[]): string | null => {
  let best: string | null = null;
  for (const b of builds) {
    if (!parseBuild(b)) continue;
    if (best === null || compareBuilds(b, best) > 0) best = b;
  }
  return best;
};
