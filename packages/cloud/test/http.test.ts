import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOUD_MAX_FILES, ROOM_HEADER, type CloudRoom, type InboxItem } from "@passbin/protocol";
import { adoptRoom, handleCloud, maintainRoom, roomKey, type Backend } from "../src/http";
import { emptyState, UPLOAD_MAX_MS, type RoomState } from "../src/state";

const ROOM = "A".repeat(22);
const NEXT = "B".repeat(22);

/** Rooms and bytes in memory; `fail` makes storage deletes or handovers fail. */
function memory() {
  const rooms = new Map<string, RoomState>();
  const blobs = new Map<string, Uint8Array>();
  const fail = { deletes: false, adopt: false };
  let gate: Promise<void> | null = null;
  const room = (key: string) => rooms.get(key) ?? (rooms.set(key, emptyState()), rooms.get(key)!);
  const backend: Backend = {
    mutate: async (key, fn) => fn(room(key)),
    async putBlob(key, body, size) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      await gate;
      if (bytes.length !== size) throw new Error("wrong length");
      blobs.set(key, bytes);
    },
    getBlob: async (key) => (blobs.has(key) ? new Blob([blobs.get(key)! as BlobPart]).stream() : null),
    async deleteBlobs(keys) {
      if (fail.deletes) throw new Error("storage is down");
      for (const k of keys) blobs.delete(k);
    },
    async adopt(key, state) {
      if (fail.adopt) throw new Error("the other room is down");
      await adoptRoom(backend, key, state);
    },
    isHost: async () => true,
    movedRoom: async () => true,
  };
  const call = (method: string, path: string, body?: string, roomId = ROOM) =>
    handleCloud(
      new Request(`http://local/api${path}`, { method, body, headers: { [ROOM_HEADER]: roomId, ...(body ? { "Content-Length": String(body.length) } : {}) } }),
      backend,
    );
  return {
    rooms, blobs, fail, backend, call,
    hold() {
      let open = () => {};
      gate = new Promise((r) => (open = r));
      return () => ((gate = null), open());
    },
    push: (items: InboxItem[], roomId = ROOM) => call("POST", "/room", JSON.stringify({ items }), roomId),
    view: async (roomId = ROOM) => (await (await call("GET", "/room", undefined, roomId)).json()) as CloudRoom,
    state: async (roomId = ROOM) => rooms.get(await roomKey(roomId))!,
    /** Every timer in the room is due. */
    async later(ms: number) {
      const real = Date.now;
      const at = real() + ms;
      Date.now = () => at;
      try {
        for (const key of [...rooms.keys()]) await maintainRoom(backend, key);
      } finally {
        Date.now = real;
      }
    },
  };
}

const file = (id: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  id, kind: "file", name: `${id}.bin`, size: 4, origin: "device0001", from: "Mac", at: Date.now(), transport: "p2p", ...extra,
});
const ids = (n: number) => Array.from({ length: n }, (_, i) => `item${String(i).padStart(4, "0")}`);

/** Expected console.error noise from failures the tests cause. */
async function quiet(fn: () => Promise<void>) {
  const real = console.error;
  console.error = () => {};
  try {
    await fn();
  } finally {
    console.error = real;
  }
}

test("many uploads at once can't pass the file limit", async () => {
  const m = memory();
  await m.push(ids(24).map((id) => file(id)));
  const open = m.hold();
  const all = ids(24).map((id) => m.call("PUT", `/files/${id}`, "data"));
  setTimeout(open, 20);
  const codes = (await Promise.all(all)).map((r) => r.status);
  assert.equal(codes.filter((c) => c === 200).length, CLOUD_MAX_FILES);
  assert.equal(codes.filter((c) => c === 507).length, 24 - CLOUD_MAX_FILES);
  assert.equal(m.blobs.size, CLOUD_MAX_FILES);
  assert.equal((await m.state()).uploads, undefined, "nothing stays reserved");
});

test("a failed upload gives its slot back, and one item can't be uploaded many times at once", async () => {
  const m = memory();
  await m.push(ids(11).map((id) => file(id)));
  for (const id of ids(10)) {
    m.backend.putBlob = async () => Promise.reject(new Error("connection lost"));
    assert.equal((await m.call("PUT", `/files/${id}`, "data")).status, 400);
  }
  const m2 = memory();
  await m2.push([file("item0000")]);
  const open = m2.hold();
  const all = Array.from({ length: 5 }, () => m2.call("PUT", "/files/item0000", "data"));
  setTimeout(open, 20);
  assert.deepEqual((await Promise.all(all)).map((r) => r.status).sort(), [200, 200, 429, 429, 429]);
  assert.equal(m2.blobs.size, 1, "the second copy was deleted");
  assert.equal((await m.state()).uploads, undefined);
});

test("bytes whose delete failed are deleted later", () =>
  quiet(async () => {
    const m = memory();
    await m.push([file("item0000")]);
    assert.equal((await m.call("PUT", "/files/item0000", "data")).status, 200);
    m.fail.deletes = true;
    assert.equal((await m.call("DELETE", "/files/item0000")).status, 200, "the item is gone either way");
    assert.equal(m.blobs.size, 1);
    await m.later(2 * 60_000);
    assert.equal(m.blobs.size, 1);
    m.fail.deletes = false;
    await m.later(20 * 60_000);
    assert.equal(m.blobs.size, 0);
    assert.equal((await m.state()).trash, undefined);
  }));

test("an upload that never finished is cleaned up", async () => {
  const m = memory();
  await m.push([file("item0000")]);
  const open = m.hold();
  const put = m.call("PUT", "/files/item0000", "data");
  await new Promise((r) => setTimeout(r, 20));
  await m.later(UPLOAD_MAX_MS + 1);
  assert.equal((await m.state()).uploads, undefined, "its slot is free");
  open();
  assert.equal((await put).status, 410, "too late");
  assert.equal(m.blobs.size, 0);
});

test("a handover that fails keeps the room's copy and is repeated", () =>
  quiet(async () => {
    const m = memory();
    await m.push([file("item0000")]);
    await m.call("PUT", "/files/item0000", "data");
    m.fail.adopt = true;
    assert.equal((await m.call("POST", "/move", JSON.stringify({ to: NEXT }))).status, 500);
    assert.equal((await m.call("GET", "/room")).status, 410, "the old id is closed at once");
    m.fail.adopt = false;
    await m.later(20 * 60_000);
    const [it] = (await m.view(NEXT)).items;
    assert.equal(it?.transport, "cloud");
    assert.equal(await (await m.call("GET", "/files/item0000", undefined, NEXT)).text(), "data");
    assert.deepEqual((await m.state()).entries, {});
    assert.equal((await m.call("POST", "/move", JSON.stringify({ to: NEXT }))).status, 200, "another kept device repeats it");
    assert.equal((await m.view(NEXT)).items.length, 1);
  }));

test("a file uploading while its room moves leaves nothing behind", async () => {
  const m = memory();
  await m.push([file("item0000")]);
  const open = m.hold();
  const put = m.call("PUT", "/files/item0000", "data");
  await new Promise((r) => setTimeout(r, 20));
  await m.call("POST", "/move", JSON.stringify({ to: NEXT }));
  open();
  assert.equal((await put).status, 410);
  assert.equal(m.blobs.size, 0);
});

test("downloads are attachments that no browser renders, and a bad type can't break them", async () => {
  const m = memory();
  await m.push([file("item0000", { mime: "text/html" }), file("item0001", { mime: "text/plain\r\nX-Evil: 1" }), file("item0002", { mime: "text/plain; charset=utf-8" })]);
  const types: (string | null)[] = [];
  for (const id of ids(3)) {
    await m.call("PUT", `/files/${id}`, "data");
    const res = await m.call("GET", `/files/${id}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-disposition"), "attachment");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    types.push(res.headers.get("content-type"));
  }
  assert.deepEqual(types, ["text/html", "application/octet-stream", "text/plain; charset=utf-8"]);
});

test("names every object has are refused as item ids", async () => {
  const m = memory();
  const bad = ["__proto__", "constructor", "hasOwnProperty", "toString"];
  const pushed = JSON.stringify({ items: bad.map((id) => ({ ...file("item0000"), id })), deleted: bad });
  assert.equal((await m.call("POST", "/room", pushed)).status, 200);
  assert.deepEqual((({ items, deleted }) => ({ items, deleted }))(await m.view()), { items: [], deleted: [] });
  for (const id of bad) assert.equal((await m.call("PUT", `/files/${id}`, "data")).status, 400, id);
});
