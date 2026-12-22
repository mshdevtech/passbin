import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as base, expect, type BrowserContext, type BrowserContextOptions, type Locator, type Page } from "playwright/test";

export { expect };
export const ROOT = resolve(__dirname, "..");
export const MB = 1024 * 1024;
export const sha = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- local server, one per Playwright worker ----------------------------------------------

export type Server = {
  url: string;
  /** Bytes stored in the emulated bucket right now: one entry per object. */
  bucket(): { file: string; data: Buffer }[];
};

/** The example config with absolute paths and made-up storage names, so a real wrangler.jsonc is never used. */
function localConfig(index: number): string {
  if (!existsSync(join(ROOT, "apps/web/dist/index.html"))) throw new Error("Build the web app first: npm run build -w @passbin/web");
  const file = join(ROOT, `e2e/.results/wrangler.${index}.jsonc`);
  mkdirSync(join(ROOT, "e2e/.results"), { recursive: true });
  const text = readFileSync(join(ROOT, "apps/worker/wrangler.example.jsonc"), "utf8")
    .replace("<your-bucket-name>", "passbin-e2e")
    .replace("<your-kv-namespace-id>", "passbin-e2e-reports")
    .replace('"src/index.ts"', JSON.stringify(join(ROOT, "apps/worker/src/index.ts")))
    .replace('"../web/dist"', JSON.stringify(join(ROOT, "apps/web/dist")));
  writeFileSync(file, text);
  return file;
}

async function startServer(index: number): Promise<{ server: Server; stop: () => Promise<void> }> {
  const port = 8800 + index;
  const dir = mkdtempSync(join(tmpdir(), "passbin-e2e-"));
  const log: string[] = [];
  const child: ChildProcess = spawn(
    "npx",
    ["wrangler", "dev", "--config", localConfig(index), "--local", "--port", String(port), "--ip", "127.0.0.1", "--inspector-port", String(9400 + index), "--persist-to", dir, "--show-interactive-dev-session=false"],
    { cwd: join(ROOT, "apps/worker"), detached: true, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } },
  );
  child.stdout!.on("data", (d) => log.push(String(d)));
  child.stderr!.on("data", (d) => log.push(String(d)));
  const stop = async () => {
    try {
      process.kill(-child.pid!, "SIGTERM"); // only the process group started above
    } catch {
      /* already gone */
    }
    await sleep(500);
    rmSync(dir, { recursive: true, force: true });
  };
  const url = `http://localhost:${port}`;
  for (let i = 0; ; i++) {
    const ok = await fetch(`${url}/api/health`).then((r) => r.ok, () => false);
    if (ok) break;
    if (i > 120) {
      await stop();
      throw new Error(`wrangler dev did not start:\n${log.join("")}`);
    }
    await sleep(500);
  }
  const walk = (d: string): string[] =>
    existsSync(d) ? readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)])) : [];
  const bucket = () =>
    walk(dir)
      .filter((f) => /[\\/]r2[\\/].*[\\/]blobs[\\/]/.test(f))
      .map((file) => ({ file, data: readFileSync(file) }));
  return { server: { url, bucket }, stop };
}

// ---- devices --------------------------------------------------------------------------------

export type Device = {
  label: string;
  ctx: BrowserContext;
  page: Page;
  /** Console errors, uncaught exceptions, failed requests and HTTP errors of every page of this device. */
  problems: string[];
  /** JSON bodies sent to /api/room. */
  pushes: string[];
  name(): Promise<string>;
  roomId(): Promise<string>;
};

export type DeviceOptions = BrowserContextOptions & { init?: () => void; keepCloud?: boolean; permissions?: string[] };

type Fixtures = { device: (label: string, opts?: DeviceOptions) => Promise<Device>; expected: RegExp[] };

export const test = base.extend<Fixtures, { server: Server }>({
  server: [
    async ({}, use, info) => {
      const { server, stop } = await startServer(info.parallelIndex);
      await use(server);
      await stop();
    },
    { scope: "worker", timeout: 90_000 },
  ],
  /** Problems a test provokes on purpose. */
  expected: async ({}, use) => use([]),
  device: async ({ browser, server, expected }, use, info) => {
    const all: Device[] = [];
    await use(async (label, opts = {}) => {
      const { init, keepCloud, permissions = ["clipboard-read", "clipboard-write"], ...ctxOpts } = opts;
      const ctx = await browser.newContext({ baseURL: server.url, viewport: { width: 1280, height: 800 }, acceptDownloads: true, permissions, ...ctxOpts });
      if (keepCloud) await ctx.addInitScript(() => location.protocol === "http:" && localStorage.setItem("passbin.keepCloud", "1"));
      if (init) await ctx.addInitScript(init);
      const d: Device = {
        label, ctx, page: null as unknown as Page, problems: [], pushes: [],
        name: () => d.page.evaluate(() => JSON.parse(localStorage.getItem("passbin:device")!).name),
        roomId: () => d.page.evaluate(() => localStorage.getItem("passbin:roomId")!),
      };
      ctx.on("page", (p) => {
        p.on("pageerror", (e) => d.problems.push(`uncaught: ${e.message}`));
        p.on("console", (m) => m.type() === "error" && d.problems.push(`console: ${m.text()} ${m.location().url}`));
        p.on("requestfailed", (r) => r.failure()?.errorText !== "net::ERR_ABORTED" && d.problems.push(`request failed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
        p.on("response", (r) => r.status() >= 400 && d.problems.push(`HTTP ${r.status()}: ${r.request().method()} ${r.url()}`));
        p.on("request", (r) => r.method() === "POST" && r.url().endsWith("/api/room") && d.pushes.push(r.postData() ?? ""));
      });
      d.page = await ctx.newPage();
      all.push(d);
      return d;
    });
    const bad = all.flatMap((d) => d.problems.filter((p) => !expected.some((r) => r.test(p))).map((p) => `${d.label}: ${p}`));
    if (bad.length) await info.attach("problems", { body: bad.join("\n"), contentType: "text/plain" });
    if (info.status !== info.expectedStatus) {
      for (const d of all) {
        for (const [i, p] of d.ctx.pages().entries()) {
          await p.screenshot({ path: info.outputPath(`${d.label}-${i}.png`) }).catch(() => {});
        }
      }
    }
    for (const d of all) await d.ctx.close();
    if (info.status === "passed") expect(bad, "no console errors, uncaught exceptions or failed requests").toEqual([]);
  },
});

// ---- app actions ----------------------------------------------------------------------------

/** Open the app and wait until signaling answered. */
export async function open(d: Device, path = "/") {
  await d.page.goto(path);
  await expect(d.page.locator(".device-badge")).toBeVisible();
}

/** The server allows 10 pairing attempts a minute per address; every device here shares one. */
const attempts: number[] = [];
export async function pairSlot() {
  for (;;) {
    const recent = attempts.filter((t) => Date.now() - t < 61_000);
    if (recent.length < 8) break;
    await sleep(1000);
  }
  attempts.push(Date.now());
}
/** Wait until earlier attempts no longer count. */
export async function quietMinute() {
  while (attempts.some((t) => Date.now() - t < 61_000)) await sleep(1000);
}
export const countAttempts = (n: number) => void attempts.push(...Array(n).fill(Date.now()));

export const modal = (d: Device) => d.page.getByRole("dialog", { name: "Add device" });

export async function showCode(d: Device): Promise<string> {
  if (!(await modal(d).isVisible())) await d.page.getByRole("button", { name: "Add device", exact: true }).click();
  const code = d.page.locator("button.code");
  await expect(code).toBeVisible();
  return (await code.innerText()).replace(/\D/g, "");
}

/** The full invite link, read the way a person gets it: with the Copy link button. */
export async function inviteLink(d: Device): Promise<string> {
  await showCode(d);
  await modal(d).getByRole("button", { name: "Copy link" }).click();
  await expect(modal(d).getByRole("button", { name: "Link copied" })).toBeVisible();
  const link = await d.page.evaluate(() => navigator.clipboard.readText());
  // The QR base URL uses the LAN address on localhost; keep the path and the key.
  return link.replace(/^https?:\/\/[^/]+/, "");
}

export async function closeModal(d: Device) {
  if (await modal(d).isVisible()) await modal(d).getByRole("button", { name: "Close" }).click();
  await expect(modal(d)).toBeHidden();
}

export async function openJoin(d: Device) {
  await d.page.getByRole("button", { name: "Add device", exact: true }).click();
  await modal(d).getByRole("button", { name: "Join an existing room instead" }).click();
}

/** `joiner` types the 6-digit code shown by `host`. */
export async function pair(host: Device, joiner: Device, total = 2) {
  await pairSlot();
  const code = await showCode(host);
  await openJoin(joiner);
  await modal(joiner).getByLabel("6-digit code or join link").fill(code);
  await modal(joiner).getByRole("button", { name: "Join", exact: true }).click();
  await expect(modal(joiner)).toBeHidden();
  await closeModal(host);
  await linked(host, total);
  await linked(joiner, total);
}

/** Everyone online, with an open direct link to each other device. */
export async function linked(d: Device, total: number) {
  await expect(d.page.locator(".device-badge-text")).toHaveText(`${total} devices`);
  await openMenu(d);
  await expect(d.page.locator(".menu-devices .rtt")).toHaveCount(total - 1, { timeout: 30_000 });
  await closeMenu(d);
}
export async function openMenu(d: Device) {
  if (!(await d.page.locator(".menu").isVisible())) await d.page.locator(".device-badge").click();
  await expect(d.page.locator(".menu")).toBeVisible();
}
export async function closeMenu(d: Device) {
  if (await d.page.locator(".menu").isVisible()) await d.page.locator(".device-badge").click();
  await expect(d.page.locator(".menu")).toBeHidden();
}

export const keepCloud = (d: Device, on: boolean) => d.page.getByRole("checkbox", { name: /Keep in cloud/ }).setChecked(on);

export async function sendText(d: Device, text: string) {
  await d.page.getByLabel("Text to send").fill(text);
  await d.page.getByRole("button", { name: "Send", exact: true }).click();
}

const tmp = mkdtempSync(join(tmpdir(), "passbin-files-"));
/** A file on disk (Playwright refuses in-memory files over 50 MB). */
export function makeFile(name: string, data: Buffer | number): { path: string; sha: string; data: Buffer } {
  const buf = typeof data === "number" ? randomBytes(data) : data;
  const path = join(mkdtempSync(join(tmp, "f-")), name);
  writeFileSync(path, buf);
  return { path, sha: sha(buf), data: buf };
}
export const sendFiles = (d: Device, ...paths: string[]) => d.page.locator('input[type="file"]').setInputFiles(paths);

export const row = (d: Device, text: string | RegExp): Locator => d.page.locator("li.item").filter({ hasText: text });
export const badge = (r: Locator) => r.locator(".item-meta .badge");
export const toasts = (d: Device) => d.page.locator(".toast");

/** Click Download on a row and return the bytes the browser saved. */
export async function download(d: Device, r: Locator): Promise<Buffer> {
  const [dl] = await Promise.all([d.page.waitForEvent("download", { timeout: 30_000 }), r.locator('[title="Download"]').click()]);
  return readFileSync((await dl.path())!);
}

/** Keys of the file bytes this device keeps in IndexedDB (without part suffixes). */
export const storedBlobs = (d: Device) =>
  d.page.evaluate(
    () =>
      new Promise<string[]>((res, rej) => {
        const o = indexedDB.open("passbin");
        o.onerror = () => rej(o.error);
        o.onsuccess = () => {
          const q = o.result.transaction("blobs").objectStore("blobs").getAllKeys();
          q.onsuccess = () => (o.result.close(), res([...new Set(q.result.map((k) => String(k).split("#")[0]!))]));
        };
      }),
  );
export const storedItems = (d: Device) =>
  d.page.evaluate(
    () =>
      new Promise<{ id: string; name: string; room: string }[]>((res, rej) => {
        const o = indexedDB.open("passbin");
        o.onerror = () => rej(o.error);
        o.onsuccess = () => {
          const q = o.result.transaction("items").objectStore("items").getAll();
          q.onsuccess = () => (o.result.close(), res(q.result));
        };
      }),
  );

/** The room's cloud copy, exactly as the server returns it (still encrypted). */
export const cloudRoom = async (server: Server, roomId: string) =>
  (await (await fetch(`${server.url}/api/room`, { headers: { "X-Room-Id": roomId } })).json()) as {
    items: Record<string, unknown>[];
    deleted: string[];
    destructAt?: number;
  };

/** A bare signaling client, for what a modified app could send. */
export async function rawSocket(server: Server, roomId: string, device: { deviceId: string; name: string }, opts: { secret?: string; wait?: boolean } = {}) {
  const ws = new WebSocket(`${server.url.replace("http", "ws")}/ws`);
  const seen: any[] = [];
  ws.onmessage = (e) => seen.push(JSON.parse(String(e.data)));
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  const send = (m: object) => ws.send(JSON.stringify(m));
  const next = async (type: string, from = 0) => {
    for (let i = 0; i < 100; i++) {
      const m = seen.slice(from).find((x) => x.type === type);
      if (m) return m;
      await sleep(50);
    }
    throw new Error(`no "${type}" message; got ${JSON.stringify(seen.slice(from))}`);
  };
  const secret = opts.secret ?? randomBytes(16).toString("base64url");
  send({ type: "hello", connId: randomBytes(9).toString("base64url"), device, secret, roomId });
  if (opts.wait !== false) await next("peers");
  return { ws, secret, seen, send, next, close: () => ws.close() };
}
export const newRoom = () => randomBytes(16).toString("base64url");
export const newDevice = (name: string) => ({ deviceId: randomBytes(9).toString("base64url"), name });

/** Real file/folder drop through DevTools (page-made drop events can't carry folders). */
export async function drop(d: Device, ...paths: string[]) {
  const cdp = await d.ctx.newCDPSession(d.page);
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  for (const type of ["dragEnter", "dragOver", "drop"] as const) await cdp.send("Input.dispatchDragEvent", { type, x: 300, y: 200, data });
}

/** A real 240x120 PNG. */
export const PNG = (() => {
  const [w, h] = [240, 120];
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([x, y * 2, 160], y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
})();

/** Is the page free of sideways scrolling, and does everything visible stay on screen? */
export const overflow = (d: Device) =>
  d.page.evaluate(() => {
    const doc = document.documentElement;
    const vw = doc.clientWidth;
    const out: string[] = [];
    if (doc.scrollWidth > vw) out.push(`page scrollWidth ${doc.scrollWidth} > ${vw}`);
    if (document.body.scrollWidth > vw) out.push(`body scrollWidth ${document.body.scrollWidth} > ${vw}`);
    const clipped = (el: Element) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return true;
      return false;
    };
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || (r.right <= vw + 0.5 && r.left >= -0.5) || clipped(el)) continue;
      out.push(`${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""} spans ${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    return out;
  });
