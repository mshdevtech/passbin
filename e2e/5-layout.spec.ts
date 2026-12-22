import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { devices } from "playwright/test";
import { closeMenu, closeModal, expect, keepCloud, makeFile, open, openMenu, overflow, pair, PNG, ROOT, row, sendFiles, sendText, showCode, sleep, test } from "./helpers";

const SHOTS = join(ROOT, "e2e/.results/screens");
const { defaultBrowserType: _, viewport: __, ...pixel } = devices["Pixel 5"]!;

for (const width of [320, 390, 1280]) {
  test(`5.1 no sideways overflow at ${width} px`, async ({ device }) => {
    mkdirSync(SHOTS, { recursive: true });
    const phone = width < 1000;
    const a = await device("A", { ...(phone ? pixel : { deviceScaleFactor: 2 }), viewport: { width, height: phone ? 700 : 800 } });
    const b = await device("B");
    const c = await device("C");
    const check = async (state: string) => {
      await a.page.waitForTimeout(250);
      await a.page.screenshot({ path: join(SHOTS, `${width}-${state}.png`) });
      expect.soft(await overflow(a), state).toEqual([]);
    };
    for (const d of [a, b, c]) await open(d);
    await check("1-solo");
    await showCode(a);
    await check("2-add-device");
    await a.page.getByRole("button", { name: "Join an existing room instead" }).click();
    await check("3-join");
    await closeModal(a);
    await pair(a, b);
    await pair(a, c, 3);
    await keepCloud(a, true);
    await check("4-three-devices");
    await sendFiles(a, makeFile("a-really-long-file-name-without-any-spaces-that-goes-on-and-on-and-on-and-on-2026-12-22-final-v2.tar.gz", 700).path);
    await sendText(a, `https://example.com/${"longsegment".repeat(20)}?token=${"y".repeat(120)}`);
    await sendText(a, `const veryLongLine = "${"z".repeat(300)}";\nfunction f() { return 1; }`);
    await sendText(a, "w".repeat(300));
    await sendFiles(a, makeFile("a-picture-with-a-rather-long-name-for-a-phone-screen.png", PNG).path);
    await expect(row(a, "a-picture").locator(".item-actions .act")).toHaveCount(3);
    await expect(row(a, "a-picture").locator(".badge")).toHaveText("Saved · 24h");
    await check("5-inbox");
    await a.page.locator(".destruct-btn").click();
    await check("6-auto-destruct");
    await a.page.getByRole("menuitemradio", { name: "1 hour" }).click();
    await expect(a.page.locator(".destruct-time")).toBeVisible();
    await check("7-timer-running");
    await openMenu(a);
    await check("8-menu");
    await a.page.getByRole("button", { name: "Room encryption check" }).click();
    await check("9-room-popover");
    await a.page.keyboard.press("Escape");
    for (const [i, btn] of (await a.page.getByRole("button", { name: /^Direct link check with/ }).all()).entries()) {
      await btn.click();
      await expect(a.page.locator(".emoji-check-pop")).toBeVisible();
      await check(`10-link-popover-${i + 1}`);
      await a.page.keyboard.press("Escape");
    }
    await closeMenu(a);
    await a.page.getByRole("button", { name: "Clear all" }).click();
    await check("11-clear-all");
  });
}

test("5.2 header fits phone widths with the timer on and a device offline", async ({ device }) => {
  mkdirSync(SHOTS, { recursive: true });
  const a = await device("A", { ...pixel, viewport: { width: 390, height: 700 } });
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  await pair(a, b);
  await pair(a, c, 3);
  await a.page.locator(".destruct-btn").click();
  await a.page.getByRole("menuitemradio", { name: "30 min" }).click();
  await c.page.close();
  await sleep(31_000); // the header keeps counting a device as online for 30 s
  await expect(a.page.locator(".device-badge-text")).toHaveText("2 of 3 online");
  for (const width of [320, 360, 375, 390, 393, 412, 430]) {
    await a.page.setViewportSize({ width, height: 700 });
    await a.page.waitForTimeout(150);
    await a.page.screenshot({ path: join(SHOTS, `${width}-header-timer-offline.png`) });
    expect.soft(await overflow(a), `${width} px`).toEqual([]);
  }
  for (let width = 320; width <= 760; width += 2) {
    await a.page.setViewportSize({ width, height: 700 });
    expect.soft(await overflow(a), `${width} px`).toEqual([]);
  }
});
