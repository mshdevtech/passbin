// Local stand-in for the production cloud buffer: the same cloud-buffer API, with room state
// as JSON files and file bytes in a temp dir. Used by `npm run dev:server`, so local dev
// needs no cloud account and works offline.
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { emptyState, handleCloud, handleReport, type ReportStore, merge, prune, unreferenced, type Backend, type RoomState } from "@passbin/cloud";

const SWEEP_MS = 10 * 60_000;

export function createFsBackend(dir: string): Backend & { sweep(): Promise<void> } {
  const roomsDir = join(dir, "rooms");
  const blobsDir = join(dir, "blobs");
  const ready = Promise.all([mkdir(roomsDir, { recursive: true }), mkdir(blobsDir, { recursive: true })]);
  const locks = new Map<string, Promise<unknown>>();
  const roomFile = (key: string) => join(roomsDir, `${key}.json`);
  const blobFile = (storageKey: string) => join(blobsDir, storageKey.replace(/\//g, "_"));

  /** One read-modify-write at a time per room. */
  function locked<T>(key: string, job: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(job, job);
    const tail = next.catch(() => {});
    locks.set(key, tail);
    void tail.then(() => locks.get(key) === tail && locks.delete(key));
    return next;
  }

  async function load(key: string): Promise<RoomState> {
    try {
      return JSON.parse(await readFile(roomFile(key), "utf8")) as RoomState;
    } catch {
      return emptyState();
    }
  }

  async function save(key: string, s: RoomState) {
    if (!s.movedTo && !s.destructAt && !Object.keys(s.entries).length && !Object.keys(s.deleted).length) {
      return rm(roomFile(key), { force: true });
    }
    const tmp = `${roomFile(key)}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(s));
    await rename(tmp, roomFile(key)); // atomic replace
  }

  const backend = {
    async mutate<T>(key: string, fn: (s: RoomState) => T): Promise<T> {
      await ready;
      return locked(key, async () => {
        const s = await load(key);
        const out = fn(s);
        await save(key, s);
        return out;
      });
    },

    async putBlob(storageKey: string, body: ReadableStream<Uint8Array>, size: number) {
      await ready;
      let seen = 0;
      const count = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          seen += chunk.length;
          cb(seen > size ? new Error("body is longer than Content-Length") : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(body as import("node:stream/web").ReadableStream), count, createWriteStream(blobFile(storageKey)));
      if (seen !== size) throw new Error("body is shorter than Content-Length");
    },

    async getBlob(storageKey: string) {
      const stream = createReadStream(blobFile(storageKey));
      try {
        await new Promise<void>((res, rej) => stream.once("open", () => res()).once("error", rej));
      } catch {
        return null;
      }
      return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
    },

    async deleteBlobs(keys: string[]) {
      await Promise.all(keys.map((k) => rm(blobFile(k), { force: true })));
    },

    async adopt(key: string, state: RoomState) {
      const drop = await backend.mutate(key, (s) => merge(s, state));
      await backend.deleteBlobs(drop);
    },

    /** Delete expired files and items in every room. */
    async sweep() {
      await ready;
      for (const f of await readdir(roomsDir)) {
        if (!f.endsWith(".json")) continue;
        const drop = await backend.mutate(f.slice(0, -5), (s) => (s.movedTo ? [] : unreferenced(s, prune(s, Date.now()))));
        await backend.deleteBlobs(drop);
      }
    },
  };
  return backend;
}

const dir = process.env.CLOUD_DIR ?? join(tmpdir(), "passbin-cloud");
const backend = createFsBackend(dir);
setInterval(() => void backend.sweep().catch((e) => console.error("cloud sweep failed", e)), SWEEP_MS).unref();
export const cloudDir = dir;

/** Serve /api/* (the cloud buffer) from Node's http server. */
export async function serveCloud(req: IncomingMessage, res: ServerResponse) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
    else if (Array.isArray(v)) headers.set(k, v.join(", "));
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
  const request = new Request(`http://local${req.url}`, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>) : undefined,
    // @ts-expect-error Node's fetch needs this for streamed request bodies
    duplex: "half",
  });
  const response = await handleCloud(request, backend, { allowOrigin: process.env.CLOUD_ALLOW_ORIGIN });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return void res.end();
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res).catch(() => res.destroy());
}

/** Local "Report a problem": reports are appended to reports.jsonl in the cloud dir, counters kept in memory. */
const counters = new Map<string, { value: string; until: number }>();
const reportStore: ReportStore = {
  get: async (k) => {
    const e = counters.get(k);
    return e && e.until > Date.now() ? e.value : null;
  },
  put: async (k, v, ttl) => {
    if (k.startsWith("report:")) {
      await mkdir(cloudDir, { recursive: true });
      await appendFile(join(cloudDir, "reports.jsonl"), `${v}\n`);
      console.info(`report saved to ${join(cloudDir, "reports.jsonl")}`);
    } else counters.set(k, { value: v, until: Date.now() + ttl * 1000 });
  },
};

export async function serveReport(req: IncomingMessage, res: ServerResponse, ip: string) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 16 * 1024) break; // handleReport rejects it as too large
    chunks.push(c as Buffer);
  }
  const hasBody = req.method === "POST";
  const request = new Request(`http://local${req.url}`, {
    method: req.method,
    headers: { "content-type": String(req.headers["content-type"] ?? ""), "content-length": String(size) },
    body: hasBody ? Buffer.concat(chunks) : undefined,
  });
  const response = await handleReport(request, reportStore, ip, { allowOrigin: process.env.CLOUD_ALLOW_ORIGIN });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
}
