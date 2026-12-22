import { devices } from "playwright/test";
import { closeMenu, expect, open, openMenu, pair, test, type Device } from "./helpers";

const roomEmoji = async (d: Device) => {
  await openMenu(d);
  await d.page.getByRole("button", { name: "Room encryption check" }).click();
  const t = await d.page.locator(".menu-room-check .emoji-check-emoji").innerText();
  await d.page.keyboard.press("Escape");
  return t;
};
const linkEmoji = async (d: Device, other: string) => {
  await openMenu(d);
  await d.page.getByRole("button", { name: `Direct link check with ${other}` }).click();
  const t = await d.page.locator(".menu-devices .emoji-check-emoji").innerText();
  await d.page.keyboard.press("Escape");
  return t;
};

test("2.1 room and link emoji, round-trip times, and no pairing nags", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  const { defaultBrowserType: _, ...pixel } = devices["Pixel 5"];
  const c = await device("C-android", pixel);
  for (const d of [a, b, c]) await open(d);
  await pair(a, b);
  await pair(a, c, 3);
  for (const d of [a, b, c]) {
    const text = await d.page.locator("body").innerText();
    expect(text).not.toMatch(/unverified|confirm.*emoji|do the emoji match/i);
    await expect(d.page.locator(".emoji-check, .emoji-check-emoji"), "no emoji outside the menu").toHaveCount(0);
  }
  const rooms = [await roomEmoji(a), await roomEmoji(b), await roomEmoji(c)];
  expect(rooms[0]!.split(" ")).toHaveLength(5);
  expect(new Set(rooms).size, rooms.join(" | ")).toBe(1);
  const [na, nb, nc] = [await a.name(), await b.name(), await c.name()];
  const ab = await linkEmoji(a, nb);
  const ac = await linkEmoji(a, nc);
  const bc = await linkEmoji(b, nc);
  expect(await linkEmoji(b, na)).toBe(ab);
  expect(await linkEmoji(c, na)).toBe(ac);
  expect(await linkEmoji(c, nb)).toBe(bc);
  expect(new Set([ab, ac, bc, rooms[0]]).size).toBe(4);
  for (const d of [a, b, c]) {
    await openMenu(d);
    await expect(d.page.locator(".rtt")).toHaveText([/^\d+ ms$/, /^\d+ ms$/]);
  }
});

test("2.2 popovers open on click or tap only, and close on outside tap and Esc", async ({ device }) => {
  const a = await device("A");
  const { defaultBrowserType: _, ...pixel } = devices["Pixel 5"];
  const m = await device("M-android", pixel);
  await open(a);
  await open(m);
  await pair(a, m);
  for (const d of [a, m]) {
    const touch = d === m;
    await openMenu(d);
    const pop = d.page.locator(".emoji-check-pop");
    for (const btn of [d.page.getByRole("button", { name: "Room encryption check" }), d.page.getByRole("button", { name: /^Direct link check with/ })]) {
      const press = () => (touch ? btn.tap() : btn.click());
      if (!touch) {
        await btn.hover();
        await d.page.waitForTimeout(500);
        await expect(pop, "hover alone doesn't open it").toHaveCount(0);
      }
      await press();
      await expect(pop).toBeVisible();
      await d.page.keyboard.press("Escape");
      await expect(pop).toHaveCount(0);
      await expect(d.page.locator(".menu"), "Esc closes the popover first").toBeVisible();
      await press();
      await expect(pop).toBeVisible();
      if (touch) {
        // Inside the menu but outside the popover (it covers the rows right below its button).
        await d.page.locator((await btn.innerText()) ? ".menu-note" : ".menu .menu-label").tap();
      } else {
        const box = (await d.page.locator(".menu").boundingBox())!; // the menu's bottom padding
        await d.page.mouse.click(box.x + box.width / 2, box.y + box.height - 3);
      }
      await expect(pop, "outside tap").toHaveCount(0);
    }
    await closeMenu(d);
  }
});
