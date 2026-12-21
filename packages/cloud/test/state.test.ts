import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOUD_TTL_MS, DESTRUCT_MS, ENC_OVERHEAD, type InboxItem } from "@passbin/protocol";
import { applyDeletes, applyItems, checkUpload, commitUpload, emptyState, merge, nextExpiry, prune, setDestruct, unreferenced, usedBytes, view } from "../src/state";

const now = 1_800_000_000_000;
const item = (id: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  id, kind: "file", name: `${id}.bin`, size: 10, origin: "device0001", from: "Mac", at: now, transport: "p2p", ...extra,
});

test("items are added once, normalized, and expire 24 h after they were sent", () => {
  const s = emptyState();
  applyItems(s, [item("item0001", { transport: "cloud", cloudUntil: 1 } as Partial<InboxItem>), item("item0001"), { junk: true }], now);
  assert.deepEqual(Object.keys(s.entries), ["item0001"]);
  assert.equal(s.entries.item0001!.item.transport, "p2p");
  assert.equal(s.entries.item0001!.expiresAt, now + CLOUD_TTL_MS);
  applyItems(s, [item("item0002", { at: now - CLOUD_TTL_MS - 1 })], now);
  assert.equal(s.entries.item0002, undefined, "older than the TTL: not stored");
});

test("deleted items never come back and their bytes are dropped", () => {
  const s = emptyState();
  applyItems(s, [item("item0001")], now);
  commitUpload(s, "item0001", { key: "k1", size: 10, uploadedAt: now });
  assert.deepEqual(applyDeletes(s, ["item0001"], now), ["k1"]);
  applyItems(s, [item("item0001")], now);
  assert.equal(s.entries.item0001, undefined);
  assert.deepEqual(view(s, now).deleted, ["item0001"]);
});

test("uploads are checked against the item and the 50 MB limit", () => {
  const s = emptyState();
  applyItems(s, [item("item0001"), item("item0002", { size: 60 * 1024 * 1024 }), item("item0003", { kind: "text", text: "hi" })], now);
  assert.deepEqual(checkUpload(s, "item0001", 10), { ok: true });
  assert.equal((checkUpload(s, "item0001", 11) as { status: number }).status, 400);
  assert.equal((checkUpload(s, "item0002", 60 * 1024 * 1024) as { status: number }).status, 413);
  assert.equal((checkUpload(s, "item0003", 2) as { status: number }).status, 400);
  assert.equal((checkUpload(s, "nope0001", 2) as { status: number }).status, 404);
  const { until } = commitUpload(s, "item0001", { key: "k1", size: 10, uploadedAt: now + 1000 });
  assert.equal(until, now + 1000 + CLOUD_TTL_MS);
  assert.equal((checkUpload(s, "item0001", 10) as { status: number }).status, 409);
  const v = view(s, now).items.find((x) => x.id === "item0001")!;
  assert.equal(v.transport, "cloud");
  assert.equal(v.cloudUntil, until);
});

test("expired entries are pruned with their bytes", () => {
  const s = emptyState();
  applyItems(s, [item("item0001")], now);
  commitUpload(s, "item0001", { key: "k1", size: 10, uploadedAt: now });
  assert.equal(nextExpiry(s), now + CLOUD_TTL_MS);
  assert.deepEqual(prune(s, now + CLOUD_TTL_MS - 1), []);
  assert.deepEqual(prune(s, now + CLOUD_TTL_MS), ["k1"]);
  assert.equal(nextExpiry(s), null);
});

test("a rotated room's copy merges into its successor", () => {
  const from = emptyState();
  applyItems(from, [item("item0001"), item("item0002"), item("item0003")], now);
  commitUpload(from, "item0001", { key: "k1", size: 10, uploadedAt: now });
  commitUpload(from, "item0002", { key: "k2", size: 10, uploadedAt: now });
  const into = emptyState();
  applyItems(into, [item("item0001"), item("item0002")], now);
  commitUpload(into, "item0002", { key: "k2b", size: 10, uploadedAt: now });
  applyDeletes(into, ["item0003"], now);
  const drop = merge(into, from);
  assert.equal(into.entries.item0001!.file!.key, "k1", "bytes carried over");
  assert.equal(into.entries.item0002!.file!.key, "k2b", "successor's own copy wins");
  assert.equal(into.entries.item0003, undefined, "deleted in the successor");
  assert.deepEqual(drop, ["k2"]);
});

test("the room quota (250 MB) refuses an upload that would exceed it", async () => {
  const { CLOUD_ROOM_QUOTA } = await import("@passbin/protocol");
  const s = emptyState();
  const mb = 1024 * 1024;
  const ids = Array.from({ length: 6 }, (_, i) => `item000${i}`);
  applyItems(s, ids.map((id) => item(id, { size: 50 * mb })), now);
  for (const id of ids.slice(0, 5)) {
    assert.deepEqual(checkUpload(s, id, 50 * mb), { ok: true });
    commitUpload(s, id, { key: `k-${id}`, size: 50 * mb, uploadedAt: now });
  }
  assert.equal(CLOUD_ROOM_QUOTA, 250 * mb);
  assert.equal((checkUpload(s, ids[5]!, 50 * mb) as { status: number }).status, 507);
  applyDeletes(s, [ids[0]], now);
  assert.deepEqual(checkUpload(s, ids[5]!, 50 * mb), { ok: true }, "deleting frees space");
});

test("re-sending an item bumps its time; nothing else changes", () => {
  const s = emptyState();
  applyItems(s, [item("item0001", { fp: "sha256:aa" } as Partial<InboxItem>)], now);
  applyItems(s, [item("item0001", { at: now + 5000, name: "renamed.bin" })], now + 5000);
  assert.equal(s.entries.item0001!.item.at, now + 5000);
  assert.equal(s.entries.item0001!.item.name, "item0001.bin");
  assert.equal(s.entries.item0001!.item.fp, "sha256:aa");
  applyItems(s, [item("item0001", { at: now })], now + 6000);
  assert.equal(s.entries.item0001!.item.at, now + 5000, "an older time doesn't move it back");
});

test("identical files in one room share a stored object, charged once and kept while referenced", () => {
  const s = emptyState();
  const fp = { fp: "sha256:" + "ab".repeat(32) } as Partial<InboxItem>;
  applyItems(s, [item("item0001", fp), item("item0002", fp), item("item0003", { fp: "meta:10:1:x.bin" } as Partial<InboxItem>)], now);
  commitUpload(s, "item0001", { key: "k1", size: 10, uploadedAt: now });
  const c = checkUpload(s, "item0002", 10);
  assert.equal(c.ok, "link", "same SHA-256: link to the stored bytes");
  if (c.ok === "link") commitUpload(s, "item0002", c.file);
  assert.equal(usedBytes(s), 10, "counted once");
  assert.deepEqual(checkUpload(s, "item0003", 10), { ok: true }, "metadata fingerprints never link");
  assert.deepEqual(unreferenced(s, applyDeletes(s, ["item0001"], now)), [], "still used by item0002");
  assert.deepEqual(unreferenced(s, applyDeletes(s, ["item0002"], now)), ["k1"]);
});

test("encrypted items keep only blank visible fields, and their bytes include the overhead", () => {
  const s = emptyState();
  const enc = "QUJD".repeat(20);
  applyItems(s, [{ id: "enc-item-1", kind: "file", name: "", size: 1000, origin: "device0001", from: "", at: now, transport: "p2p", enc, fp: "keyed:abcd" }], now);
  const e = s.entries["enc-item-1"]!;
  assert.equal(e.item.enc, enc);
  assert.equal(e.item.fp, "keyed:abcd");
  assert.equal(checkUpload(s, "enc-item-1", 1000).ok, false);
  assert.equal(checkUpload(s, "enc-item-1", 1000 + ENC_OVERHEAD).ok, true);
});

test("room auto-destruct deletes everything and leaves tombstones", () => {
  const s = emptyState();
  applyItems(s, [{ id: "item-0001", kind: "text", name: "hi", text: "hi", size: 2, origin: "device0001", from: "Mac", at: now, transport: "p2p" }], now);

  setDestruct(s, now + DESTRUCT_MS + 3_600_000, now);
  assert.equal(s.destructAt, undefined, "too far ahead is refused");
  setDestruct(s, now + DESTRUCT_MS, now);
  assert.equal(view(s, now).destructAt, now + DESTRUCT_MS);
  assert.equal(nextExpiry(s), now + DESTRUCT_MS);
  prune(s, now + DESTRUCT_MS);
  assert.deepEqual(Object.keys(s.entries), []);
  assert.ok(s.deleted["item-0001"]);
  assert.equal(s.destructAt, undefined);
});

test("a room keeps at most 10 files in the cloud", () => {
  const s = emptyState();
  const ids = Array.from({ length: 11 }, (_, i) => `file${String(i).padStart(4, "0")}`);
  applyItems(s, ids.map((id) => item(id, { keepCloud: true })), now);
  assert.equal(s.entries[ids[0]!]!.item.keepCloud, true, "keepCloud survives normalization");
  for (const id of ids.slice(0, 10)) {
    assert.deepEqual(checkUpload(s, id, 10), { ok: true });
    commitUpload(s, id, { key: `k-${id}`, size: 10, uploadedAt: now });
  }
  const r = checkUpload(s, ids[10]!, 10) as { status: number; error: string };
  assert.equal(r.status, 507);
  assert.match(r.error, /10 files/);
  applyDeletes(s, [ids[0]!], now);
  assert.deepEqual(checkUpload(s, ids[10]!, 10), { ok: true }, "deleting one frees a slot");
});
