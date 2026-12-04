// Runtime configuration, read once from the environment at startup.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { tailnetAllowedHosts } from "@treycausey/kit/service";
import { spawnBounded } from "@treycausey/kit/spawn";

export type Config = {
  port: number;
  /** The tailscale serve HTTPS port that publishes `port`. */
  publicPort: number;
  dataDir: string;
  /** Base URL the phone uses, without a trailing slash. */
  publicUrl: string;
  /** This Mac's own tailnet IPs: IPA fetches from them never count as downloads (R9). */
  selfIps: Set<string>;
  pushoverToken: string | undefined;
  pushoverUser: string | undefined;
  pushoverBaseUrl: string | undefined;
  /** Attempts for a push that fails definitely (refused, 4xx/5xx). */
  pushTries: number;
  pushTimeoutMs: number;
  /** A pending push waits this long before its first send, so a quick second drop skips it. */
  pushDelayMs: number;
  pushRetryMs: number;
  /** A download with no IPA bytes delivered for this long renders as stopped, with Install back. */
  stallMs: number;
  /** Skip the tailscale CLI (tests). */
  noTailscale: boolean;
  /** Largest IPA a drop accepts; a bigger upload gets 413 before its body is read. */
  maxIpaBytes: number;
};

export const MAX_IPA_BYTES = 1024 ** 3;

const TAILSCALE_BINARIES = [
  "/usr/local/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "tailscale",
];

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
};

const intEnv = (name: string, fallback: number, min: number, max: number): number => {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name}=${JSON.stringify(raw)} must be an integer from ${min} to ${max}`);
  }
  return n;
};

/** Runs `tailscale <args>` with the first binary that starts; null when none does. */
const tailscale = async (args: string[]): Promise<string | null> => {
  for (const bin of TAILSCALE_BINARIES) {
    const r = await spawnBounded([bin, ...args], { timeoutMs: 5000 });
    if (r.error) continue; // not installed at this path
    return r.code === 0 ? r.stdout : null;
  }
  return null;
};

export const loadConfig = async (): Promise<Config> => {
  const port = intEnv("SHELF_PORT", 4193, 1, 65535);
  const publicPort = intEnv("SHELF_PUBLIC_PORT", 4194, 1, 65535);
  const noTailscale = env("SHELF_NO_TAILSCALE") === "1";
  const dataDir = resolve(
    env("SHELF_DATA") ?? join(homedir(), "Library", "Application Support", "airship-shelf"),
  );

  let publicUrl = env("SHELF_PUBLIC_URL")?.replace(/\/+$/, "");
  const selfIps = new Set<string>(
    (env("SHELF_SELF_IPS") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  );
  if (!noTailscale) {
    if (!publicUrl) {
      const names = tailnetAllowedHosts([publicPort]);
      if (names.fqdn) publicUrl = `https://${names.fqdn}:${publicPort}`;
      else if (names.warning) console.warn(`shelf: ${names.warning}`);
    }
    // kit's tailnetAllowedHosts folds the IPs into host:port entries, so read them directly
    // (the same `tailscale ip` call airship.py makes).
    const ips = await tailscale(["ip"]);
    for (const ip of (ips ?? "").split("\n")) if (ip.trim()) selfIps.add(ip.trim());
  }
  if (!publicUrl) {
    publicUrl = `http://127.0.0.1:${port}`;
    console.warn(
      `shelf: no SHELF_PUBLIC_URL and no tailscale name; install links use ${publicUrl}, which the phone cannot reach`,
    );
  }

  return {
    port,
    publicPort,
    dataDir,
    publicUrl,
    selfIps,
    pushoverToken: env("PUSHOVER_TOKEN"),
    pushoverUser: env("PUSHOVER_USER"),
    pushoverBaseUrl: env("PUSHOVER_BASE_URL"),
    pushTries: intEnv("SHELF_PUSH_TRIES", 2, 1, 10),
    pushTimeoutMs: intEnv("SHELF_PUSH_TIMEOUT_MS", 15_000, 100, 60_000),
    pushDelayMs: intEnv("SHELF_PUSH_DELAY_MS", 3_000, 0, 600_000),
    pushRetryMs: intEnv("SHELF_PUSH_RETRY_MS", 30_000, 0, 3_600_000),
    stallMs: intEnv("SHELF_STALL_MS", 30_000, 100, 3_600_000),
    noTailscale,
    maxIpaBytes: intEnv("SHELF_MAX_IPA_BYTES", MAX_IPA_BYTES, 1024, MAX_IPA_BYTES),
  };
};
