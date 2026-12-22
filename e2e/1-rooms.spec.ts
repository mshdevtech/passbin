import {
  badge, closeMenu, closeModal, cloudRoom, countAttempts, download, expect, inviteLink, linked, makeFile, modal, newDevice, newRoom, open, openJoin, openMenu,
  pair, pairSlot, quietMinute, rawSocket, row, sendFiles, sendText, sha, showCode, sleep, storedItems, test, toasts,
} from "./helpers";

const joinWith = async (d: Parameters<typeof modal>[0], value: string) => {
  await modal(d).getByLabel("6-digit code or join link").fill(value);
  await modal(d).getByRole("button", { name: "Join", exact: true }).click();
};

test("1.1 two fresh browsers on one network get two isolated rooms", async ({ device, server }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  expect(await a.roomId()).not.toBe(await b.roomId());
  await sendText(a, "only in room A");
  await sendText(b, "only in room B");
  await sleep(3000);
  for (const [d, own, other] of [[a, "only in room A", "only in room B"], [b, "only in room B", "only in room A"]] as const) {
    await expect(d.page.locator(".device-badge-text")).toHaveText("Only this device");
    await expect(row(d, own)).toHaveCount(1);
    await expect(row(d, other)).toHaveCount(0);
  }
});

test("1.2 pairing with the 6-digit code", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await sendText(a, "history from before pairing");
  await pair(a, b);
  expect(await b.roomId()).toBe(await a.roomId());
  await expect(row(b, "history from before pairing")).toBeVisible();
});

test("1.3 pairing with the full invite link: opened, and pasted into Join", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  const c = await device("C");
  await open(a);
  const link = await inviteLink(a);
  expect(link).toMatch(/^\/join\/\d{6}#k=[0-9a-f]{8}\.[\w-]{43}$/);
  await pairSlot();
  await b.page.goto(link);
  await closeModal(a);
  await linked(b, 2);
  expect(new URL(b.page.url()).pathname + new URL(b.page.url()).hash).toBe("/"); // code and key gone from the address bar
  await open(c);
  const link2 = await inviteLink(a);
  await openJoin(c);
  await pairSlot();
  // A real paste, not fill(): inputMode/filters must not break it.
  await c.page.evaluate((t) => navigator.clipboard.writeText(t), `https://passbin.example${link2}`);
  await modal(c).getByLabel("6-digit code or join link").focus();
  await c.page.keyboard.press("ControlOrMeta+V");
  await expect(modal(c).getByLabel("6-digit code or join link")).toHaveValue(/^\d{6}$/);
  await modal(c).getByRole("button", { name: "Join", exact: true }).click();
  await closeModal(a);
  await linked(c, 3);
});

test("1.4 wrong code, and a code used twice", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  const code = await showCode(a);
  await openJoin(c);
  await pairSlot();
  await joinWith(c, code === "000000" ? "000001" : "000000");
  await expect(modal(c).locator(".error")).toHaveText("Code is wrong or expired");
  await openJoin(b);
  await pairSlot();
  await joinWith(b, code);
  await expect(modal(b)).toBeHidden();
  await expect(a.page.locator("button.code")).not.toHaveText(`${code.slice(0, 3)} ${code.slice(3)}`); // a fresh one is shown
  await pairSlot();
  await joinWith(c, code);
  await expect(modal(c).locator(".error")).toHaveText("Code is wrong or expired");
  await closeModal(c);
  await expect(c.page.locator(".device-badge-text")).toHaveText("Only this device");
});

test("1.5 a code older than 5 minutes is refused @slow", async ({ device }) => {
  test.setTimeout(420_000);
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  const code = await showCode(a);
  await sleep(303_000);
  const now = (await a.page.locator("button.code").innerText()).replace(/\D/g, "");
  expect(now, "the host's dialog replaced the expired code").not.toBe(code);
  await openJoin(b);
  await pairSlot();
  await joinWith(b, code);
  await expect(modal(b).locator(".error")).toHaveText("Code is wrong or expired");
});

test("1.6 rate limit: 10 guesses a minute, then even the right code waits @slow", async ({ device }) => {
  test.setTimeout(240_000);
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  const code = await showCode(a);
  await openJoin(b);
  await quietMinute();
  const wrong = Array.from({ length: 11 }, (_, i) => String(i).padStart(6, "0")).filter((c) => c !== code).slice(0, 10);
  countAttempts(11);
  for (const w of wrong) {
    await joinWith(b, w);
    await expect(modal(b).locator(".error")).toHaveText("Code is wrong or expired");
  }
  await joinWith(b, code);
  await expect(modal(b).locator(".error")).toHaveText("Too many attempts, wait a minute");
  await expect(modal(b)).toBeVisible();
  await quietMinute();
  countAttempts(1);
  await joinWith(b, code);
  await expect(modal(b)).toBeHidden();
  await closeModal(a);
  await linked(b, 2);
});

test("1.7 switching rooms never mixes inboxes; re-pairing brings the history back", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  await sendText(a, "A-text");
  await sendText(c, "C-text");
  const f = makeFile("a-file.bin", 5000);
  await sendFiles(a, f.path);
  await pair(a, b);
  await sendText(b, "B-in-A");
  await expect(badge(row(b, "a-file.bin"))).toHaveText("Saved on this device");
  await expect(b.page.locator("li.item")).toHaveCount(3);
  const roomA = await a.roomId();

  await pair(c, b);
  await expect(b.page.locator("li.item")).toHaveCount(1);
  await expect(row(b, "C-text")).toBeVisible();
  await sleep(2500);
  await expect(b.page.locator("li.item"), "B shows room C only").toHaveCount(1);
  await expect(c.page.locator("li.item"), "nothing of room A reached C").toHaveCount(1);
  await expect(a.page.locator(".device-badge-text")).toHaveText("Only this device");
  await expect(a.page.locator("li.item")).toHaveCount(3);
  await sendText(b, "B-in-C");
  await expect(row(c, "B-in-C")).toBeVisible();
  await expect(row(a, "B-in-C")).toHaveCount(0);

  await pair(a, b);
  expect(await b.roomId()).toBe(roomA);
  await expect(b.page.locator("li.item")).toHaveCount(3);
  await expect(row(b, "C-text")).toHaveCount(0);
  await expect(row(a, "C-text")).toHaveCount(0);
  expect(sha(await download(b, row(b, "a-file.bin")))).toBe(f.sha);
  await b.page.reload();
  await expect(b.page.locator("li.item"), "same after a reload").toHaveCount(3);
});

test("1.8 host and guest menus show the right actions", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await openMenu(a);
  await openMenu(b);
  const [ma, mb] = [a.page.locator(".menu"), b.page.locator(".menu")];
  await expect(ma).toContainText("You (Host)");
  await expect(ma.locator(".menu-remove")).toHaveCount(1);
  await expect(ma).toContainText("Leave this room");
  await expect(ma).toContainText("Disconnect all devices");
  await expect(ma).toContainText("Destroy & clear all");
  await expect(a.page.locator(".destruct-btn")).toBeVisible();
  await expect(mb.locator(".host-tag")).toHaveText("Host");
  await expect(mb.getByRole("menuitem")).toHaveCount(1);
  await expect(mb.getByRole("menuitem")).toContainText("Leave this room");
  await expect(mb.locator(".menu-remove")).toHaveCount(0);
  await expect(b.page.locator(".destruct-btn")).toHaveCount(0);
});

test("1.9 Leave removes only that device; the others keep their inbox", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  await pair(a, b);
  await pair(a, c, 3);
  await sendText(a, "stays with A and C");
  await expect(row(b, "stays with A and C")).toBeVisible();
  await expect(row(c, "stays with A and C")).toBeVisible();
  await openMenu(b);
  await b.page.getByRole("menuitem", { name: /Leave this room/ }).click();
  await b.page.getByRole("button", { name: "Leave", exact: true }).click();
  await expect(b.page.locator(".device-badge-text")).toHaveText("Only this device");
  await expect(b.page.locator("li.item")).toHaveCount(0);
  expect(await storedItems(b)).toEqual([]);
  await linked(a, 2);
  await linked(c, 2);
  await expect(row(a, "stays with A and C")).toBeVisible();
  await sendText(a, "after B left");
  await expect(row(c, "after B left")).toBeVisible();
  await expect(b.page.locator("li.item")).toHaveCount(0);
});

test("1.10 the host removes one device", async ({ device }) => {
  const a = await device("A");
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  await pair(a, b);
  await pair(a, c, 3);
  await sendText(a, "room item");
  await expect(row(b, "room item")).toBeVisible();
  await openMenu(a);
  await a.page.getByRole("button", { name: `Remove ${await b.name()}` }).click();
  await a.page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(toasts(b).filter({ hasText: "removed from the room by its host" })).toBeVisible();
  await expect(b.page.locator("li.item")).toHaveCount(0);
  await linked(a, 2);
  await linked(c, 2);
  await expect(row(c, "room item")).toBeVisible();
});

test("1.11 Destroy & clear all resets every device and names who did it", async ({ device, server }) => {
  const a = await device("A", { keepCloud: true });
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  await pair(a, b);
  await pair(a, c, 3);
  await sendText(a, "doomed text");
  await sendFiles(a, makeFile("doomed.bin", 9000).path);
  await expect(badge(row(a, "doomed.bin"))).toHaveText("Saved · 24h");
  await expect(row(c, "doomed.bin")).toBeVisible();
  const before = server.bucket().length;
  const room = await a.roomId();
  const name = await a.name();
  await openMenu(a);
  await a.page.getByRole("menuitem", { name: /Destroy/ }).click();
  await a.page.getByRole("button", { name: "Destroy", exact: true }).click();
  await expect(toasts(b).filter({ hasText: `${name} destroyed the room` })).toBeVisible();
  await expect(toasts(c).filter({ hasText: `${name} destroyed the room` })).toBeVisible();
  await expect(toasts(a).filter({ hasText: "You destroyed the room" })).toBeVisible();
  for (const d of [a, b, c]) {
    await expect(d.page.locator("li.item")).toHaveCount(0);
    await expect(d.page.locator(".device-badge-text")).toHaveText("Only this device");
    expect(await d.roomId()).not.toBe(room);
    await expect.poll(() => storedItems(d)).toEqual([]);
  }
  expect((await cloudRoom(server, room)).items).toEqual([]);
  await expect.poll(() => server.bucket().length).toBeLessThan(before);
});

test("1.12 the server refuses kick, disconnect-all and destroy from a guest", async ({ server }) => {
  const room = newRoom();
  const host = await rawSocket(server, room, newDevice("Host"));
  const guestDev = newDevice("Guest");
  const guest = await rawSocket(server, room, guestDev);
  const hostId = (await guest.next("peers")).members.find((m: any) => m.host).deviceId;
  expect(hostId).not.toBe(guestDev.deviceId);
  for (const msg of [{ type: "kick", deviceId: hostId }, { type: "reset-room" }, { type: "destroy-room" }]) {
    const from = guest.seen.length;
    guest.send(msg);
    expect((await guest.next("error", from)).code).toBe("not-host");
  }
  expect(host.seen.filter((m) => /room/.test(m.type))).toEqual([]);
  host.close();
  guest.close();
});

test("1.13 the server refuses the auto-destruct timer from a guest", async ({ expected, device, server }) => {
  expected.push(/403.*\/api\/room/); // the refusal this test provokes
  const a = await device("A");
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  // What a modified guest would send; the app's own UI never offers it.
  const res = await b.page.evaluate(async () => {
    const r = await fetch("/api/room", { method: "POST", headers: { "X-Room-Id": localStorage.getItem("passbin:roomId")!, "Content-Type": "application/json" }, body: JSON.stringify({ destructAt: Date.now() + 600_000, by: JSON.parse(localStorage.getItem("passbin:device")!) }) });
    return { status: r.status, body: await r.json() };
  });
  expect(res.status).toBe(403);
  expect.soft(res.body.destructAt, `the server answered ${res.status} and set the timer`).toBeUndefined();
  await a.page.reload();
  await sleep(2500);
  await expect(a.page.locator(".destruct-time"), "the host's app now counts down to a timer it never set").toHaveCount(0);
});

test("1.14 devices ignore a room-destroy sent directly by a guest", async ({ device }) => {
  const a = await device("A");
  const b = await device("B", {
    init: () => {
      const w = window as any;
      w.__channels = [];
      const make = RTCPeerConnection.prototype.createDataChannel;
      RTCPeerConnection.prototype.createDataChannel = function (...args: any) {
        const ch = make.apply(this, args);
        w.__channels.push(ch);
        return ch;
      };
    },
  });
  await open(a);
  await open(b);
  await pair(a, b);
  await sendText(a, "host's data");
  await expect(row(b, "host's data")).toBeVisible();
  const room = await a.roomId();
  await b.page.evaluate(() => (window as any).__channels.filter((c: RTCDataChannel) => c.readyState === "open").forEach((c: RTCDataChannel) => c.send(JSON.stringify({ t: "room-destroy" }))));
  await sleep(3000);
  expect.soft(await toasts(a).allInnerTexts()).toEqual([]);
  expect.soft(await a.roomId(), "the host was moved out of its room").toBe(room);
  await expect(row(a, "host's data"), "the host's inbox was wiped").toHaveCount(1);
});

test("1.15 a guest's timer can't make the host destroy the room", async ({ expected, device }) => {
  expected.push(/403.*\/api\/room/); // the refusal this test provokes
  const a = await device("A");
  const b = await device("B");
  const c = await device("C");
  for (const d of [a, b, c]) await open(d);
  await pair(a, b);
  await pair(a, c, 3);
  await sendText(a, "host's data");
  await expect(row(c, "host's data")).toBeVisible();
  const room = await a.roomId();
  const status = await b.page.evaluate(async () => {
    const roomId = localStorage.getItem("passbin:roomId")!;
    const r = await fetch("/api/room", { method: "POST", headers: { "X-Room-Id": roomId, "Content-Type": "application/json" }, body: JSON.stringify({ destructAt: Date.now() + 3000 }) });
    // Any member may say the cloud copy changed: every app then reads the new timer.
    const ws = new WebSocket(`ws://${location.host}/ws`);
    await new Promise((res) => (ws.onopen = res));
    ws.send(JSON.stringify({ type: "hello", connId: "guest-extra-tab", device: JSON.parse(localStorage.getItem("passbin:device")!), secret: JSON.parse(localStorage.getItem("passbin:device")!).secret, roomId }));
    ws.send(JSON.stringify({ type: "cloud-changed" }));
    return r.status;
  });
  expect(status).toBe(403);
  await sleep(8000);
  const said = await toasts(a).allInnerTexts();
  expect.soft(await a.roomId(), `HTTP ${status}; host saw: ${said.join(" ")}`).toBe(room);
  expect.soft(await a.page.locator("li.item").count(), "host's items").toBe(1);
  expect.soft(await c.page.locator("li.item").count(), "the third device's items").toBe(1);
});

test("1.16 a guest can't take over the host's identity, or push a timer in through another room", async ({ server }) => {
  const room = newRoom();
  const hostDev = newDevice("Host");
  const host = await rawSocket(server, room, hostDev);
  const guest = await rawSocket(server, room, newDevice("Guest"));
  // Everything the guest needs is in the member list it is sent.
  const hostId = (await guest.next("peers")).members.find((m: any) => m.host).deviceId;
  const fake = await rawSocket(server, room, { deviceId: hostId, name: "Host" }, { secret: "guessed-secret-000000000", wait: false });
  await sleep(300);
  fake.send({ type: "destroy-room" });
  await sleep(500);
  expect.soft(host.seen.filter((m) => /room/.test(m.type)), "same device id, no proof").toEqual([]);
  // A room of the guest's own, where it is the host, moved onto the victim's room.
  const own = newRoom();
  const ownDev = newDevice("Guest2");
  const g2 = await rawSocket(server, own, ownDev);
  const post = (path: string, id: string, body: object) => fetch(`${server.url}/api${path}`, { method: "POST", headers: { "X-Room-Id": id, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  expect((await post("/room", own, { destructAt: Date.now() + 600_000, by: { deviceId: ownDev.deviceId, secret: g2.secret } })).status).toBe(200);
  await post("/move", own, { to: room });
  expect.soft((await cloudRoom(server, room)).destructAt, "timer moved in from another room").toBeUndefined();
  await post("/move", room, { to: newRoom() });
  expect.soft((await fetch(`${server.url}/api/room`, { headers: { "X-Room-Id": room } })).status, "room moved away by a guest").toBe(200);
  for (const s of [host, guest, fake, g2]) s.close();
});

test("1.17 removing a device takes the cloud copy along to the new room", async ({ device, server }) => {
  const a = await device("A", { keepCloud: true });
  const b = await device("B");
  await open(a);
  await open(b);
  await pair(a, b);
  await sendFiles(a, makeFile("moves.bin", 4000).path);
  await expect(badge(row(a, "moves.bin"))).toHaveText("Saved · 24h");
  const old = await a.roomId();
  await openMenu(a);
  await a.page.getByRole("button", { name: `Remove ${await b.name()}` }).click();
  await a.page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect.poll(() => a.roomId()).not.toBe(old);
  await expect.poll(async () => (await cloudRoom(server, await a.roomId())).items.map((x) => x.transport)).toEqual(["cloud"]);
  expect((await fetch(`${server.url}/api/room`, { headers: { "X-Room-Id": old } })).status).toBe(410);
});
