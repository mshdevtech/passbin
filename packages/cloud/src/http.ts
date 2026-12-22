// HTTP API of the cloud buffer. Runs unchanged in the production Worker (apps/worker) and
// in the local Node server (temp-dir storage): only the Backend differs.
//
// Every request carries the room id in the X-Room-Id header. The room id is the room's
// 128-bit capability (Remove / Disconnect all rotate it), so it never appears in URLs or
// logs; storage is addressed by a SHA-256 of it.
//
//   GET    /api/health
//   GET    /api/room            -> CloudRoom (items, tombstones)
//   POST   /api/room            CloudPush -> CloudRoom (destructAt: host only)
//   PUT    /api/files/:id       raw bytes (item must be pushed first, <= 50 MB) -> { cloudUntil }
//   GET    /api/files/:id       raw bytes
//   DELETE /api/files/:id       deletes the item room-wide
//   POST   /api/move            { to: newRoomId }: hand the room's copy to its rotated id
import { CLOUD_MAX_FILE, ENC_OVERHEAD, ROOM_HEADER, ROOM_ID_RE, type CloudPush, type DeviceProof } from "@passbin/protocol";
import {
  applyDeletes, applyItems, checkUpload, commitUpload, endMove, endUpload, isId, isMime, setDestruct, startMove, startUpload, sweepRoom, toTrash, trashed, view,
  merge, type RoomState, type UploadCheck,
} from "./state";

export interface Backend {
  /** Read-modify-write one room's state atomically. `fn` must be synchronous. */
  mutate<T>(roomKey: string, fn: (s: RoomState) => T): Promise<T>;
  /** Store exactly `size` bytes; throw if the stream is shorter or longer. */
  putBlob(storageKey: string, body: ReadableStream<Uint8Array>, size: number, mime: string): Promise<void>;
  getBlob(storageKey: string): Promise<ReadableStream<Uint8Array> | null>;
  deleteBlobs(storageKeys: string[]): Promise<void>;
  /** Merge a rotated room's state into the room `roomKey` (see adoptRoom). May be repeated with the same state. */
  adopt(roomKey: string, state: RoomState): Promise<void>;
  /** Signaling's word on who is the host: is `by` the host of this room, with the right secret? */
  isHost(roomId: string, by: DeviceProof): Promise<boolean>;
  /** Did signaling move the room `from` to `to`? */
  movedRoom(from: string, to: string): Promise<boolean>;
}

export type CloudOptions = {
  /** Value of Access-Control-Allow-Origin. Default "*": no cookies are used, the room id is the credential. */
  allowOrigin?: string;
};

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

type Store = Pick<Backend, "mutate" | "deleteBlobs">;

/** Delete the bytes a room no longer needs. A key is forgotten only once storage confirmed it, so none is left behind. */
export async function emptyTrash(backend: Store, key: string) {
  const keys = await backend.mutate(key, (s) => Object.keys(s.trash ?? {}));
  if (!keys.length) return;
  let ok = true;
  try {
    await backend.deleteBlobs(keys);
  } catch (e) {
    ok = false;
    console.error("deleting stored files failed, will retry", e);
  }
  await backend.mutate(key, (s) => trashed(s, keys, ok, Date.now()));
}

/** Merge a rotated room's state into its successor `key`. */
export async function adoptRoom(backend: Store, key: string, from: RoomState) {
  if (await backend.mutate(key, (s) => toTrash(s, merge(s, from), Date.now()))) await emptyTrash(backend, key);
}

/** Bring a rotated room's entries to its new id. They stay here until that worked. */
async function handOver(backend: Pick<Backend, "mutate" | "adopt">, key: string) {
  const job = await backend.mutate(key, (s) =>
    s.movedTo && s.handover
      ? { to: s.movedTo, state: structuredClone({ entries: s.entries, deleted: s.deleted, ...(s.destructAt ? { destructAt: s.destructAt } : {}) }) as RoomState }
      : null,
  );
  if (!job) return;
  try {
    await backend.adopt(job.to, job.state);
  } catch (e) {
    await backend.mutate(key, (s) => endMove(s, false, Date.now()));
    throw e;
  }
  await backend.mutate(key, (s) => endMove(s, true, Date.now()));
}

/** Do what is due in a room (called on a timer): expiry, auto-destruct, and whatever failed before. */
export async function maintainRoom(backend: Pick<Backend, "mutate" | "deleteBlobs" | "adopt">, key: string) {
  await backend.mutate(key, (s) => sweepRoom(s, Date.now()));
  await emptyTrash(backend, key);
  await handOver(backend, key).catch((e) => console.error("handing a room over failed, will retry", e));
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
    new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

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
        const swept = sweepRoom(s, now);
        const r = fn(s);
        // Identical files share one stored object: toTrash only takes bytes nothing points to any more.
        const dropped = toTrash(s, r.drop ?? [], now);
        return { gone: false as const, result: r.result, trash: swept || dropped };
      });
      if (out.gone) throw new HttpError(410, "this room id was rotated");
      if (out.trash) await emptyTrash(backend, key);
      return out.result;
    };

    if (path === "/api/room") {
      if (req.method === "GET") return json(await change((s) => ({ result: view(s, now) })));
      if (req.method === "POST") {
        const body = (await readJson(req)) as CloudPush;
        const items = Array.isArray(body.items) ? body.items : [];
        const deleted = Array.isArray(body.deleted) ? body.deleted : [];
        if (body.destructAt !== undefined) {
          const { deviceId, secret } = body.by ?? {};
          if (typeof deviceId !== "string" || typeof secret !== "string" || !(await backend.isHost(roomId, { deviceId, secret }))) {
            throw new HttpError(403, "only the host can set the auto-destruct timer");
          }
        }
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
      // Only along a move signaling made: anyone in a room could otherwise empty its copy, or fold another room into it.
      if (!(await backend.movedRoom(roomId, to))) throw new HttpError(403, "the room was not moved there");
      const toKey = await roomKey(to);
      // Every kept device asks for the same move: the first one does it, the others find it done.
      if (!(await backend.mutate(key, (s) => startMove(s, toKey, now)))) throw new HttpError(410, "this room id was rotated");
      await handOver(backend, key);
      return json({ ok: true });
    }

    const m = path.match(/^\/api\/files\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      if (!isId(id)) throw new HttpError(400, "bad item id");

      if (req.method === "PUT") {
        const size = Number(req.headers.get("content-length"));
        if (!req.headers.has("content-length") || !Number.isSafeInteger(size)) throw new HttpError(411, "Content-Length is required");
        if (size > CLOUD_MAX_FILE + ENC_OVERHEAD) throw new HttpError(413, "file is larger than the cloud limit");
        // The same bytes are already stored for this room (another item with the same SHA-256):
        // point this item at them. Nothing is stored and the quota isn't charged again.
        const storageKey = `${key}/${id}/${randomId()}`;
        const linked = await change((s): { result: { check: UploadCheck; until: number | null }; drop?: string[] } => {
          const c = checkUpload(s, id, size);
          if (c.ok === true) startUpload(s, id, storageKey, size, now);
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
        const type = req.headers.get("content-type");
        const mime = isMime(type) ? type : "application/octet-stream";
        try {
          await backend.putBlob(storageKey, req.body ?? new Blob([]).stream(), size, mime);
        } catch (e) {
          await backend.mutate(key, (s) => endUpload(s, storageKey) && toTrash(s, [storageKey], Date.now()));
          await emptyTrash(backend, key);
          throw new HttpError(400, `upload failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        const { until, trash } = await backend.mutate(key, (s) => {
          const at = Date.now();
          const swept = sweepRoom(s, at);
          // The room moved or the upload took too long: these bytes belong to nothing.
          if (!endUpload(s, storageKey) || s.movedTo) return { until: null, trash: toTrash(s, [storageKey], at) || swept };
          const r = commitUpload(s, id, { key: storageKey, size, uploadedAt: at });
          return { until: r.until, trash: toTrash(s, r.drop, at) || swept };
        });
        if (trash) await emptyTrash(backend, key);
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
            // Never shown as a page, whatever type the sender gave it.
            "Content-Type": isMime(file.mime) ? file.mime : "application/octet-stream",
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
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
