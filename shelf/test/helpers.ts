// Test seams: a real shelf process on a free port and a temp data dir, a fake
// Pushover-compatible server, and synthetic IPAs built with the system zip.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { minimalEnv, type RunningServer, spawnServer } from "@treycausey/kit/e2e";
import { encodePng } from "../src/png.ts";

export const SHELF_DIR = resolve(import.meta.dir, "..");
export const SELF_IP = "100.64.0.5";
export const PHONE_IP = "100.64.0.7";
export const PUBLIC_URL = "https://shelf.example.ts.net:4194";

export const tempDir = (prefix: string): string => mkdtempSync(join(tmpdir(), `shelf-test-${prefix}-`));

// ------------------------------------------------------------------ fake Pushover

export type FakeReply = "ok" | "500" | "502" | "hang";

export type FakePush = {
  url: string;
  received: Record<string, string>[];
  /** Replies used in order; the last one repeats. */
  replies: FakeReply[];
  stop: () => void;
};

export const fakePushover = (replies: FakeReply[] = ["ok"]): FakePush => {
  const state: FakePush = { url: "", received: [], replies, stop: () => {} };
  let n = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const form = Object.fromEntries(new URLSearchParams(await req.text()));
      state.received.push(form);
      const reply = state.replies[Math.min(n++, state.replies.length - 1)] ?? "ok";
      if (reply === "hang") return new Promise<Response>(() => {});
      if (reply === "500") return Response.json({ status: 0, errors: ["boom"] }, { status: 500 });
      if (reply === "502") return new Response("bad gateway", { status: 502 });
      return Response.json({ status: 1, request: `req-${n}` });
    },
  });
  state.url = `http://127.0.0.1:${server.port}`;
  state.stop = () => server.stop(true);
  return state;
};

// ------------------------------------------------------------------ shelf process

export type TestShelf = RunningServer & { dataDir: string; env: Record<string, string> };

export const startTestShelf = async (
  opts: { dataDir?: string; push?: FakePush; env?: Record<string, string> } = {},
): Promise<TestShelf> => {
  const dataDir = opts.dataDir ?? tempDir("data");
  let envUsed: Record<string, string> = {};
  const server = await spawnServer({
    argv: ["bun", "run", join(SHELF_DIR, "src", "main.ts")],
    cwd: SHELF_DIR,
    env: (port) => {
      envUsed = minimalEnv({
        SHELF_PORT: String(port),
        SHELF_DATA: dataDir,
        SHELF_NO_TAILSCALE: "1",
        SHELF_PUBLIC_URL: PUBLIC_URL,
        SHELF_SELF_IPS: SELF_IP,
        PUSHOVER_TOKEN: "tok-test",
        PUSHOVER_USER: "usr-test",
        PUSHOVER_BASE_URL: opts.push?.url ?? "http://127.0.0.1:9",
        SHELF_PUSH_DELAY_MS: "0",
        SHELF_PUSH_RETRY_MS: "100",
        SHELF_PUSH_TIMEOUT_MS: "600",
        ...opts.env,
      });
      return envUsed;
    },
    readyTimeoutMs: 30_000,
  });
  return Object.assign(server, { dataDir, env: envUsed });
};

/** Starts another shelf process on the same data dir (and the same env otherwise). */
export const restartOn = (shelf: TestShelf, push?: FakePush, env: Record<string, string> = {}) =>
  startTestShelf({ dataDir: shelf.dataDir, push, env });

// ------------------------------------------------------------------ IPAs

const plist = (entries: Record<string, string>): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${Object.entries(entries)
    .map(([k, v]) => `<key>${k}</key><string>${v.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`)
    .join("")}</dict></plist>
`;

/** A minimal IPA: Payload/<name>.app/Info.plist, an AppIcon PNG, and `salt` to vary the bytes. */
export const makeIpa = async (
  bundle: string,
  build: string,
  opts: {
    name?: string;
    version?: string;
    salt?: string;
    icon?: boolean;
    padBytes?: number;
    /** More files at the app bundle's root, by name. */
    extra?: Record<string, Uint8Array>;
  } = {},
): Promise<string> => {
  const dir = tempDir("ipa");
  const name = opts.name ?? "Demo";
  const app = join(dir, "Payload", `${name}.app`);
  mkdirSync(app, { recursive: true });
  writeFileSync(
    join(app, "Info.plist"),
    plist({
      CFBundleIdentifier: bundle,
      CFBundleVersion: build,
      CFBundleShortVersionString: opts.version ?? "1.0",
      CFBundleName: name,
    }),
  );
  if (opts.icon !== false) {
    const size = 120;
    const rgb = new Uint8Array(size * size * 3);
    for (let i = 0; i < size * size; i++) rgb.set([47, 90, 80], i * 3);
    writeFileSync(join(app, "AppIcon60x60@2x.png"), encodePng(size, size, rgb));
  }
  // Random bytes defeat zip compression, so padBytes sets the IPA size for Range tests.
  const pad = new Uint8Array(opts.padBytes ?? 0);
  crypto.getRandomValues(pad.subarray(0, Math.min(pad.length, 65536)));
  writeFileSync(join(app, "salt"), `${opts.salt ?? crypto.randomUUID()}\n`);
  if (pad.length) writeFileSync(join(app, "pad.bin"), pad);
  for (const [file, bytes] of Object.entries(opts.extra ?? {})) writeFileSync(join(app, file), bytes);
  const out = join(dir, `${name}-${build}.ipa`);
  const zip = Bun.spawnSync(["/usr/bin/zip", "-q", "-r", "-X", out, "Payload"], { cwd: dir });
  if (zip.exitCode !== 0) throw new Error(`zip failed: ${zip.stderr.toString()}`);
  return out;
};

export const cleanup = (...dirs: string[]) => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
};

// ------------------------------------------------------------------ HTTP

export const drop = async (
  base: string,
  ipa: string,
  fields: Record<string, string> = {},
): Promise<{ status: number; body: any }> => {
  const fd = new FormData();
  fd.set("ipa", Bun.file(ipa), "app.ipa");
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  const res = await fetch(`${base}/api/builds`, { method: "POST", body: fd });
  return { status: res.status, body: await res.json() };
};

export const receipt = async (base: string, body: Record<string, unknown>) => {
  const res = await fetch(`${base}/api/receipts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

export const getBuild = async (base: string, id: number): Promise<any> =>
  ((await (await fetch(`${base}/api/builds/${id}`)).json()) as any).build;

/** Polls `check` until it returns a truthy value, or fails after `ms`. */
export const eventually = async <T>(check: () => T | Promise<T>, ms = 8_000, what = "condition"): Promise<T> => {
  const deadline = Date.now() + ms;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
};

/** Reads the shelf database directly (read-only), for rows the API does not show. */
export const readDb = <T>(dataDir: string, fn: (db: Database) => T): T => {
  const db = new Database(join(dataDir, "shelf.db"), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
