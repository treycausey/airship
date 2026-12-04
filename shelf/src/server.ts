// HTTP routes for the shelf. Binds 127.0.0.1 only; tailscale serve --https=<publicPort>
// publishes it. See README.md for the route list.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { healthHandler, releaseCommit, requestGuard, tailnetRequestGuard } from "@treycausey/kit/service";
import type { Config } from "./config.ts";
import {
  addDownloadSpan,
  allBuilds,
  type BuildRow,
  buildById,
  buildByNumber,
  buildBySha,
  dropBuild,
  installedByBundle,
  isBehind,
  markDownloading,
  openShelfDb,
  outboxRow,
  recordReceipt,
} from "./db.ts";
import { Hub } from "./events.ts";
import { behindMain } from "./git.ts";
import { IpaError, readIpa } from "./ipa.ts";
import { MultipartError, receiveMultipart, type Upload } from "./multipart.ts";
import { type Outbox, startOutbox } from "./outbox.ts";
import { type Card, type CardState, isMobileSafari, renderCards, renderPage } from "./page.ts";
import { placeholderIconPng, webClipPng } from "./png.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const MAX_WAIT_S = 240;
const NO_STORE = { "cache-control": "no-store" };

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: NO_STORE });
const fail = (status: number, error: string): Response => json({ error }, status);

/** Room for the multipart boundaries and text fields around the IPA. */
const FORM_OVERHEAD_BYTES = 1024 ** 2;
/** Temp files older than this in incoming/ are left from a crash (another process may still
 * be writing a younger one, so the startup sweep spares those). */
const INCOMING_STALE_MS = 60 * 60_000;

const sweepIncoming = (dir: string): void => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    try {
      if (Date.now() - statSync(p).mtimeMs > INCOMING_STALE_MS) rmSync(p, { force: true, recursive: true });
    } catch {}
  }
};

const xmlEsc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);

export type Shelf = {
  url: string;
  port: number;
  db: Database;
  hub: Hub;
  outbox: Outbox;
  stop: () => Promise<void>;
};

export const startShelf = (cfg: Config): Shelf => {
  const ipaDir = join(cfg.dataDir, "ipas");
  const iconDir = join(cfg.dataDir, "icons");
  const incoming = join(cfg.dataDir, "incoming");
  for (const d of [ipaDir, iconDir, incoming]) mkdirSync(d, { recursive: true });
  sweepIncoming(incoming);
  const db = openShelfDb(join(cfg.dataDir, "shelf.db"));
  const hub = new Hub();
  const outbox = startOutbox(db, cfg, (id) => hub.change(id));

  const ipaPath = (b: BuildRow) => join(ipaDir, `${b.sha256}.ipa`);
  const iconPath = (b: BuildRow) => join(iconDir, `${b.sha256}.png`);
  const buildUrl = (b: BuildRow) => `${cfg.publicUrl}/b/${b.id}`;
  const installUrl = (b: BuildRow) =>
    `itms-services://?action=download-manifest&url=${encodeURIComponent(`${buildUrl(b)}/manifest.plist`)}`;

  // ------------------------------------------------------------------ guard
  const publicHost = (() => {
    try {
      return new URL(cfg.publicUrl).host.toLowerCase();
    } catch {
      return null;
    }
  })();
  const loopback = ["127.0.0.1", "localhost", "[::1]"].map((h) => `${h}:${cfg.port}`);
  const extraHosts = publicHost && !loopback.includes(publicHost) ? [publicHost] : [];
  // Native callers (the CLI's drop, the app's receipt) send no Origin, so they pass on the Host
  // check alone; a browser POST still needs a same-origin Origin.
  const guard = cfg.noTailscale
    ? requestGuard({ allowedHosts: [...loopback, ...extraHosts], machineClients: "host-only" })
    : tailnetRequestGuard([cfg.port, cfg.publicPort], { machineClients: "host-only", extraHosts }).guard;

  const health = healthHandler({
    checks: { db: () => void db.query("SELECT 1").get() },
    commit: releaseCommit(REPO_ROOT),
    extra: () => ({ publicUrl: cfg.publicUrl }),
  });

  // ------------------------------------------------------------------ views
  const view = async (b: BuildRow, installed: Map<string, string>) => {
    const inst = installed.get(b.bundle_id);
    const behind = !b.superseded && isBehind(inst, b);
    const push = outboxRow(db, b.id);
    return {
      id: b.id,
      bundle: b.bundle_id,
      build: b.build_number,
      version: b.version,
      name: b.name,
      sha256: b.sha256,
      size: b.size,
      repo: b.repo,
      branch: b.branch,
      commit: b.commit_sha,
      notes: b.notes,
      hasIcon: b.has_icon === 1,
      progress: b.progress,
      superseded: b.superseded === 1,
      current: b.superseded === 0,
      outcome: b.outcome,
      downloadedBytes: b.covered_bytes,
      createdAt: b.created_at,
      openedAt: b.opened_at,
      supersededAt: b.superseded_at,
      installed: inst ?? null,
      behind,
      behindMain: b.superseded ? null : await behindMain(b.repo, b.commit_sha),
      push: push?.state ?? null,
      // Why a push was skipped or died: "no keys" when the shelf has no push keys.
      pushReason: push?.last_error ?? null,
      urls: {
        page: `${cfg.publicUrl}/#${encodeURIComponent(b.bundle_id)}`,
        install: installUrl(b),
        manifest: `${buildUrl(b)}/manifest.plist`,
        ipa: `${buildUrl(b)}/app.ipa`,
        icon: `${buildUrl(b)}/icon.png`,
      },
    };
  };

  const cards = async (): Promise<Card[]> => {
    const installed = installedByBundle(db);
    const rows = allBuilds(db);
    const out: Card[] = [];
    for (const b of rows) {
      if (b.superseded) continue;
      const inst = installed.get(b.bundle_id);
      const behind = isBehind(inst, b);
      // A download with no bytes delivered for the stall window reads "stopped" (decided here,
      // on read: the row stays `downloading`, and the next byte served makes it "installing").
      const stalled = Date.now() - hub.lastActivity(b.id) > cfg.stallMs;
      const state: CardState =
        b.progress === "downloading"
          ? stalled
            ? "stopped"
            : "installing"
          : behind
            ? "behind"
            : b.progress === "opened"
              ? "opened"
              : b.progress === "downloaded"
                ? "installed"
                : "install";
      out.push({
        id: b.id,
        bundle: b.bundle_id,
        name: b.name,
        version: b.version,
        build: b.build_number,
        notes: b.notes,
        createdAt: b.created_at,
        branch: b.branch,
        commit: b.commit_sha,
        hasIcon: b.has_icon === 1,
        state,
        bytes: Math.min(b.size, Math.max(b.covered_bytes, hub.liveBytes(b.id))),
        size: b.size,
        older: rows.filter((r) => r.bundle_id === b.bundle_id && r.superseded).length,
        installed: behind ? (inst ?? null) : null,
        behindMain: await behindMain(b.repo, b.commit_sha),
        installUrl: installUrl(b),
      });
    }
    return out;
  };

  // ------------------------------------------------------------------ drop
  const field = (fd: Map<string, string>, name: string, max: number): string | null => {
    const v = fd.get(name);
    if (typeof v !== "string") return null;
    // Multipart sends line breaks as CRLF; store LF.
    const t = v.replace(/\r\n?/g, "\n").trim();
    return t === "" ? null : t.slice(0, max);
  };

  const tooLarge = () =>
    fail(413, `the IPA is larger than the shelf's limit of ${Math.round(cfg.maxIpaBytes / 1024 ** 2)} MB`);

  const drop = async (req: Request): Promise<Response> => {
    // Refuse an oversized upload before reading it. A body that omits or understates its
    // length is cut off by the streaming reader's own count (and Bun's maxRequestBodySize).
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > cfg.maxIpaBytes + FORM_OVERHEAD_BYTES) return tooLarge();
    let upload: Upload;
    try {
      upload = await receiveMultipart(req, {
        dir: incoming,
        fileField: "ipa",
        maxFileBytes: cfg.maxIpaBytes,
        maxFieldBytes: 64 * 1024,
        maxFields: 16,
      });
    } catch (err) {
      if (err instanceof MultipartError) return fail(err.status, err.message);
      throw err;
    }
    const fd = upload.fields;
    const file = upload.file;
    if (!file || file.size === 0) {
      if (file) rmSync(file.path, { force: true });
      return fail(400, "missing `ipa` file");
    }
    const tmp = file.path;
    const sha256 = file.sha256;
    const known = buildBySha(db, sha256);
    if (known) {
      rmSync(tmp, { force: true });
      return json({ created: false, build: await view(known, installedByBundle(db)) }, 200);
    }
    const dest = join(ipaDir, `${sha256}.ipa`);
    renameSync(tmp, dest);
    const icon = join(iconDir, `${sha256}.png`);
    let info: Awaited<ReturnType<typeof readIpa>>;
    try {
      info = await readIpa(dest, icon);
    } catch (err) {
      if (!buildBySha(db, sha256)) rmSync(dest, { force: true });
      return fail(400, err instanceof IpaError ? err.message : `could not read the IPA: ${String(err)}`);
    }
    const commit = field(fd, "commit", 64);
    const result = dropBuild(
      db,
      {
        bundleId: info.bundleId,
        build: info.build,
        version: info.version,
        name: info.name,
        sha256,
        size: file.size,
        repo: field(fd, "repo", 1024),
        branch: field(fd, "branch", 200),
        commit: commit && /^[0-9a-f]{7,64}$/i.test(commit) ? commit.toLowerCase() : null,
        notes: field(fd, "notes", 4000),
        hasIcon: info.hasIcon,
      },
      cfg.pushDelayMs,
    );
    if (result.kind === "refused") {
      if (!buildBySha(db, sha256)) {
        rmSync(dest, { force: true });
        rmSync(icon, { force: true });
      }
      return fail(result.status, result.error);
    }
    if (result.kind === "created") {
      outbox.kick();
      hub.change(result.build.id);
      if (result.supersededId !== null) hub.wake(result.supersededId);
    }
    return json(
      { created: result.kind === "created", build: await view(result.build, installedByBundle(db)) },
      result.kind === "created" ? 201 : 200,
    );
  };

  // ------------------------------------------------------------------ receipts
  const receipt = async (req: Request): Promise<Response> => {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      body = parsed as Record<string, unknown>;
    } catch {
      return fail(400, "expected a JSON object {bundle, build, version, device, deviceName}");
    }
    const str = (k: string, max: number, required: boolean): string | null | undefined => {
      const v = body[k];
      if (v === undefined || v === null || v === "") return required ? undefined : null;
      if (typeof v !== "string" && typeof v !== "number") return undefined;
      const s = String(v).trim();
      return s.length > 0 && s.length <= max ? s : required ? undefined : null;
    };
    const bundle = str("bundle", 255, true);
    const build = str("build", 64, true);
    const device = str("device", 128, true);
    if (!bundle || !build || !device) return fail(400, "bundle, build and device are required strings");
    const r = recordReceipt(db, {
      bundle,
      build,
      version: str("version", 64, false) ?? null,
      device,
      deviceName: str("deviceName", 128, false) ?? null,
    });
    if (!r.duplicate) hub.change(r.build?.id ?? null);
    return json({ ok: true, known: r.known, duplicate: r.duplicate }, r.known ? 200 : 202);
  };

  // ------------------------------------------------------------------ wait (R8)
  const wait = async (req: Request, id: number, url: URL): Promise<Response> => {
    if (url.searchParams.get("for") !== "opened") return fail(400, "only for=opened is supported");
    const raw = Number(url.searchParams.get("timeout") ?? "30");
    if (!Number.isFinite(raw) || raw < 0) return fail(400, "timeout must be a number of seconds");
    const deadline = Date.now() + Math.min(raw, MAX_WAIT_S) * 1000;
    const answer = (b: BuildRow | null) =>
      b?.outcome === "opened" ? "opened" : b?.outcome === "superseded" ? "superseded" : null;
    let b = buildById(db, id);
    if (!b) return fail(404, `no build ${id}`);
    while (answer(b) === null && Date.now() < deadline && !req.signal.aborted) {
      // Woken in-process, or after 500 ms to see a write from another shelf process.
      await hub.waitFor(id, Math.min(500, deadline - Date.now()));
      b = buildById(db, id);
    }
    // R8: the answer is read from the row at the moment it is given, timeout path included.
    b = buildById(db, id);
    return json({ result: answer(b) ?? "timeout", build: await view(b!, installedByBundle(db)) });
  };

  // ------------------------------------------------------------------ downloads (R9)
  const peerIsRemote = (req: Request): boolean => {
    const peer = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() ?? "";
    return peer !== "" && !cfg.selfIps.has(peer);
  };

  const serveIpa = (req: Request, b: BuildRow): Response => {
    const path = ipaPath(b);
    const file = Bun.file(path);
    const size = file.size;
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = req.headers.get("range");
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      const unsatisfiable = () =>
        new Response(null, { status: 416, headers: { ...NO_STORE, "content-range": `bytes */${size}` } });
      if (!m || (m[1] === "" && m[2] === "")) return unsatisfiable();
      if (m[1] === "") {
        start = Math.max(0, size - Number(m[2]));
      } else {
        start = Number(m[1]);
        if (m[2] !== "") end = Math.min(Number(m[2]), size - 1);
      }
      if (start > end || start >= size) return unsatisfiable();
      status = 206;
    }
    const headers: Record<string, string> = {
      ...NO_STORE,
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
      "content-length": String(end - start + 1),
    };
    if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${size}`;
    if (req.method === "HEAD") return new Response(null, { status, headers });

    const remote = peerIsRemote(req);
    const wasStopped = b.progress === "downloading" && Date.now() - hub.lastActivity(b.id) > cfg.stallMs;
    if (remote) hub.activity(b.id, cfg.stallMs);
    if (remote && (markDownloading(db, b.id) || wasStopped)) hub.change(b.id);
    const base = b.covered_bytes;
    const reader = file.slice(start, end + 1).stream().getReader();
    // airship#11: a chunk counts as sent only when the next pull arrives, which means the
    // writer took it (highWaterMark 0: nothing is queued ahead of the socket). A chunk still
    // queued at cancel is not counted.
    let sent = 0;
    let handed = 0;
    let recorded = false;
    let lastProgress = 0;
    const record = () => {
      if (recorded) return;
      recorded = true;
      if (!remote || sent === 0) return;
      const r = addDownloadSpan(db, b.id, start, start + sent);
      hub.progress(b.id, r.covered, r.size);
      if (r.downloaded) hub.change(b.id);
    };
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (handed > 0) {
            sent += handed;
            handed = 0;
            if (remote) {
              hub.activity(b.id, cfg.stallMs);
              if (sent - lastProgress >= 256 * 1024) {
                lastProgress = sent;
                hub.progress(b.id, Math.min(size, base + sent), size);
              }
            }
          }
          const { done, value } = await reader.read();
          if (done) {
            record();
            controller.close();
            return;
          }
          handed = value.byteLength;
          controller.enqueue(value);
        },
        cancel() {
          record();
          void reader.cancel();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status, headers });
  };

  const manifest = (b: BuildRow): Response => {
    const assets = [
      `<dict><key>kind</key><string>software-package</string><key>url</key><string>${xmlEsc(`${buildUrl(b)}/app.ipa`)}</string></dict>`,
    ];
    if (b.has_icon) {
      for (const kind of ["display-image", "full-size-image"]) {
        assets.push(
          `<dict><key>kind</key><string>${kind}</string><key>needs-shine</key><false/><key>url</key><string>${xmlEsc(`${buildUrl(b)}/icon.png`)}</string></dict>`,
        );
      }
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array>${assets.join("")}</array>
<key>metadata</key><dict><key>bundle-identifier</key><string>${xmlEsc(b.bundle_id)}</string><key>bundle-version</key><string>${xmlEsc(b.build_number)}</string><key>kind</key><string>software</string><key>title</key><string>${xmlEsc(b.name)}</string></dict>
</dict></array></dict></plist>
`;
    return new Response(xml, { headers: { ...NO_STORE, "content-type": "text/xml; charset=utf-8" } });
  };

  // ------------------------------------------------------------------ router
  const route = async (req: Request, server: Bun.Server<undefined>): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    const get = req.method === "GET" || req.method === "HEAD";

    if (path === "/healthz" && get) return health();
    if (path === "/" && get) {
      const list = await cards();
      if (url.searchParams.get("fragment") === "1") {
        return new Response(renderCards(list), { headers: { ...NO_STORE, "content-type": "text/html; charset=utf-8" } });
      }
      const html = renderPage(list, { safariHint: !isMobileSafari(req.headers.get("user-agent") ?? "") });
      return new Response(html, { headers: { ...NO_STORE, "content-type": "text/html; charset=utf-8" } });
    }
    if (path === "/apple-touch-icon.png" && get) {
      return new Response(webClipPng(), { headers: { "content-type": "image/png", "cache-control": "max-age=86400" } });
    }
    if (path === "/events" && get) {
      server.timeout(req, 0);
      return new Response(hub.stream(), {
        headers: { ...NO_STORE, "content-type": "text/event-stream", connection: "keep-alive" },
      });
    }

    const bm = /^\/b\/(\d+)\/(manifest\.plist|app\.ipa|icon\.png)$/.exec(path);
    if (bm && get) {
      const b = buildById(db, Number(bm[1]));
      if (!b) return fail(404, "no such build");
      if (bm[2] === "manifest.plist") return manifest(b);
      if (bm[2] === "app.ipa") {
        if (!existsSync(ipaPath(b))) return fail(410, "the IPA for this build is gone");
        server.timeout(req, 0);
        return serveIpa(req, b);
      }
      const icon = iconPath(b);
      if (b.has_icon && existsSync(icon)) {
        return new Response(Bun.file(icon), {
          headers: { "content-type": "image/png", "cache-control": "max-age=31536000, immutable" },
        });
      }
      return new Response(placeholderIconPng(), { headers: { "content-type": "image/png", "cache-control": "max-age=3600" } });
    }

    if (path === "/api/builds" && req.method === "POST") return drop(req);
    if (path === "/api/builds" && get) {
      const bundle = url.searchParams.get("bundle") ?? undefined;
      const installed = installedByBundle(db);
      const builds = await Promise.all(allBuilds(db, bundle).map((b) => view(b, installed)));
      return json({ builds });
    }
    const one = /^\/api\/builds\/(\d+)(\/wait)?$/.exec(path);
    if (one && get) {
      const id = Number(one[1]);
      if (one[2]) {
        server.timeout(req, 0);
        return wait(req, id, url);
      }
      const b = buildById(db, id);
      return b ? json({ build: await view(b, installedByBundle(db)) }) : fail(404, `no build ${id}`);
    }
    if (path === "/api/receipts" && req.method === "POST") return receipt(req);
    if (path === "/api/notes" && get) {
      const bundle = url.searchParams.get("bundle");
      const build = url.searchParams.get("build");
      if (!bundle || !build) return fail(400, "bundle and build are required");
      const b = buildByNumber(db, bundle, build);
      if (!b || !b.notes?.trim()) return fail(404, "no notes for this build");
      return json({ bundle: b.bundle_id, build: b.build_number, version: b.version, name: b.name, notes: b.notes });
    }
    return fail(404, "not found");
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.port,
    maxRequestBodySize: cfg.maxIpaBytes + FORM_OVERHEAD_BYTES,
    idleTimeout: 60,
    async fetch(req, srv) {
      const refused = guard(req);
      if (refused) return refused;
      try {
        return await route(req, srv);
      } catch (err) {
        console.error("shelf: request failed", req.method, new URL(req.url).pathname, err);
        return fail(500, "internal error");
      }
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port ?? cfg.port,
    db,
    hub,
    outbox,
    stop: async () => {
      outbox.stop();
      hub.close();
      await server.stop(true);
      await outbox.idle();
      db.close();
    },
  };
};
