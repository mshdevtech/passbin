// HTTP API of the cloud buffer. Runs unchanged in the production Worker (apps/worker) and
// in the local Node server (temp-dir storage): only the Backend differs.
//
// Every request carries the room id in the X-Room-Id header. The room id is the room's
// 128-bit capability (Remove / Disconnect all rotate it), so it never appears in URLs or
// logs; storage is addressed by a SHA-256 of it.
//
//   GET    /api/health
//   GET    /api/room            -> CloudRoom (items, tombstones)
//   POST   /api/room            CloudPush -> CloudRoom
//   PUT    /api/files/:id       raw bytes (item must be pushed first, <= 50 MB) -> { cloudUntil }
//   GET    /api/files/:id       raw bytes
//   DELETE /api/files/:id       deletes the item room-wide
//   POST   /api/move            { to: newRoomId }: hand the room's copy to its rotated id
import { CLOUD_MAX_FILE, ENC_OVERHEAD, ROOM_HEADER, ROOM_ID_RE, type CloudPush } from "@passbin/protocol";
import {
  applyDeletes, applyItems, checkUpload, commitUpload, prune, setDestruct, unreferenced, view,
  type RoomState, type UploadCheck,
} from "./state";

export interface Backend {
  /** Read-modify-write one room's state atomically. `fn` must be synchronous. */
  mutate<T>(roomKey: string, fn: (s: RoomState) => T): Promise<T>;
  /** Store exactly `size` bytes; throw if the stream is shorter or longer. */
  putBlob(storageKey: string, body: ReadableStream<Uint8Array>, size: number, mime: string): Promise<void>;
  getBlob(storageKey: string): Promise<ReadableStream<Uint8Array> | null>;
  deleteBlobs(storageKeys: string[]): Promise<void>;
  /** Merge a rotated room's state into the room `roomKey`. */
  adopt(roomKey: string, state: RoomState): Promise<void>;
}

export type CloudOptions = {
  /** Value of Access-Control-Allow-Origin. Default "*": no cookies are used, the room id is the credential. */
  allowOrigin?: string;
};

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_JSON = 1024 * 1024;

/** Storage address of a room: base64url(SHA-256(room id)). */
export async function roomKey(roomId: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`passbin-room:${roomId}`));
  return b64url(new Uint8Array(hash));
}

function b64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: object = {}) {
    super(message);
  }
}

export async function handleCloud(req: Request, backend: Backend, opts: CloudOptions = {}): Promise<Response> {
  const cors = {
    "Access-Control-Allow-Origin": opts.allowOrigin ?? "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": `${ROOM_HEADER}, Content-Type`,
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  if (path === "/api/health") return json({ ok: true });

  try {
    const roomId = req.headers.get(ROOM_HEADER) ?? "";
    if (!ROOM_ID_RE.test(roomId)) throw new HttpError(401, `missing or malformed ${ROOM_HEADER}`);
    const key = await roomKey(roomId);
    const now = Date.now();

    /** Atomic change; expired entries are swept first and their bytes deleted afterwards. */
    const change = async <T>(fn: (s: RoomState) => { result: T; drop?: string[] }) => {
      const out = await backend.mutate(key, (s) => {
        if (s.movedTo) return { gone: true as const };
        const swept = prune(s, now);
        const r = fn(s);
        // Identical files share one stored object: only delete bytes nothing points to any more.
        return { gone: false as const, result: r.result, drop: unreferenced(s, [...swept, ...(r.drop ?? [])]) };
      });
      if (out.gone) throw new HttpError(410, "this room id was rotated");
      if (out.drop.length) await backend.deleteBlobs(out.drop);
      return out.result;
    };

    if (path === "/api/room") {
      if (req.method === "GET") return json(await change((s) => ({ result: view(s, now) })));
      if (req.method === "POST") {
        const body = (await readJson(req)) as CloudPush;
        const items = Array.isArray(body.items) ? body.items : [];
        const deleted = Array.isArray(body.deleted) ? body.deleted : [];
        return json(
          await change((s) => {
            const drop = applyDeletes(s, deleted, now);
            applyItems(s, items, now);
            if (body.destructAt !== undefined) setDestruct(s, body.destructAt, now);
            return { result: view(s, now), drop };
          }),
        );
      }
    }

    if (path === "/api/move" && req.method === "POST") {
      const { to } = (await readJson(req)) as { to?: unknown };
      if (typeof to !== "string" || !ROOM_ID_RE.test(to) || to === roomId) throw new HttpError(400, "bad target room");
      const toKey = await roomKey(to);
      const handed = await backend.mutate(key, (s) => {
        if (s.movedTo) return { ok: s.movedTo === toKey, state: null }; // repeated by another kept device
        const state: RoomState = { entries: s.entries, deleted: s.deleted, ...(s.destructAt ? { destructAt: s.destructAt } : {}) };
        s.entries = {};
        s.deleted = {};
        delete s.destructAt;
        s.movedTo = toKey;
        return { ok: true, state };
      });
      if (!handed.ok) throw new HttpError(410, "this room id was rotated");
      if (handed.state) await backend.adopt(toKey, handed.state);
      return json({ ok: true });
    }

    const m = path.match(/^\/api\/files\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      if (!ID_RE.test(id)) throw new HttpError(400, "bad item id");

      if (req.method === "PUT") {
        const size = Number(req.headers.get("content-length"));
        if (!req.headers.has("content-length") || !Number.isSafeInteger(size)) throw new HttpError(411, "Content-Length is required");
        if (size > CLOUD_MAX_FILE + ENC_OVERHEAD) throw new HttpError(413, "file is larger than the cloud limit");
        // The same bytes are already stored for this room (another item with the same SHA-256):
        // point this item at them. Nothing is stored and the quota isn't charged again.
        const linked = await change((s): { result: { check: UploadCheck; until: number | null }; drop?: string[] } => {
          const c = checkUpload(s, id, size);
          if (c.ok !== "link") return { result: { check: c, until: null } };
          const r = commitUpload(s, id, c.file);
          return { result: { check: c, until: r.until }, drop: r.drop };
        });
        if (linked.check.ok === "link") {
          if (linked.until === null) throw new HttpError(410, "the item was deleted during the upload");
          return json({ cloudUntil: linked.until, deduplicated: true });
        }
        const check = linked.check;
        if (!check.ok) {
          if (check.status === 409) return json({ cloudUntil: check.cloudUntil }); // a sibling tab got there first
          throw new HttpError(check.status, check.error);
        }
        const storageKey = `${key}/${id}/${randomId()}`;
        const mime = req.headers.get("content-type") || "application/octet-stream";
        try {
          await backend.putBlob(storageKey, req.body ?? new Blob([]).stream(), size, mime);
        } catch (e) {
          await backend.deleteBlobs([storageKey]).catch(() => {});
          throw new HttpError(400, `upload failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        const until = await change((s) => {
          const r = commitUpload(s, id, { key: storageKey, size, uploadedAt: Date.now() });
          return { result: r.until, drop: r.drop };
        });
        if (until === null) throw new HttpError(410, "the item was deleted during the upload");
        return json({ cloudUntil: until });
      }

      if (req.method === "GET") {
        const file = await change((s) => {
          const e = s.entries[id];
          return { result: e?.file ? { key: e.file.key, size: e.file.size, mime: e.item.mime } : null };
        });
        const body = file && (await backend.getBlob(file.key));
        if (!file || !body) throw new HttpError(404, "not in the cloud");
        return new Response(body, {
          headers: {
            ...cors,
            "Content-Type": file.mime || "application/octet-stream",
            "Content-Length": String(file.size),
            "Cache-Control": "private, no-store",
          },
        });
      }

      if (req.method === "DELETE") {
        await change((s) => ({ result: null, drop: applyDeletes(s, [id], now) }));
        return json({ ok: true });
      }
    }

    throw new HttpError(404, "not found");
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
    console.error("cloud error", e);
    return json({ error: "internal error" }, 500);
  }
}

async function readJson(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_JSON) throw new HttpError(413, "request too large");
  const text = await req.text();
  if (text.length > MAX_JSON) throw new HttpError(413, "request too large");
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object") return v;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, "invalid JSON");
}

function randomId() {
  return b64url(crypto.getRandomValues(new Uint8Array(12)));
}
