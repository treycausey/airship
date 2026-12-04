// A streaming multipart/form-data reader for POST /api/builds. Bun's req.formData() holds the
// whole body in memory; this writes the file part straight to disk, hashing it as it goes, and
// keeps only the small text fields. One file part (`fileField`) is kept; other files are drained.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export class MultipartError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Upload = {
  fields: Map<string, string>;
  /** The file part, written to `path` under `dir`; the caller renames or removes it. */
  file: { path: string; size: number; sha256: string } | null;
};

export type MultipartOptions = {
  dir: string;
  fileField: string;
  maxFileBytes: number;
  maxFieldBytes: number;
  maxFields: number;
};

const CRLF = Buffer.from("\r\n");
const HEADER_END = Buffer.from("\r\n\r\n");

const boundaryOf = (contentType: string | null): string | null => {
  const m = /^multipart\/form-data\s*;.*?\bboundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(contentType ?? "");
  return m ? (m[1] ?? m[2])! : null;
};

const dispositionParam = (headers: string, name: string): string | null => {
  const line = headers.split("\r\n").find((l) => /^content-disposition\s*:/i.test(l));
  if (!line) return null;
  const m = new RegExp(`;\\s*${name}="((?:[^"\\\\]|\\\\.)*)"`, "i").exec(line);
  return m ? m[1]!.replace(/\\(.)/g, "$1") : null;
};

type Part =
  | { kind: "file"; sink: ReturnType<ReturnType<typeof Bun.file>["writer"]>; hasher: Bun.CryptoHasher; size: number }
  | { kind: "field"; name: string; chunks: Buffer[]; size: number }
  | { kind: "skip" };

export const receiveMultipart = async (req: Request, o: MultipartOptions): Promise<Upload> => {
  const boundary = boundaryOf(req.headers.get("content-type"));
  if (!boundary || !req.body) throw new MultipartError(400, "expected multipart/form-data with an `ipa` file");
  // The body starts with "--boundary"; prefixing CRLF lets one delimiter match every boundary.
  const delim = Buffer.from(`\r\n--${boundary}`);
  const fields = new Map<string, string>();
  let file: Upload["file"] = null;
  let filePath: string | null = null;
  let part: Part | null = null;
  // `as` keeps TS from narrowing to "preamble": the closures below change it.
  let state = "preamble" as "preamble" | "after" | "headers" | "body" | "done";
  let buf: Buffer = Buffer.from(CRLF);
  const reader = req.body.getReader();

  const feed = (bytes: Buffer): void => {
    if (!part || bytes.length === 0) return;
    if (part.kind === "file") {
      part.size += bytes.length;
      if (part.size > o.maxFileBytes) {
        throw new MultipartError(413, `the IPA is larger than the shelf's limit of ${Math.round(o.maxFileBytes / 1024 ** 2)} MB`);
      }
      part.hasher.update(bytes);
      part.sink.write(bytes);
    } else if (part.kind === "field") {
      part.size += bytes.length;
      if (part.size > o.maxFieldBytes) throw new MultipartError(413, `form field ${part.name} is too large`);
      part.chunks.push(bytes);
    }
  };

  const finish = async (): Promise<void> => {
    if (!part) return;
    if (part.kind === "file") {
      await part.sink.end();
      file = { path: filePath!, size: part.size, sha256: part.hasher.digest("hex") };
    } else if (part.kind === "field") {
      fields.set(part.name, Buffer.concat(part.chunks).toString("utf8"));
    }
    part = null;
  };

  const begin = (headers: string): void => {
    const name = dispositionParam(headers, "name");
    const filename = dispositionParam(headers, "filename");
    if (name === o.fileField && filename !== null && filePath === null) {
      filePath = join(o.dir, `${randomUUID()}.ipa`);
      part = { kind: "file", sink: Bun.file(filePath).writer(), hasher: new Bun.CryptoHasher("sha256"), size: 0 };
    } else if (name !== null && filename === null && !fields.has(name) && fields.size < o.maxFields) {
      part = { kind: "field", name, chunks: [], size: 0 };
    } else {
      part = { kind: "skip" };
    }
  };

  /** Consumes as much of `buf` as the state machine can; false when it needs more bytes. */
  const step = async (): Promise<boolean> => {
    switch (state) {
      case "preamble":
      case "body": {
        const at = buf.indexOf(delim);
        if (at < 0) {
          // Keep a tail that could be the start of a delimiter split across chunks.
          const safe = buf.length - (delim.length - 1);
          if (safe > 0) {
            if (state === "body") feed(buf.subarray(0, safe));
            buf = buf.subarray(safe);
          }
          return false;
        }
        if (state === "body") {
          feed(buf.subarray(0, at));
          await finish();
        }
        buf = buf.subarray(at + delim.length);
        state = "after";
        return true;
      }
      case "after": {
        if (buf.length < 2) return false;
        if (buf[0] === 0x2d && buf[1] === 0x2d) {
          state = "done";
          return false;
        }
        const eol = buf.indexOf(CRLF);
        if (eol < 0) {
          if (buf.length > 256) throw new MultipartError(400, "malformed multipart boundary line");
          return false;
        }
        buf = buf.subarray(eol + 2); // transport padding, then CRLF
        state = "headers";
        return true;
      }
      case "headers": {
        const end = buf.indexOf(HEADER_END);
        if (end < 0) {
          if (buf.length > 16 * 1024) throw new MultipartError(400, "multipart part headers are too large");
          return false;
        }
        begin(buf.subarray(0, end).toString("utf8"));
        buf = buf.subarray(end + HEADER_END.length);
        state = "body";
        return true;
      }
      case "done":
        return false;
    }
  };

  try {
    for (;;) {
      while (await step()) {}
      if (state === "done") break;
      const { done, value } = await reader.read();
      if (done) break;
      buf = buf.length === 0 ? Buffer.from(value) : Buffer.concat([buf, value]);
    }
    if (state !== "done") throw new MultipartError(400, "the multipart body ended early");
    return { fields, file };
  } catch (err) {
    const p = part as Part | null;
    if (p?.kind === "file") await Promise.resolve(p.sink.end()).catch(() => {});
    if (filePath) rmSync(filePath, { force: true });
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock?.();
  }
};
