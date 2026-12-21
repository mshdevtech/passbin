/** Tiny IndexedDB wrapper: inbox item metadata + file blobs, survives reloads. */
const DB_NAME = "passbin";
const VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("items")) db.createObjectStore("items", { keyPath: "id" });
      if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function run<T>(store: "items" | "blobs", mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void) {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req ? req.result : (undefined as T));
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

/** Stored as a Blob, or as raw bytes where the browser can't store that Blob (older Safari, some Android files). */
type StoredBlob = Blob | { bytes: ArrayBuffer; type: string };
/**
 * Big files are stored as parts (`<id>#<n>`) plus this manifest under `<id>`: one small
 * transaction per part, so a phone never sits on one huge write, and other files' writes
 * aren't stuck behind it.
 */
type Manifest = { parts: number; size: number; type: string };
const PART = 8 * 1024 * 1024;
/** A write that makes no progress for this long has hung (seen on Android): fail it visibly. */
const STALL_MS = 30_000;

const isManifest = (v: unknown): v is Manifest => !!v && typeof v === "object" && "parts" in (v as object) && !(v instanceof Blob);
const asBlob = (v: StoredBlob) => (v instanceof Blob ? v : new Blob([v.bytes], { type: v.type }));
const partKey = (id: string, n: number) => `${id}#${n}`;

/** Rejects if `p` doesn't settle within `ms` (IndexedDB can hang instead of failing). */
function deadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out (storage not responding)`)), ms);
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });
}

async function getBlob(id: string): Promise<Blob | undefined> {
  const v = await run<StoredBlob | Manifest | undefined>("blobs", "readonly", (s) => s.get(id) as IDBRequest<StoredBlob | Manifest | undefined>);
  if (!v) return undefined;
  if (!isManifest(v)) return asBlob(v);
  // One part per read: some browsers (Safari) choke on one getAll over hundreds of MB.
  const ordered: Blob[] = [];
  for (let n = 0; n < v.parts; n++) {
    const part = await run<StoredBlob | undefined>("blobs", "readonly", (s) => s.get(partKey(id, n)) as IDBRequest<StoredBlob | undefined>);
    if (!part) return undefined; // incomplete: the write was cut short
    ordered.push(asBlob(part));
  }
  const blob = new Blob(ordered, { type: v.type });
  return blob.size === v.size ? blob : undefined;
}

/** Size of what is stored under `key` (0 if nothing or unreadable). */
async function storedSize(key: string): Promise<number> {
  const v = await run<StoredBlob | undefined>("blobs", "readonly", (s) => s.get(key) as IDBRequest<StoredBlob | undefined>);
  if (!v) return 0;
  return v instanceof Blob ? v.size : v.bytes.byteLength;
}

/**
 * One part, always as raw bytes. Safari keeps Blob values in IndexedDB as separate files that
 * can read back fine right after the write and be gone later; ArrayBuffers are stored inline
 * everywhere. Only one 8 MB part is held in memory at a time.
 */
async function putPart(key: string, part: Blob) {
  const bytes = await part.arrayBuffer(); // throws NotReadableError if the file itself is unreadable
  await deadline(run("blobs", "readwrite", (s) => void s.put({ bytes, type: part.type } satisfies StoredBlob, key)), STALL_MS, "saving");
  const got = await deadline(storedSize(key), STALL_MS, "checking the saved copy");
  if (got !== part.size) throw new Error(`saved copy is incomplete (${got} of ${part.size} bytes in one part)`);
}

/** Same-file writes run one at a time, across tabs too (Web Locks), else within this tab. */
const localLocks = new Map<string, Promise<unknown>>();
function exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks?.request) return locks.request(`passbin-blob:${id}`, fn) as Promise<T>;
  const prev = localLocks.get(id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  localLocks.set(id, next);
  void next.finally(() => localLocks.get(id) === next && localLocks.delete(id)).catch(() => {});
  return next;
}

/**
 * Two saves of one file must never interleave: the second one's first step drops the
 * manifest, so the first one's final check found "missing parts" (seen in Safari when the
 * same file arrived twice). Writes are serialized per file, and a file that is already
 * stored complete isn't written again.
 */
function putBlob(id: string, blob: Blob, onProgress?: (bytes: number) => void): Promise<void> {
  return exclusive(id, async () => {
    const have = await deadline(getBlob(id), STALL_MS, "checking the saved copy").catch(() => undefined);
    if (have?.size === blob.size) return onProgress?.(blob.size);
    await writeBlob(id, blob, onProgress);
  });
}

async function writeBlob(id: string, blob: Blob, onProgress?: (bytes: number) => void): Promise<void> {
  const parts = Math.max(1, Math.ceil(blob.size / PART));
  await deadline(run("blobs", "readwrite", (s) => void s.delete(id)), STALL_MS, "saving"); // no stale manifest while parts change
  for (let n = 0; n < parts; n++) {
    await putPart(partKey(id, n), blob.slice(n * PART, Math.min((n + 1) * PART, blob.size), blob.type));
    onProgress?.(Math.min((n + 1) * PART, blob.size));
  }
  await deadline(run("blobs", "readwrite", (s) => void s.put({ parts, size: blob.size, type: blob.type } satisfies Manifest, id)), STALL_MS, "saving");
  const back = await deadline(getBlob(id), STALL_MS, "checking the saved copy");
  if (back?.size !== blob.size) throw new Error(`saved copy is incomplete (${back ? back.size : await missingWhat(id, parts)} of ${blob.size} bytes)`);
}

/** For the error text: which records of a file are gone. */
async function missingWhat(id: string, parts: number) {
  const keys = new Set((await run<IDBValidKey[]>("blobs", "readonly", (s) => s.getAllKeys(IDBKeyRange.bound(id, partKey(id, 999999))))).map(String));
  const gone = [...Array(parts).keys()].filter((n) => !keys.has(partKey(id, n)));
  return `${keys.has(id) ? "" : "no manifest, "}${gone.length ? `parts missing: ${gone.slice(0, 5).join(",")}${gone.length > 5 ? "…" : ""}` : "all parts present"}`;
}

/** Remove a file: its manifest or single record, and its parts. */
function deleteBlob(id: string) {
  return run("blobs", "readwrite", (s) => {
    s.delete(id);
    s.delete(IDBKeyRange.bound(partKey(id, 0), partKey(id, 999999)));
  });
}

/** An inbox item as stored: tagged with the room it belongs to. The tag never leaves this device. */
type Stored<T> = T & { room?: string };

const allRecords = <T>() => run<Stored<T>[]>("items", "readonly", (s) => s.getAll() as IDBRequest<Stored<T>[]>);
const strip = <T>({ room: _room, ...item }: Stored<T>) => item as T;

/** Delete item records by id, in one transaction. */
const deleteItems = (ids: string[]) => (ids.length ? run("items", "readwrite", (s) => void ids.forEach((id) => s.delete(id))) : Promise.resolve());

export const db = {
  /** Items of one room. Records from before rooms were tagged are given to `legacyRoom`. */
  roomItems: async <T extends { id: string }>(room: string, legacyRoom?: string): Promise<T[]> => {
    const all = await allRecords<T>();
    const legacy = legacyRoom ? all.filter((x) => !x.room) : [];
    if (legacy.length) await run("items", "readwrite", (s) => void legacy.forEach((x) => s.put({ ...x, room: legacyRoom })));
    return all.filter((x) => x.room === room || (!x.room && legacyRoom === room)).map(strip);
  },
  putItem: (item: object, room: string) => run("items", "readwrite", (s) => void s.put({ ...item, room })),
  deleteItem: (id: string) => run("items", "readwrite", (s) => void s.delete(id)),
  getBlob,
  putBlob,
  deleteBlob,
  /** Ids of the items of one room. */
  roomIds: async (room: string) => (await allRecords<{ id: string }>()).filter((x) => x.room === room).map((x) => x.id),
  /** Ids of every stored item, any room. */
  allIds: async () => new Set((await allRecords<{ id: string }>()).map((x) => x.id)),
  /** Forget one room's items (leaving it). Other rooms are untouched. */
  clearRoom: async (room: string) => deleteItems(await db.roomIds(room)),
  /** The room got a new id (a device was removed): its items follow it. */
  moveRoom: async (from: string, to: string) => {
    const moved = (await allRecords<object>()).filter((x) => x.room === from);
    if (moved.length) await run("items", "readwrite", (s) => void moved.forEach((x) => s.put({ ...x, room: to })));
  },
  /** Keep only the blobs whose ids pass `keep` (used when leaving a room). */
  pruneBlobs: async (keep: (id: string) => boolean) => {
    const keys = await run<IDBValidKey[]>("blobs", "readonly", (s) => s.getAllKeys());
    const drop = keys.map(String).filter((k) => !keep(k.split("#")[0]!));
    if (drop.length) await run("blobs", "readwrite", (s) => void drop.forEach((k) => s.delete(k)));
  },
};
