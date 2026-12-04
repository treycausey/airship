// R7, second half: the shelf is behind main when the repo's main has commits after the
// current build's commit. Read on request, cached for 60 s per (repo, commit).
import { isAbsolute } from "node:path";
import { spawnBounded } from "@treycausey/kit/spawn";

const TTL_MS = 60_000;
const SHA = /^[0-9a-f]{7,64}$/i;
const cache = new Map<string, { at: number; value: Promise<number | null> }>();

const count = async (repo: string, commit: string): Promise<number | null> => {
  const r = await spawnBounded(["git", "-C", repo, "rev-list", "--count", `${commit}..main`, "--"], {
    timeoutMs: 5_000,
  });
  if (r.code !== 0) return null;
  const n = Number(r.stdout.trim());
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/** Commits on main after `commit`, or null when the repo, commit or main cannot be read. */
export const behindMain = (repo: string | null, commit: string | null): Promise<number | null> => {
  if (!repo || !commit || !isAbsolute(repo) || !SHA.test(commit)) return Promise.resolve(null);
  const key = `${repo}\0${commit}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = count(repo, commit);
  cache.set(key, { at: Date.now(), value });
  return value;
};
