import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { devices } from "playwright/test";
import { badge, download, expect, keepCloud, makeFile, open, overflow, pair, PNG, ROOT, row, sendFiles, sha, test, type Device } from "./helpers";

const SHOTS = join(ROOT, "e2e/.results/screens");
const { defaultBrowserType: _, viewport: __, ...pixel } = devices["Pixel 5"]!;
const thumb = (d: Device, name: string) => row(d, name).locator(".item-thumb img");
const warning = (d: Device, name: string) => row(d, name).locator(".type-warning");
/** The preview is a decoded picture, not a broken one. */
const drawn = (d: Device, name: string) => expect.poll(() => thumb(d, name).evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>window.pwned = 1</script><circle cx="5" cy="5" r="4" fill="red"/></svg>');

test("7.1 images show a preview on both devices, and open full size", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  const png = makeFile("photo.png", PNG);
  await sendFiles(a, png.path);
  await sendFiles(a, makeFile("logo.svg", SVG).path);
  for (const d of [a, b]) {
    await drawn(d, "photo.png");
    await drawn(d, "logo.svg");
    await expect(row(d, "photo.png").locator(".file-type")).toHaveText("PNG image");
    await expect(warning(d, "photo.png")).toHaveCount(0);
  }
  const preview = b.page.getByRole("button", { name: "View photo.png" });
  const view = b.page.getByRole("dialog", { name: "photo.png" });
  for (const close of [() => b.page.keyboard.press("Escape"), () => view.getByRole("button", { name: "Close" }).click(), () => b.page.mouse.click(20, 400)]) {
    await preview.click();
    await expect.poll(() => view.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(240);
    await view.locator("img").click(); // on the picture itself: stays open
    await expect(view).toBeVisible();
    await close();
    await expect(view).toHaveCount(0);
  }
  await expect(preview).toBeFocused();
  await b.page.reload();
  await drawn(b, "photo.png");
  expect(sha(await download(b, row(b, "photo.png")))).toBe(png.sha);
  // Deleted elsewhere while it is open: the picture goes away too.
  await preview.click();
  await expect(view).toBeVisible();
  await row(a, "photo.png").getByRole("button", { name: "Delete from all devices and the cloud" }).click();
  await expect(view).toHaveCount(0, { timeout: 20_000 });
  expect(await b.page.evaluate(() => "pwned" in window)).toBe(false);
});

test("7.2 a file with the wrong extension gets a note on both devices and still downloads", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await sendFiles(a, makeFile("scan.pdf", PNG).path);
  const page = makeFile("report.pdf", Buffer.from("<!doctype html><title>Sign in</title>"));
  await sendFiles(a, page.path);
  await sendFiles(a, makeFile("broken.png", 5000).path);
  await sendFiles(a, makeFile("fine.pdf", Buffer.from("%PDF-1.4\n%%EOF")).path);
  await sendFiles(a, makeFile("notes.xyz", Buffer.from("plain words")).path);
  for (const d of [a, b]) {
    await expect(warning(d, "scan.pdf")).toHaveText("Named .pdf, but it looks like a PNG image");
    await drawn(d, "scan.pdf");
    await expect(warning(d, "report.pdf")).toHaveText("Named .pdf, but it looks like an HTML page");
    await expect(warning(d, "broken.png")).toHaveText("Named .png, but it doesn't look like a PNG image");
    await expect(thumb(d, "broken.png")).toHaveCount(0);
    await expect(row(d, "fine.pdf").locator(".file-type")).toHaveText("PDF document");
    await expect(warning(d, "fine.pdf")).toHaveCount(0);
    await expect(warning(d, "notes.xyz")).toHaveCount(0);
  }
  expect(sha(await download(b, row(b, "report.pdf")))).toBe(page.sha);
});

for (const width of [320, 390, 1280]) {
  test(`7.3 previews and notes fit at ${width} px`, async ({ device }) => {
    mkdirSync(SHOTS, { recursive: true });
    const phone = width < 1000;
    const a = await device("A", { ...(phone ? pixel : { deviceScaleFactor: 2 }), viewport: { width, height: 800 } });
    await open(a);
    await keepCloud(a, true);
    await sendFiles(a, makeFile("setup-notes.txt", Buffer.from("hello")).path);
    await sendFiles(a, makeFile("invoice-december-2026-final-version.pdf", Buffer.concat([Buffer.from("MZ\x90\0\x03\0\0\0", "latin1"), Buffer.alloc(900)])).path);
    await sendFiles(a, makeFile("scan.pdf", Buffer.concat([PNG, Buffer.from("x")])).path);
    await sendFiles(a, makeFile("a-picture-with-a-rather-long-name-for-a-phone-screen.png", PNG).path);
    await drawn(a, "a-picture");
    await drawn(a, "scan.pdf");
    await expect(warning(a, "invoice")).toContainText("Windows program");
    for (const n of ["a-picture", "scan.pdf", "invoice", "setup-notes"]) await expect(badge(row(a, n))).toHaveText("Saved · 24h");
    await a.page.screenshot({ path: join(SHOTS, `${width}-previews.png`), fullPage: true });
    expect.soft(await overflow(a), "inbox").toEqual([]);
    await a.page.getByRole("button", { name: /^View a-picture/ }).click();
    await a.page.waitForTimeout(250);
    await a.page.screenshot({ path: join(SHOTS, `${width}-preview-open.png`) });
    expect.soft(await overflow(a), "open picture").toEqual([]);
  });
}
