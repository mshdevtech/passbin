// The cloud copy of one room: inbox metadata, tombstones and which files have bytes in storage.
// Pure functions, shared by the production backend and the local Node backend.
import {
  CLOUD_MAX_FILE, CLOUD_MAX_FILES, CLOUD_MAX_TEXT, CLOUD_ROOM_QUOTA, CLOUD_TTL_MS, DESTRUCT_MS, ENC_OVERHEAD,
  type CloudRoom, type InboxItem,
} from "@passbin/protocol";

export const MAX_ITEMS = 500;
export const ROOM_QUOTA = CLOUD_ROOM_QUOTA; // file bytes stored per room at any time
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_TOMBSTONES = 5000;
const CLOCK_SKEW_MS = 5 * 60_000;
/** An upload that hasn't finished after this long is given up: its slot is freed and its bytes deleted. */
export const UPLOAD_MAX_MS = 60 * 60_000;
/** Same item uploaded by several tabs at once. */
const MAX_UPLOADS_PER_ITEM = 2;
/** First retry of a storage delete, or of handing a rotated room over, that didn't go through; then every 10 min. */
const RETRY_FIRST_MS = 60_000;
const RETRY_MS = 10 * 60_000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** type/subtype, with optional parameters: anything else can't go into a Content-Type header. */
const MIME_RE = /^[\w.+-]+\/[\w.+-]+(; ?[\w.+-]+=[\w.+-]+)*$/;

/** A well-formed item or device id. Names every object has ("__proto__", "constructor") are not ids: they would break lookups. */
export const isId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v) && !(v in {});
export const isMime = (v: unknown): v is string => typeof v === "string" && v.length <= 256 && MIME_RE.test(v);

export type StoredFile = { key: string; size: number; uploadedAt: number };
export type Entry = { item: InboxItem; expiresAt: number; file?: StoredFile };
export type RoomState = {
  entries: Record<string, Entry>;
  deleted: Record<string, number>; // item id -> deleted at
  /** Set when "Remove" / "Disconnect all" rotated the room id: this copy is closed. */
  movedTo?: string;
  /** Room auto-destruct: at this time every entry and its bytes are deleted. */
  destructAt?: number;
  /** Uploads in progress, by storage key. They hold their file slot and bytes until they are done. */
  uploads?: Record<string, { id: string; size: number; at: number }>;
  /** Storage keys to delete -> when to try again. A key stays here until storage confirmed the delete. */
  trash?: Record<string, number>;
  /** With movedTo: the entries here are not in the new room yet; try (again) at this time. */
  handover?: number;
};

export const emptyState = (): RoomState => ({ entries: {}, deleted: {} });

/** Nothing worth storing. */
export const isEmpty = (s: RoomState) =>
  !s.movedTo && !s.destructAt && ![s.entries, s.deleted, s.uploads ?? {}, s.trash ?? {}].some((o) => Object.keys(o).length);

const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** Accept only well-formed items, with the server's own idea of transport and expiry. */
export function cleanItem(v: unknown, now: number): InboxItem | null {
  const it = v as Partial<InboxItem> | null;
  if (!it || typeof it !== "object") return null;
  if (!isId(it.id)) return null;
  if (it.kind !== "file" && it.kind !== "text") return null;
  if (!isId(it.origin) || !str(it.from, 64)) return null;
  if (typeof it.at !== "number" || !Number.isFinite(it.at)) return null;
  if (it.at < now - CLOUD_TTL_MS || it.at > now + CLOCK_SKEW_MS) return null; // older than the TTL: P2P only
  if (typeof it.size !== "number" || it.size < 0 || !Number.isFinite(it.size)) return null;
  const enc = str(it.enc, CLOUD_MAX_TEXT * 3 + 4096) && /^[A-Za-z0-9_-]+$/.test(it.enc) ? it.enc : undefined;
  if (it.kind === "text") {
    if (!str(it.text, CLOUD_MAX_TEXT) || !str(it.name, CLOUD_MAX_TEXT)) return null;
  } else if (!str(it.name, 1024) || (it.mime !== undefined && !str(it.mime, 256))) {
    return null;
  }
  const out: InboxItem = {
    id: it.id, kind: it.kind, name: it.name!, size: it.size, origin: it.origin, from: it.from, at: it.at, transport: "p2p",
  };
  if (it.kind === "text") out.text = it.text;
  if (isMime(it.mime)) out.mime = it.mime;
  if (it.format === "code") out.format = "code";
  if (it.keepCloud === true) out.keepCloud = true;
  if (enc) out.enc = enc;
  if (it.kind === "file" && str(it.fp, 1300) && /^(sha256|meta|keyed):/.test(it.fp)) out.fp = it.fp;
  if (Array.isArray(it.deliveredTo)) {
    const ids = it.deliveredTo.filter((d): d is string => isId(d)).slice(0, 64);
    if (ids.length) out.deliveredTo = [...new Set(ids)];
  }
  return out;
}

/** Drop expired entries and old tombstones. Returns storage keys whose bytes must be deleted. */
export function prune(s: RoomState, now: number): string[] {
  const dropped: string[] = [];
  if (s.destructAt && s.destructAt <= now) {
    // Auto-destruct: everything goes, room-wide. Tombstones make every device delete its copy.
    dropped.push(...applyDeletes(s, Object.keys(s.entries), now));
    delete s.destructAt;
  }
  for (const [id, e] of Object.entries(s.entries)) {
    if (e.expiresAt <= now) {
      if (e.file) dropped.push(e.file.key);
      delete s.entries[id];
    }
  }
  const tomb = Object.entries(s.deleted).filter(([, at]) => at > now - TOMBSTONE_TTL_MS).sort((a, b) => b[1] - a[1]);
  s.deleted = Object.fromEntries(tomb.slice(0, MAX_TOMBSTONES));
  return dropped;
}

/** Delete items room-wide. Returns storage keys whose bytes must be deleted. */
export function applyDeletes(s: RoomState, ids: unknown[], now: number): string[] {
  const dropped: string[] = [];
  for (const id of ids) {
    if (!isId(id)) continue;
    const e = s.entries[id];
    if (e?.file) dropped.push(e.file.key);
    delete s.entries[id];
    s.deleted[id] ??= now;
  }
  return dropped;
}

/**
 * Add items the cloud doesn't have yet; deleted ones never come back. Items are immutable
 * except for `at` (a newer one means it was re-sent, "bumped" to the top) and `deliveredTo`
 * (devices that saved the bytes, merged as a union).
 */
export function applyItems(s: RoomState, items: unknown[], now: number) {
  for (const raw of items.slice(0, MAX_ITEMS)) {
    const it = cleanItem(raw, now);
    if (!it || s.deleted[it.id]) continue;
    const cur = s.entries[it.id];
    if (cur) {
      if (it.at > cur.item.at) {
        cur.item.at = it.at;
        // Metadata lives 24 h from the last send; stored bytes keep their own expiry.
        if (!cur.file) cur.expiresAt = Math.max(cur.expiresAt, Math.min(it.at, now) + CLOUD_TTL_MS);
      }
      if (it.fp && !cur.item.fp) cur.item.fp = it.fp;
      if (it.deliveredTo?.some((d) => !cur.item.deliveredTo?.includes(d))) {
        cur.item.deliveredTo = [...new Set([...(cur.item.deliveredTo ?? []), ...it.deliveredTo])].slice(0, 64);
        console.log(`[PassBin ACK] cloud persisted deliveredTo item=${it.id} devices=${cur.item.deliveredTo.length}`);
      }
      continue;
    }
    if (Object.keys(s.entries).length >= MAX_ITEMS) break;
    s.entries[it.id] = { item: it, expiresAt: Math.min(it.at, now) + CLOUD_TTL_MS };
  }
}

/** Mark storage keys for deletion, except those an entry still points to. Returns whether there are any. */
export function toTrash(s: RoomState, keys: string[], now: number): boolean {
  const dead = unreferenced(s, keys);
  for (const k of dead) (s.trash ??= {})[k] ??= now + RETRY_FIRST_MS;
  return dead.length > 0;
}

/** Storage deleted these keys (`ok`), or couldn't: try again later. */
export function trashed(s: RoomState, keys: string[], ok: boolean, now: number) {
  for (const k of keys) {
    if (!s.trash?.[k]) continue;
    if (ok) delete s.trash[k];
    else s.trash[k] = now + RETRY_MS;
  }
  if (s.trash && !Object.keys(s.trash).length) delete s.trash;
}

/** Everything that is due in a room: expired entries, auto-destruct, abandoned uploads. Returns whether there are bytes to delete. */
export function sweepRoom(s: RoomState, now: number): boolean {
  const drop = s.movedTo ? [] : prune(s, now);
  for (const [key, u] of Object.entries(s.uploads ?? {})) {
    if (u.at + UPLOAD_MAX_MS > now) continue;
    endUpload(s, key);
    drop.push(key);
  }
  return toTrash(s, drop, now);
}

/** Close the room: its id was rotated to the room with key `toKey`. False if it already moved elsewhere. */
export function startMove(s: RoomState, toKey: string, now: number): boolean {
  if (s.movedTo) return s.movedTo === toKey;
  s.movedTo = toKey;
  s.handover = now + RETRY_FIRST_MS;
  return true;
}

/** The new room has everything (`ok`), or couldn't be reached: try again later. */
export function endMove(s: RoomState, ok: boolean, now: number) {
  if (!s.handover) return;
  if (!ok) return void (s.handover = now + RETRY_MS);
  s.entries = {};
  s.deleted = {};
  delete s.destructAt;
  delete s.handover;
}

/** Distinct files stored for the room (twins share one). */
export function fileCount(s: RoomState) {
  return new Set(Object.values(s.entries).flatMap((e) => (e.file ? [e.file.key] : []))).size;
}

/** File bytes stored for the room. Identical files share one object, so each key counts once. */
export function usedBytes(s: RoomState) {
  const sizes = new Map<string, number>();
  for (const e of Object.values(s.entries)) if (e.file) sizes.set(e.file.key, e.file.size);
  let n = 0;
  for (const v of sizes.values()) n += v;
  return n;
}

/** Of these storage keys, the ones no entry points to any more (safe to delete). */
export function unreferenced(s: RoomState, keys: string[]): string[] {
  if (!keys.length) return keys;
  const live = new Set(Object.values(s.entries).map((e) => e.file?.key).filter(Boolean));
  return [...new Set(keys)].filter((k) => !live.has(k));
}

/** Stored bytes of another item with the same content (SHA-256 fingerprint and size), if any. */
export function sameContent(s: RoomState, id: string): StoredFile | null {
  const e = s.entries[id];
  if (!/^(sha256|keyed):/.test(e?.item.fp ?? "")) return null;
  for (const [otherId, o] of Object.entries(s.entries)) {
    if (otherId !== id && o.file && o.item.fp === e.item.fp && o.file.size === e.item.size) return o.file;
  }
  return null;
}

export type UploadCheck =
  | { ok: true }
  | { ok: "link"; file: StoredFile } // identical bytes are already stored: point to them, store nothing
  | { ok: false; status: number; error: string; cloudUntil?: number };

/** May the bytes of item `id` (declared `size`) be stored now? */
export function checkUpload(s: RoomState, id: string, size: number): UploadCheck {
  const e = s.entries[id];
  if (!e) return { ok: false, status: 404, error: "unknown item: push it first" };
  if (e.item.kind !== "file") return { ok: false, status: 400, error: "not a file" };
  if (e.file) return { ok: false, status: 409, error: "already uploaded", cloudUntil: e.expiresAt };
  // Encrypted files are a fixed ENC_OVERHEAD bytes larger than the plaintext size in the item.
  if (size !== e.item.size + (e.item.enc ? ENC_OVERHEAD : 0)) return { ok: false, status: 400, error: "size does not match the item" };
  if (size > CLOUD_MAX_FILE + ENC_OVERHEAD) return { ok: false, status: 413, error: "file is larger than the cloud limit" };
  const twin = sameContent(s, id);
  if (twin) return { ok: "link", file: twin };
  // Uploads in progress count too, or many at once would all pass. Two tabs sending one item count once.
  const uploads = Object.values(s.uploads ?? {});
  if (uploads.filter((u) => u.id === id).length >= MAX_UPLOADS_PER_ITEM) return { ok: false, status: 429, error: "this file is already being uploaded" };
  const others = new Map(uploads.filter((u) => u.id !== id).map((u) => [u.id, u.size]));
  const coming = [...others.values()].reduce((a, b) => a + b, 0);
  if (usedBytes(s) + coming + size > ROOM_QUOTA) return { ok: false, status: 507, error: "room cloud quota is full" };
  if (fileCount(s) + others.size >= CLOUD_MAX_FILES) return { ok: false, status: 507, error: `cloud limit reached (${CLOUD_MAX_FILES} files)` };
  return { ok: true };
}

/** Hold the file slot and bytes for an upload that checkUpload allowed. Same atomic change as the check. */
export function startUpload(s: RoomState, id: string, key: string, size: number, now: number) {
  (s.uploads ??= {})[key] = { id, size, at: now };
}

/** Free what startUpload held. False if the upload was given up in the meantime. */
export function endUpload(s: RoomState, key: string): boolean {
  if (!s.uploads?.[key]) return false;
  delete s.uploads[key];
  if (!Object.keys(s.uploads).length) delete s.uploads;
  return true;
}

/** Record stored bytes. Returns the new expiry, or null if the item was deleted meanwhile. */
export function commitUpload(s: RoomState, id: string, file: StoredFile): { until: number | null; drop: string[] } {
  const e = s.entries[id];
  if (!e) return { until: null, drop: [file.key] };
  const drop = e.file ? [e.file.key] : [];
  e.file = file;
  e.expiresAt = Math.max(e.expiresAt, file.uploadedAt + CLOUD_TTL_MS);
  return { until: e.expiresAt, drop };
}

/** What clients see: items newest first, marked "cloud" when their bytes are stored. */
export function view(s: RoomState, now: number): CloudRoom {
  const items = Object.values(s.entries)
    .map((e) => (e.file ? { ...e.item, transport: "cloud" as const, cloudUntil: e.expiresAt } : e.item))
    .sort((a, b) => b.at - a.at);
  return { items, deleted: Object.keys(s.deleted), now, ...(s.destructAt ? { destructAt: s.destructAt } : {}) };
}

/** Turn room auto-destruct on (a time at most DESTRUCT_MS + 1 min ahead) or off (null). */
export function setDestruct(s: RoomState, at: unknown, now: number) {
  if (at === null) delete s.destructAt;
  else if (typeof at === "number" && Number.isFinite(at) && at > now && at <= now + DESTRUCT_MS + 60_000) s.destructAt = at;
}

/** Fold a rotated room's copy into its successor. Returns storage keys that are no longer referenced. */
export function merge(into: RoomState, from: RoomState): string[] {
  if (from.destructAt && !into.destructAt) into.destructAt = from.destructAt;
  const drop: string[] = [];
  for (const [id, at] of Object.entries(from.deleted)) into.deleted[id] ??= at;
  for (const [id, e] of Object.entries(from.entries)) {
    const cur = into.entries[id];
    if (into.deleted[id] || (cur && (cur.file || !e.file))) {
      if (e.file && e.file.key !== cur?.file?.key) drop.push(e.file.key);
      continue;
    }
    into.entries[id] = e;
  }
  for (const [id, e] of Object.entries(into.entries)) {
    if (!into.deleted[id]) continue;
    if (e.file) drop.push(e.file.key);
    delete into.entries[id];
  }
  return unreferenced(into, drop);
}

/** Earliest moment something in the room is due, for scheduling cleanup. */
export function nextExpiry(s: RoomState): number | null {
  let min = Infinity;
  if (!s.movedTo) {
    for (const e of Object.values(s.entries)) min = Math.min(min, e.expiresAt);
    if (s.destructAt) min = Math.min(min, s.destructAt);
  }
  for (const u of Object.values(s.uploads ?? {})) min = Math.min(min, u.at + UPLOAD_MAX_MS);
  for (const at of Object.values(s.trash ?? {})) min = Math.min(min, at);
  if (s.handover) min = Math.min(min, s.handover);
  return Number.isFinite(min) ? min : null;
}
