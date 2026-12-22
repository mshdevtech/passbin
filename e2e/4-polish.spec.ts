import QRCode from "qrcode";
import { devices } from "playwright/test";
import {
  badge, closeModal, cloudRoom, expect, inviteLink, keepCloud, linked, makeFile, MB, modal, open, openJoin, openMenu, overflow, pair, pairSlot, row, sendFiles, sendText,
  showCode, sleep, storedBlobs, storedItems, test, toasts, type Device, type Server,
} from "./helpers";

const { defaultBrowserType: _, ...pixel } = devices["Pixel 5"]!;

/** Move the room's timer to `ms` from now: the same call the app makes, with a time its menu doesn't offer. */
const hurry = async (server: Server, d: Device, ms: number) => {
  const res = await fetch(`${server.url}/api/room`, { method: "POST", headers: { "X-Room-Id": await d.roomId(), "Content-Type": "application/json" }, body: JSON.stringify({ destructAt: Date.now() + ms, by: await d.page.evaluate(() => JSON.parse(localStorage.getItem("passbin:device")!)) }) });
  expect((await res.json()).destructAt).toBeTruthy();
};

test("4.1 auto-destruct: set by the host, shown everywhere, wipes every device and the cloud", async ({ device, server }) => {
  const a = await device("A", { keepCloud: true });
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  const objects = server.bucket().length;
  await sendFiles(a, makeFile("timed.bin", 5000).path);
  await sendText(a, "timed text");
  await expect(badge(row(a, "timed.bin"))).toHaveText("Saved · 24h");
  await expect(badge(row(b, "timed.bin"))).toHaveText("Saved on this device");
  expect(server.bucket().length).toBe(objects + 1);
  await expect(a.page.locator(".destruct-label")).toHaveText("Auto-destruct");
  await a.page.locator(".destruct-btn").click();
  const pop = a.page.locator(".destruct-pop");
  await expect(pop).toContainText("Auto-destruct room");
  await expect(pop).toContainText("When the timer ends");
  await pop.getByRole("menuitemradio", { name: "10 min" }).click();
  for (const d of [a, b]) {
    await expect(d.page.locator(".destruct-time")).toHaveText(/^(10:00|09:\d\d)$/);
    expect(await d.page.locator("body").innerText()).not.toMatch(/at 00:00/i);
  }
  await b.page.locator(".destruct-btn").click();
  await expect(b.page.locator(".destruct-pop")).toContainText("Only the host can change it");
  await expect(b.page.getByRole("menuitemradio")).toHaveCount(0);
  await b.page.keyboard.press("Escape");
  const room = await a.roomId();
  await hurry(server, a, 8000);
  await a.page.reload(); // both pick the new time up from the room's cloud copy
  await b.page.reload();
  await expect(a.page.locator(".destruct-time")).toHaveText(/^00:0\d$/);
  for (const d of [a, b]) {
    await expect(toasts(d).filter({ hasText: "The auto-destruct timer ended" })).toBeVisible();
    await expect(d.page.locator("li.item")).toHaveCount(0);
    await expect(d.page.locator(".device-badge-text")).toHaveText("Only this device");
    expect(await d.roomId()).not.toBe(room);
    await expect.poll(() => storedItems(d)).toEqual([]);
    await expect.poll(() => storedBlobs(d)).toEqual([]);
  }
  await expect.poll(() => server.bucket().length, "bytes deleted from storage").toBe(objects);
  expect((await cloudRoom(server, room)).items).toEqual([]);
});

test("4.2 auto-destruct with every tab closed: the server deletes the bytes by itself", async ({ device, server }) => {
  const a = await device("A", { keepCloud: true });
  await open(a);
  const objects = server.bucket().length;
  await sendFiles(a, makeFile("alone.bin", 5000).path);
  await expect(badge(row(a, "alone.bin"))).toHaveText("Saved · 24h");
  expect(server.bucket().length).toBe(objects + 1);
  await hurry(server, a, 5000);
  await a.page.close();
  await expect.poll(() => server.bucket().length, { timeout: 20_000 }).toBe(objects); // no request in between
  a.page = await a.ctx.newPage();
  await open(a);
  await expect(a.page.locator("li.item"), "this device's own copy goes when it's back").toHaveCount(0);
});

// ---- scanner ----------------------------------------------------------------------------------

/** Replace the camera with a canvas showing `window.__qr` (a data URL), and count tracks. */
const fakeCamera = () => {
  const w = window as any;
  w.__tracks = [];
  if (!navigator.mediaDevices) return;
  navigator.mediaDevices.getUserMedia = async () => {
    const c = document.createElement("canvas");
    c.width = c.height = 480;
    const ctx = c.getContext("2d")!;
    let img: HTMLImageElement | null = null;
    let src = "";
    const paint = () => {
      if (w.__qr && src !== w.__qr) {
        img = new Image();
        img.src = src = w.__qr;
      }
      ctx.fillStyle = "#ccc";
      ctx.fillRect(0, 0, 480, 480);
      if (img?.complete) ctx.drawImage(img, 60, 60, 360, 360);
    };
    paint();
    setInterval(paint, 60);
    const s = c.captureStream(15);
    w.__tracks.push(...s.getTracks());
    return s;
  };
};
const tracks = (d: Device) => d.page.evaluate(() => ((window as any).__tracks as MediaStreamTrack[]).map((t) => t.readyState));

test("4.3 scanner: camera only on Join, scans an invite, and always lets the camera go", async ({ device }) => {
  const a = await device("A");
  const b = await device("B-android", { ...pixel, init: fakeCamera });
  await open(a);
  await open(b);
  await b.page.getByRole("button", { name: "Add device", exact: true }).click();
  await expect(b.page.locator("button.code")).toBeVisible();
  await sleep(500);
  expect(await tracks(b), "no camera on the first view").toEqual([]);
  await modal(b).getByRole("button", { name: "Join an existing room instead" }).click();
  await expect.poll(() => tracks(b)).toEqual(["live"]);
  await expect(modal(b).getByLabel("6-digit code or join link")).toBeVisible();
  await modal(b).getByRole("button", { name: "Show my code instead" }).click();
  await expect.poll(() => tracks(b), "switching back").toEqual(["ended"]);
  await modal(b).getByRole("button", { name: "Join an existing room instead" }).click();
  await expect.poll(() => tracks(b)).toEqual(["ended", "live"]);
  await closeModal(b);
  await expect.poll(() => tracks(b), "closing").toEqual(["ended", "ended"]);
  await openJoin(b);
  await expect.poll(async () => (await tracks(b)).at(-1)).toBe("live");
  // Not a PassBin code: keeps scanning, goes nowhere.
  const show = async (text: string) => {
    const url = await QRCode.toDataURL(text, { margin: 2, width: 360 });
    await b.page.evaluate((u) => ((window as any).__qr = u), url);
  };
  const before = b.page.url();
  await show("https://example.com/phish");
  await expect(modal(b)).toContainText(/isn't a PassBin|not a PassBin/i);
  await show("javascript:alert(1)");
  await sleep(800);
  expect(b.page.url()).toBe(before);
  expect((await tracks(b)).at(-1)).toBe("live");
  const link = await inviteLink(a);
  await pairSlot();
  await show(`https://passbin.example${link}`);
  await expect(modal(b)).toBeHidden();
  await expect.poll(async () => new Set(await tracks(b)).size === 1 && (await tracks(b))[0], "after a scan").toBe("ended");
  await closeModal(a);
  await linked(b, 2);
});

for (const [what, name, message] of [["blocked", "NotAllowedError", "Camera access is blocked"], ["missing", "NotFoundError", "Camera unavailable"]] as const) {
  test(`4.4 scanner with the camera ${what}: calm note, retry, and both ways to type`, async ({ device }) => {
    const a = await device("A");
    const b = await device("B-android", pixel);
    await b.ctx.addInitScript((name) => {
      (window as any).__asked = 0;
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = () => ((window as any).__asked++, Promise.reject(new DOMException("no", name)));
    }, name);
    await open(a);
    await open(b);
    await openJoin(b);
    await expect(modal(b)).toContainText(message);
    await modal(b).getByRole("button", { name: /Retry camera/ }).click();
    await expect.poll(() => b.page.evaluate(() => (window as any).__asked)).toBe(2);
    await expect(modal(b)).toContainText(message);
    const input = modal(b).getByLabel("6-digit code or join link");
    await input.pressSequentially("12a34 5678");
    await expect(input).toHaveValue("123456");
    await input.fill("");
    const link = await inviteLink(a);
    await b.page.evaluate((t) => navigator.clipboard.writeText(t), `https://passbin.example${link}`);
    await input.focus();
    await b.page.keyboard.press("ControlOrMeta+V");
    await expect(input).toHaveValue(link.slice(6, 12));
    await pairSlot();
    await modal(b).getByRole("button", { name: "Join", exact: true }).click();
    await closeModal(a);
    await linked(b, 2);
  });
}

// ---- during transfers -------------------------------------------------------------------------

const HINT = "Keep this screen open until the transfer finishes";
const wakeLockSpy = () => {
  const w = window as any;
  w.__locks = { taken: 0, held: 0 };
  Object.defineProperty(navigator, "wakeLock", {
    configurable: true,
    value: {
      request: async () => {
        w.__locks.taken++;
        w.__locks.held++;
        const s = new EventTarget() as any;
        s.release = async () => void w.__locks.held--;
        return s;
      },
    },
  });
};

test("4.5 wake lock and hint during a transfer; the logo asks before reloading", async ({ device }) => {
  const a = await device("A", { init: wakeLockSpy });
  const b = await device("B-android", { ...pixel, init: wakeLockSpy });
  await open(a);
  await open(b);
  await pair(a, b);
  const locks = (d: Device) => d.page.evaluate(() => (window as any).__locks);
  await expect(a.page.getByText(HINT)).toHaveCount(0);
  await sendFiles(a, makeFile("long.bin", 300 * MB).path);
  for (const d of [a, b]) {
    await expect(d.page.getByText(HINT)).toBeVisible();
    await expect.poll(async () => (await locks(d)).held).toBe(1);
  }
  let loads = 0;
  a.page.on("load", () => loads++);
  await a.page.locator(".logo").click();
  await expect(toasts(a).filter({ hasText: "A transfer is still running" })).toBeVisible();
  await expect(a.page.getByRole("button", { name: "Reload anyway" })).toBeVisible();
  expect(loads).toBe(0);
  await expect(badge(row(b, "long.bin"))).toHaveText("Saved on this device", { timeout: 60_000 });
  await expect(badge(row(a, "long.bin"))).toHaveText(/^Delivered to /);
  for (const d of [a, b]) {
    await expect(d.page.getByText(HINT)).toHaveCount(0);
    await expect.poll(async () => (await locks(d)).held).toBe(0);
  }
  await Promise.all([a.page.waitForEvent("load"), a.page.locator(".logo").click()]);
  await expect(row(a, "long.bin"), "idle reload keeps the inbox").toBeVisible();
});

test("4.6 no wake lock API: transfers still work, silently", async ({ device }) => {
  const a = await device("A", { init: () => void Reflect.deleteProperty(Navigator.prototype, "wakeLock") });
  const b = await device("B", { init: () => void Reflect.deleteProperty(Navigator.prototype, "wakeLock") });
  await open(a);
  await open(b);
  expect(await a.page.evaluate(() => "wakeLock" in navigator)).toBe(false);
  await pair(a, b);
  await sendFiles(a, makeFile("quiet.bin", 80 * MB).path);
  await expect(a.page.getByText(HINT)).toBeVisible();
  await expect(badge(row(b, "quiet.bin"))).toHaveText("Saved on this device", { timeout: 40_000 });
  await expect(a.page.getByText(HINT)).toHaveCount(0);
});

// ---- toasts, wording --------------------------------------------------------------------------

test("4.7 rapid toasts each close on their own, and by hand", async ({ device }) => {
  const a = await device("A");
  await open(a);
  for (const t of ["one", "two", "three"]) await sendText(a, t);
  const again = async () => {
    for (const t of ["one", "two", "three"]) await sendText(a, t); // each repeat shows its own toast
  };
  await again();
  await expect(toasts(a)).toHaveCount(3);
  await toasts(a).filter({ hasText: '"two"' }).getByRole("button", { name: "Dismiss" }).click();
  await expect(toasts(a)).toHaveCount(2);
  await expect(toasts(a).filter({ hasText: '"two"' })).toHaveCount(0);
  await a.page.mouse.move(5, 400);
  await expect(toasts(a)).toHaveCount(0, { timeout: 6000 });
  await again();
  await sleep(2000);
  await sendText(a, "one"); // a newer toast doesn't extend the others
  await expect(toasts(a).filter({ hasText: '"three"' })).toHaveCount(0, { timeout: 3500 });
  await expect(toasts(a).filter({ hasText: '"one"' })).toHaveCount(1);
  await expect(toasts(a)).toHaveCount(0, { timeout: 6000 });
});

test("4.8 four quick deletes: each can still be undone", async ({ device }) => {
  const a = await device("A");
  await open(a);
  for (const t of ["del-1", "del-2", "del-3", "del-4"]) await sendText(a, t);
  for (const t of ["del-1", "del-2", "del-3", "del-4"]) await row(a, t).getByRole("button", { name: /^Delete/ }).click();
  await expect(a.page.getByRole("button", { name: "Undo" })).toHaveCount(4, { timeout: 2000 });
});

test("4.9 sizes, cloud counter and solo badge", async ({ device }) => {
  const a = await device("A");
  await open(a);
  await sendFiles(a, makeFile("tiny.bin", 37).path);
  await sendFiles(a, makeFile("edge.bin", 1023).path);
  await sendFiles(a, makeFile("kilo.bin", 1536).path);
  await expect(row(a, "tiny.bin").locator(".size")).toHaveText("37 B");
  await expect(row(a, "edge.bin").locator(".size")).toHaveText("1023 B");
  await expect(row(a, "kilo.bin").locator(".size")).toHaveText("1.5 KB");
  await expect(badge(row(a, "tiny.bin"))).toHaveText("P2P only · Waiting for a device");
  await expect(badge(row(a, "tiny.bin"))).toHaveClass(/p2p/); // neutral, not the warning colour
  await keepCloud(a, true);
  await expect(a.page.locator(".cloud-slots")).toHaveText("Cloud files: 0/10");
});

test("4.10 touch wording on phones, mouse wording on desktops", async ({ device }) => {
  const a = await device("A");
  const m = await device("M-android", pixel);
  await open(a);
  await open(m);
  await expect(a.page.locator(".dropzone")).toContainText("Drop files here");
  await expect(m.page.locator(".dropzone")).toContainText("Tap to choose files");
  await expect(m.page.locator(".send")).not.toContainText(/drop files here|ctrl\+v|⌘v|enter to send/i);
  await pair(a, m);
  await expect(m.page.locator(".send")).not.toContainText(/drop files here|ctrl\+v|⌘v|enter to send/i);
});

test("4.11 a very long link wraps inside its card", async ({ device }) => {
  const a = await device("A", { viewport: { width: 320, height: 640 } });
  await open(a);
  await sendText(a, `https://example.com/${"averylongpathsegmentwithoutbreaks".repeat(8)}?q=${"x".repeat(200)}`);
  await expect(a.page.locator("a.item-title")).toBeVisible();
  expect(await overflow(a)).toEqual([]);
});
