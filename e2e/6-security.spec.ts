import { randomBytes } from "node:crypto";
import { expect, newDevice, newRoom, open, rawSocket, test, type Server } from "./helpers";

const file = (id: string, size: number, mime = "") => ({
  id, kind: "file", name: `${id}.bin`, size, mime, origin: "device0001", from: "Test", at: Date.now(), transport: "p2p", keepCloud: true,
});
const call = (server: Server, room: string, method: string, path: string, body?: string | Buffer) =>
  fetch(`${server.url}/api${path}`, { method, body: body as BodyInit, headers: { "X-Room-Id": room } });

/** Does the server open a socket for a page of this origin? (Node's fetch can't upgrade, so by hand.) */
async function upgrade(server: Server, origin?: string): Promise<number> {
  const { request } = await import("node:http");
  return new Promise((done, fail) => {
    const req = request(`${server.url}/ws`, {
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...(origin ? { Origin: origin } : {}) },
    });
    req.on("upgrade", (res, socket) => (socket.destroy(), done(res.statusCode!)));
    req.on("response", (res) => (res.resume(), done(res.statusCode!)));
    req.on("error", fail);
    req.end();
  });
}

test("6.1 24 uploads at once: the room still stores 10 files", async ({ server }) => {
  const room = newRoom();
  const ids = Array.from({ length: 24 }, (_, i) => `burst-${String(i).padStart(4, "0")}`);
  const data = randomBytes(300_000);
  await call(server, room, "POST", "/room", JSON.stringify({ items: ids.map((id) => file(id, data.length)) }));
  const before = server.bucket().length;
  const codes = (await Promise.all(ids.map((id) => call(server, room, "PUT", `/files/${id}`, data)))).map((r) => r.status);
  expect(codes.filter((c) => c === 200)).toHaveLength(10);
  expect(codes.filter((c) => c === 507)).toHaveLength(14);
  expect(server.bucket().length - before).toBe(10);
  // A deleted file makes room for another.
  const stored = ids.filter((_, i) => codes[i] === 200);
  await call(server, room, "DELETE", `/files/${stored[0]}`);
  const next = ids.find((_, i) => codes[i] === 507)!;
  expect((await call(server, room, "PUT", `/files/${next}`, data)).status).toBe(200);
  await expect.poll(() => server.bucket().length - before).toBe(10);
});

test("6.2 pages carry the security headers, on every route", async ({ server }) => {
  for (const path of ["/", "/join/123456"]) {
    const h = (await fetch(server.url + path)).headers;
    expect(h.get("content-security-policy"), path).toContain("default-src 'self'");
    expect(h.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(h.get("strict-transport-security")).toMatch(/max-age=\d+/);
    expect(h.get("x-content-type-options")).toBe("nosniff");
    expect(h.get("referrer-policy")).toBe("no-referrer");
    expect(h.get("permissions-policy")).toContain("camera=(self)");
  }
});

test("6.3 the browser enforces the policy: injected script doesn't run", async ({ device, expected }) => {
  expected.push(/Content Security Policy/i);
  const a = await device("A");
  await open(a);
  const ran = await a.page.evaluate(async () => {
    const s = document.createElement("script");
    s.textContent = "window.injected = true";
    document.body.append(s);
    document.body.insertAdjacentHTML("beforeend", `<img src="data:," onerror="window.injected = true">`);
    await new Promise((r) => setTimeout(r, 300));
    return "injected" in window;
  });
  expect(ran).toBe(false);
});

test("6.4 only the app's own pages can open the signaling socket", async ({ server }) => {
  expect(await upgrade(server, server.url)).toBe(101);
  expect(await upgrade(server)).toBe(101);
  expect(await upgrade(server, "https://evil.example")).toBe(403);
  expect(await upgrade(server, "null")).toBe(403);
});

test("6.5 cloud downloads are attachments, and odd types or ids break nothing", async ({ server }) => {
  const room = newRoom();
  const items = [file("html-file-1", 4, "text/html"), file("crlf-file-1", 4, "text/plain\r\nX-Evil: 1"), { ...file("x", 4), id: "__proto__" }];
  // JSON.stringify keeps "__proto__" as a value here, so it reaches the server like any id.
  expect((await call(server, room, "POST", "/room", JSON.stringify({ items }))).status).toBe(200);
  for (const id of ["html-file-1", "crlf-file-1"]) {
    expect((await call(server, room, "PUT", `/files/${id}`, "data")).status).toBe(200);
    const res = await call(server, room, "GET", `/files/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe("attachment");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-evil")).toBeNull();
  }
  expect((await call(server, room, "PUT", "/files/__proto__", "data")).status).toBe(400);
});

test("6.6 a flood of pairing codes is stopped, and the app says so", async ({ device, server }) => {
  const a = await device("A");
  await open(a);
  const flood = await rawSocket(server, newRoom(), newDevice("Flood"));
  for (let i = 0; i < 200; i++) flood.send({ type: "create-code" });
  await expect.poll(() => flood.seen.filter((m) => m.type === "error" && m.code === "rate-limited").length).toBeGreaterThanOrEqual(170);
  expect(flood.seen.filter((m) => m.type === "code").length).toBeLessThanOrEqual(30);
  flood.close();
  // Same network as the flood: no code for a minute, with a reason instead of an endless wait.
  await a.page.getByRole("button", { name: "Add device", exact: true }).click();
  await expect(a.page.getByText("Too many codes, wait a minute")).toBeVisible();
});
