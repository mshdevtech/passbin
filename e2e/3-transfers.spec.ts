import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import {
  badge, cloudRoom, download, drop, expect, keepCloud, linked, makeFile, MB, open, openMenu, pair, PNG, row, sendFiles, sendText, sha, sleep, storedBlobs, test, toasts,
  type Device,
} from "./helpers";


/** Compression method of every entry in a zip (0 = stored, 8 = deflated), from its central directory. */
function zipMethods(b: Buffer) {
  const out: Record<string, number> = {};
  for (let i = b.indexOf("PK\x01\x02", 0, "latin1"); i >= 0; i = b.indexOf("PK\x01\x02", i + 4, "latin1")) {
    out[b.subarray(i + 46, i + 46 + b.readUInt16LE(i + 28)).toString()] = b.readUInt16LE(i + 10);
  }
  return out;
}

async function deleteLocalBlob(d: Device, id: string) {
  await d.page.evaluate(
    (id) =>
      new Promise<void>((res) => {
        const o = indexedDB.open("passbin");
        o.onsuccess = () => {
          const tx = o.result.transaction("blobs", "readwrite");
          tx.objectStore("blobs").delete(IDBKeyRange.bound(id, `${id}#999999`));
          tx.oncomplete = () => (o.result.close(), res());
        };
      }),
    id,
  );
}

/** Whether a multi-part file is complete in IndexedDB (its manifest is written last). */
const fullySaved = (d: Device) =>
  d.page.evaluate(
    () =>
      new Promise<boolean>((res) => {
        const o = indexedDB.open("passbin");
        o.onsuccess = () => {
          const q = o.result.transaction("blobs").objectStore("blobs").getAllKeys();
          q.onsuccess = () => (o.result.close(), res(q.result.some((k) => !String(k).includes("#"))));
        };
      }),
  );

test("3.1 Keep in cloud ON: only ciphertext leaves the browser", async ({ device, server }) => {
  const a = await device("A", { keepCloud: true });
  await open(a);
  const secret = Buffer.from("TOP-SECRET-PLAINTEXT ".repeat(200));
  const f = makeFile("my-private-filename.txt", secret);
  await sendFiles(a, f.path);
  await sendText(a, "private-note-in-cloud");
  await expect(badge(row(a, "my-private-filename.txt"))).toHaveText("Saved · 24h");
  await expect(badge(row(a, "private-note-in-cloud"))).toHaveText("Saved · 24h");
  const room = await a.roomId();
  await expect.poll(async () => (await cloudRoom(server, room)).items.length).toBe(2);
  const { items } = await cloudRoom(server, room);
  const wire = a.pushes.join("\n") + JSON.stringify(items);
  for (const s of ["my-private-filename", "TOP-SECRET", "private-note-in-cloud", await a.name(), "text/plain", f.sha]) expect(wire, s).not.toContain(s);
  const file = items.find((x) => x.kind === "file")!;
  const res = await fetch(`${server.url}/api/files/${file.id}`, { headers: { "X-Room-Id": room } });
  const stored = Buffer.from(await res.arrayBuffer());
  expect(stored.subarray(0, 4).toString()).toBe("PBE1");
  expect(stored.length).toBe(secret.length + 36);
  expect(stored.includes("TOP-SECRET")).toBe(false);
  expect(server.bucket().some((o) => o.data.includes("TOP-SECRET") || o.data.includes("my-private-filename"))).toBe(false);
  // For the report: what the server does see in clear.
  console.log("visible to the server:", JSON.stringify({ ...file, enc: "…" }));
});

test("3.2 cloud file reaches a device that was offline, after the sender closed its tab", async ({ device, expected }) => {
  expected.push(/\/api\/files\//); // the last step blocks the cloud on purpose; the app may still ask it once
  const a = await device("A", { keepCloud: true });
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await b.page.close();
  const f = makeFile("for-later.bin", 2 * MB);
  await sendFiles(a, f.path);
  await expect(badge(row(a, "for-later.bin"))).toHaveText("Saved · 24h");
  await a.page.close();
  b.page = await b.ctx.newPage();
  await open(b);
  await expect(badge(row(b, "for-later.bin"))).toHaveText("Saved on this device");
  expect(sha(await download(b, row(b, "for-later.bin")))).toBe(f.sha);
  await expect.poll(async () => (await storedBlobs(b)).length).toBe(1);
  await b.ctx.route("**/api/files/**", (r) => r.abort());
  await b.page.reload();
  await expect(badge(row(b, "for-later.bin"))).toHaveText("Saved on this device");
  expect(sha(await download(b, row(b, "for-later.bin"))), "served from IndexedDB").toBe(f.sha);
});

test("3.3 text and code: P2P only by default, in the cloud when ticked", async ({ device, server }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await keepCloud(a, false);
  await sendText(a, "p2p only text");
  await sendText(a, "const x = () => {\n  return 1;\n};");
  await expect(badge(row(a, "p2p only text"))).toHaveText(/^Delivered to /);
  await expect(badge(row(b, "p2p only text"))).toHaveText("Received directly");
  await expect(badge(row(a, "const x"))).toHaveText(/^Delivered to /);
  await expect(row(b, "const x").locator("pre code.hljs")).toBeVisible();
  await sleep(1500);
  const room = await a.roomId();
  expect((await cloudRoom(server, room)).items, "nothing went to the server").toEqual([]);
  await expect(a.page.getByText("Saved · 24h")).toHaveCount(0);
  await keepCloud(a, true);
  await sendText(a, "cloud text");
  await expect(badge(row(a, "cloud text"))).toHaveText("Saved · 24h");
  await expect.poll(async () => (await cloudRoom(server, room)).items.length).toBe(1);
  await expect(badge(row(b, "cloud text"))).toHaveText("Saved · 24h");
});

test("3.4 a file over 50 MB goes P2P only and is acknowledged", async ({ device, server }) => {
  const a = await device("A", { keepCloud: true });
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  const uploads: string[] = [];
  a.page.on("request", (r) => r.method() === "PUT" && uploads.push(r.url()));
  const f = makeFile("big.bin", 60 * MB);
  await sendFiles(a, f.path);
  await expect(toasts(a).filter({ hasText: "larger than 50 MB" })).toBeVisible();
  await expect(badge(row(a, "big.bin"))).toHaveText(`Delivered to ${await b.name()}`, { timeout: 60_000 });
  await expect(badge(row(b, "big.bin"))).toHaveText("Saved on this device");
  expect(sha(await download(b, row(b, "big.bin")))).toBe(f.sha);
  expect(uploads).toEqual([]);
  expect((await cloudRoom(server, await a.roomId())).items.every((x) => x.transport === "p2p")).toBe(true);
});

test("3.5 sender gone before delivery: download is disabled and the badge says so", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await b.page.close();
  await sendFiles(a, makeFile("never-arrived.bin", 4000).path);
  await sleep(1500); // the entry (not the bytes) is mirrored for B
  await a.page.close();
  b.page = await b.ctx.newPage();
  await open(b);
  const r = row(b, "never-arrived.bin");
  await expect(r).toBeVisible();
  await expect(r.locator(".item-actions button").first()).toBeDisabled();
  expect(await badge(r).innerText()).toBe("Sender offline"); // closed tab: may come back
  // The sender comes back and leaves the room for good.
  await b.page.close();
  a.page = await a.ctx.newPage();
  await open(a);
  await openMenu(a);
  await a.page.getByRole("menuitem", { name: /Leave this room/ }).click();
  await a.page.getByRole("button", { name: "Leave", exact: true }).click();
  await expect(a.page.locator("li.item")).toHaveCount(0);
  b.page = await b.ctx.newPage();
  await open(b);
  await expect(badge(row(b, "never-arrived.bin"))).toHaveText("Sender left the room");
  await expect(row(b, "never-arrived.bin").locator(".item-actions button").first()).toBeDisabled();
});

test("3.6 sender's tab closes in the middle of a P2P transfer", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await b.page.close();
  await sendFiles(a, makeFile("cut-off.bin", 300 * MB).path);
  await expect.poll(() => fullySaved(a), { timeout: 60_000 }).toBe(true); // the sender's own copy is on disk
  b.page = await b.ctx.newPage();
  await open(b);
  await expect(badge(row(b, "cut-off.bin"))).toHaveText(/^Receiving \d+%$/);
  await a.page.close();
  await expect(badge(row(b, "cut-off.bin"))).toHaveText("Sender offline");
  await expect(row(b, "cut-off.bin").locator(".item-actions button").first()).toBeDisabled();
  await expect(b.page.locator(".wake-hint")).toHaveCount(0);
});

test("3.6a an undelivered 20 MB file is sent by itself once the sender's tab is back", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await b.page.close();
  const f = makeFile("resume.bin", 20 * MB);
  await sendFiles(a, f.path);
  await expect.poll(() => fullySaved(a), { timeout: 60_000 }).toBe(true);
  await a.page.close();
  b.page = await b.ctx.newPage();
  await open(b);
  await expect(badge(row(b, "resume.bin"))).toHaveText("Sender offline");
  a.page = await a.ctx.newPage();
  await open(a);
  await linked(b, 2);
  await expect(badge(row(b, "resume.bin"))).toHaveText("Saved on this device", { timeout: 30_000 });
});

test("3.6b sender closes before its own copy was saved: the receiver isn't left at Connecting", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await sendFiles(a, makeFile("lost.bin", 300 * MB).path);
  await expect(badge(row(b, "lost.bin"))).toHaveText(/^Receiving \d+%$/);
  expect(await fullySaved(a), "precondition: the sender was still writing its copy").toBe(false);
  await a.page.close();
  a.page = await a.ctx.newPage();
  await open(a);
  await linked(b, 2);
  await sleep(20_000);
  await expect.soft(row(b, "lost.bin").locator(".item-actions button").first()).toHaveAttribute("title", /is online but no longer has this file/);
  await expect(badge(row(b, "lost.bin")), "the direct link is up, and the file can't come any more").not.toHaveText("Connecting…", { timeout: 3000 });
});

test("3.7 a device without the bytes gets them from any online peer that has them", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  await pair(a, b);
  await pair(a, c, 3);
  const f = makeFile("on-demand.bin", 3 * MB);
  await sendFiles(a, f.path);
  await expect(badge(row(a, "on-demand.bin"))).toHaveText("Delivered to all");
  await expect(badge(row(b, "on-demand.bin"))).toHaveText("Saved on this device");
  await a.page.close(); // the original sender is gone; only C has it
  const [id] = await storedBlobs(b);
  await deleteLocalBlob(b, id!);
  await b.page.reload();
  await expect(badge(row(b, "on-demand.bin"))).toHaveText("P2P only · Ready");
  expect(sha(await download(b, row(b, "on-demand.bin")))).toBe(f.sha);
  await expect(badge(row(b, "on-demand.bin"))).toHaveText("Saved on this device");
});

test("3.8 sending the same file or text again moves it to the top", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  const f = makeFile("dup.bin", 2500);
  await sendFiles(a, f.path);
  await expect(row(b, "dup.bin")).toBeVisible();
  await sendText(a, "in between");
  await expect(a.page.locator("li.item").first()).toContainText("in between");
  await sendFiles(a, f.path);
  await expect(a.page.locator("li.item").first()).toContainText("dup.bin");
  await expect(b.page.locator("li.item").first()).toContainText("dup.bin");
  await expect(a.page.locator("li.item")).toHaveCount(2);
  await expect(b.page.locator("li.item")).toHaveCount(2);
  console.log("dedupe toast:", (await toasts(a).allInnerTexts()).join(" | "));
  await expect(toasts(a).filter({ hasText: /already in the (list|inbox).*(top)/i })).toBeVisible();
  await sendText(a, "in between");
  await expect(a.page.locator("li.item").first()).toContainText("in between");
  await expect(a.page.locator("li.item")).toHaveCount(2);
});

test("3.9 more than 10 files become one zip", async ({ device }) => {
  const a = await device("A");
  await open(a);
  const files = Array.from({ length: 12 }, (_, i) => makeFile(i ? `note-${i}.txt` : "pic.png", i ? Buffer.from(`note ${i} `.repeat(50)) : PNG));
  await sendFiles(a, ...files.map((f) => f.path));
  const r = row(a, /PassBin 12 files .*\.zip/);
  await expect(r).toHaveCount(1);
  await expect(a.page.locator("li.item")).toHaveCount(1);
  const zip = await download(a, r);
  const out = unzipSync(zip);
  expect(Object.keys(out)).toHaveLength(12);
  expect(sha(out["note-3.txt"]!)).toBe(files[3]!.sha);
  const methods = zipMethods(zip);
  expect(methods["pic.png"], "0 = STORE for formats that are already compressed").toBe(0);
  expect(methods["note-3.txt"], "8 = light deflate for the rest").toBe(8);
});

test("3.10 dropping a folder makes one zip with its paths", async ({ device }) => {
  const a = await device("A");
  await open(a);
  const dir = join(mkdtempSync(join(tmpdir(), "passbin-drop-")), "holiday");
  mkdirSync(join(dir, "day1"), { recursive: true });
  writeFileSync(join(dir, "plan.txt"), "plan");
  writeFileSync(join(dir, "day1", "a.txt"), "aaa");
  await drop(a, dir);
  await expect(row(a, "holiday.zip")).toHaveCount(1);
  const out = unzipSync(await download(a, row(a, "holiday.zip")));
  expect(Object.keys(out).sort()).toEqual(["holiday/day1/a.txt", "holiday/plan.txt"]);
});

test("3.11 several large files queue and go one at a time", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  const files = [1, 2, 3].map((i) => makeFile(`large-${i}.bin`, 120 * MB));
  await a.page.evaluate(() => {
    const w = window as any;
    w.__seen = [];
    setInterval(() => w.__seen.push([...document.querySelectorAll("li.item .item-meta .badge")].map((x) => x.textContent)), 30);
  });
  await sendFiles(a, ...files.map((f) => f.path));
  for (const f of [1, 2, 3]) await expect(badge(row(b, `large-${f}.bin`))).toHaveText("Saved on this device", { timeout: 80_000 });
  for (const f of [1, 2, 3]) await expect(badge(row(a, `large-${f}.bin`))).toHaveText(/^Delivered to /);
  const seen: string[][] = await a.page.evaluate(() => (window as any).__seen);
  expect(Math.max(...seen.map((s) => s.filter((x) => /^Sending/.test(x)).length)), "never two at once").toBe(1);
  expect(seen.some((s) => s.filter((x) => x === "Queued").length === 2)).toBe(true);
  expect(sha(await download(b, row(b, "large-3.bin")))).toBe(files[2]!.sha);
});

test("3.12 card buttons: download, copy, copy image", async ({ device }) => {
  const a = await device("A");
  await open(a);
  const png = makeFile("dot.png", PNG);
  await sendFiles(a, png.path);
  await sendText(a, "copy me");
  await sendText(a, "function f() {\n  return 42;\n}");
  expect(sha(await download(a, row(a, "dot.png")))).toBe(png.sha);
  for (const [text, want] of [["copy me", "copy me"], ["function f()", "function f() {\n  return 42;\n}"]] as const) {
    await row(a, text).getByRole("button", { name: "Copy", exact: true }).click();
    await expect(row(a, text).getByRole("button", { name: "Copied" }).locator(".lucide-check")).toBeVisible();
    expect(await a.page.evaluate(() => navigator.clipboard.readText())).toBe(want);
    await expect(row(a, text).getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  }
  await row(a, "dot.png").getByRole("button", { name: "Copy image" }).click();
  await expect(row(a, "dot.png").getByRole("button", { name: "Image copied" }).locator(".lucide-check")).toBeVisible();
  expect(await a.page.evaluate(async () => (await navigator.clipboard.read())[0]!.types)).toContain("image/png");
  await expect(row(a, "dot.png").getByRole("button", { name: "Copy image" })).toBeVisible();
});

test("3.13 a blocked clipboard shows a message for images", async ({ device }) => {
  const a = await device("A", { init: () => navigator.clipboard && (navigator.clipboard.write = () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError"))) });
  await open(a);
  await sendFiles(a, makeFile("dot.png", PNG).path);
  await row(a, "dot.png").getByRole("button", { name: "Copy image" }).click();
  await expect(toasts(a).filter({ hasText: "Couldn't copy the image" })).toBeVisible();
});

test("3.14 a blocked clipboard shows a message for text", async ({ device }) => {
  const a = await device("A", { init: () => navigator.clipboard && (navigator.clipboard.writeText = () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError"))) });
  await open(a);
  await sendText(a, "copy me");
  await row(a, "copy me").getByRole("button", { name: "Copy", exact: true }).click();
  await expect(toasts(a).filter({ hasText: /copy/i }), "a fallback message").toBeVisible({ timeout: 4000 });
});

test("3.15 Delete and Clear all: Undo restores, otherwise gone everywhere and from the cloud", async ({ device, server }) => {
  const a = await device("A", { keepCloud: true });
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  const f = makeFile("undo.bin", randomBytes(3000));
  await sendFiles(a, f.path);
  await sendText(a, "undo text");
  await expect(badge(row(a, "undo.bin"))).toHaveText("Saved · 24h");
  await expect(badge(row(b, "undo.bin"))).toHaveText("Saved on this device");
  const objects = server.bucket().length;

  await row(a, "undo.bin").getByRole("button", { name: /^Delete/ }).click();
  await expect(row(a, "undo.bin")).toHaveCount(0);
  await a.page.getByRole("button", { name: "Undo" }).click();
  await expect(row(a, "undo.bin")).toHaveCount(1);
  await a.page.getByRole("button", { name: "Clear all" }).click();
  await a.page.getByRole("button", { name: "Delete all" }).click();
  await expect(a.page.locator("li.item")).toHaveCount(0);
  await a.page.getByRole("button", { name: "Undo" }).click();
  await expect(a.page.locator("li.item")).toHaveCount(2);
  await sleep(6500);
  await expect(b.page.locator("li.item"), "undone deletes never reached B").toHaveCount(2);
  expect(sha(await download(a, row(a, "undo.bin")))).toBe(f.sha);

  await row(a, "undo.bin").getByRole("button", { name: /^Delete/ }).click();
  await expect(row(b, "undo.bin")).toHaveCount(0);
  await expect.poll(() => server.bucket().length, "bytes deleted from storage").toBe(objects - 1);
  await a.page.getByRole("button", { name: "Clear all" }).click();
  await a.page.getByRole("button", { name: "Delete all" }).click();
  await expect(b.page.locator("li.item")).toHaveCount(0);
  await expect.poll(async () => (await cloudRoom(server, await a.roomId())).items.length).toBe(0);
  await b.page.reload();
  await sleep(1500);
  await expect(b.page.locator("li.item")).toHaveCount(0);
});

for (const [size, viewport] of [["desktop", { width: 1280, height: 800 }], ["320 px", { width: 320, height: 640 }]] as const) {
  test(`3.16 filters, ${size}`, async ({ device }) => {
    const a = await device("A", { viewport });
    await open(a);
    await sendFiles(a, makeFile("one.bin", 10).path);
    await sendFiles(a, makeFile("two.bin", 11).path);
    await sendText(a, "plain text");
    await sendText(a, "https://example.com/x");
    const tab = (n: string) => a.page.getByRole("tab", { name: n });
    await tab("Files").click();
    await expect(a.page.locator("li.item")).toHaveCount(2);
    await expect(row(a, ".bin")).toHaveCount(2);
    await tab("Text / Code").click();
    await expect(a.page.locator("li.item")).toHaveCount(2);
    await expect(row(a, ".bin")).toHaveCount(0);
    await tab("All").click();
    await expect(a.page.locator("li.item")).toHaveCount(4);
    for (const n of ["All", "Files", "Text / Code"]) {
      const box = (await tab(n).boundingBox())!;
      expect(box.x >= 0 && box.x + box.width <= viewport.width, `${n} on screen`).toBe(true);
    }
  });
}

test("3.17 ten cloud files per room, the eleventh is stopped with a message", async ({ device }) => {
  const a = await device("A", { keepCloud: true });
  await open(a);
  await sendFiles(a, ...Array.from({ length: 10 }, (_, i) => makeFile(`slot-${i}.bin`, 100 + i).path));
  await expect(a.page.locator(".cloud-slots")).toHaveText("Cloud files: 10/10");
  await sendText(a, "texts don't use a slot");
  await expect(a.page.locator(".cloud-slots")).toHaveText("Cloud files: 10/10");
  await sendFiles(a, makeFile("eleventh.bin", 50).path);
  await expect(a.page.getByRole("alert")).toContainText("Cloud limit reached (10/10 files)");
  await expect(row(a, "eleventh.bin")).toHaveCount(0);
  await keepCloud(a, false);
  await sendFiles(a, makeFile("eleventh.bin", 50).path);
  await expect(row(a, "eleventh.bin")).toHaveCount(1);
});
