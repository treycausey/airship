// Server-sent events for the page (live state without pull-to-refresh) and in-process wake-ups
// for `wait` requests. Waiters also re-read the database on a short interval, so a write made
// by another shelf process on the same file still ends them.

type Client = ReadableStreamDefaultController<Uint8Array>;

const encoder = new TextEncoder();

export class Hub {
  private clients = new Set<Client>();
  private waiters = new Map<number, Set<() => void>>();
  private heartbeat: ReturnType<typeof setInterval>;

  constructor() {
    this.heartbeat = setInterval(() => this.write(": ping\n\n"), 25_000);
  }

  stream(): ReadableStream<Uint8Array> {
    let me: Client | null = null;
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        me = controller;
        this.clients.add(controller);
        controller.enqueue(encoder.encode("retry: 3000\n\n"));
      },
      cancel: () => {
        if (me) this.clients.delete(me);
      },
    });
  }

  private write(text: string): void {
    const bytes = encoder.encode(text);
    for (const c of this.clients) {
      try {
        c.enqueue(bytes);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  /** Something on the page changed: clients re-fetch the cards. */
  change(buildId?: number | null): void {
    this.write(`event: change\ndata: ${JSON.stringify({ id: buildId ?? null })}\n\n`);
    if (buildId != null) this.wake(buildId);
  }

  progress(id: number, bytes: number, size: number): void {
    this.write(`event: progress\ndata: ${JSON.stringify({ id, bytes, size })}\n\n`);
  }

  /** Resolves when `wake(id)` is called or `ms` passes. */
  waitFor(id: number, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (set.size === 0) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      set.add(done);
    });
  }

  wake(id: number): void {
    for (const done of [...(this.waiters.get(id) ?? [])]) done();
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const c of this.clients) {
      try {
        c.close();
      } catch {}
    }
    this.clients.clear();
  }
}
