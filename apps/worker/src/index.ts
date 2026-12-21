// Cloudflare Worker: the whole of PassBin in production.
// - /ws: signaling, in the Signal Durable Object (see signal.ts).
// - /api/*: the cloud buffer. The Worker routes it to the room's Durable Object, addressed by SHA-256(room id).
// - everything else: the web app's static files (wrangler.jsonc "assets"), with /join/* and other
//   app routes falling back to index.html.
// - The Durable Object keeps the room's inbox metadata and tombstones (its own SQLite
//   storage), streams file bytes to and from R2, and deletes them when they expire (alarm).
// The HTTP API itself lives in @passbin/cloud and is shared with the local Node server.
import { DurableObject } from "cloudflare:workers";
import { CLOUD_MAX_FILE, ROOM_HEADER, ROOM_ID_RE } from "@passbin/protocol";
import { emptyState, handleCloud, handleReport, type ReportStore, merge, nextExpiry, prune, roomKey, unreferenced, type Backend, type Entry, type RoomState } from "@passbin/cloud";

export { Signal } from "./signal";
import type { Signal } from "./signal";

interface Env {
  FILES: R2Bucket;
  ROOMS: DurableObjectNamespace<Room>;
  SIGNAL: DurableObjectNamespace<Signal>;
  ASSETS: Fetcher;
  ALLOW_ORIGIN?: string;
  /** Cloudflare Realtime TURN key (secrets). Without them /api/ice answers "STUN only". */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  /** Workers KV for "Report a problem" (optional: without it /api/report answers 503). */
  REPORTS?: KVNamespace;
}

/**
 * ICE servers for WebRTC, with short-lived Cloudflare TURN credentials so two devices behind
 * strict NATs (a phone on mobile data) still get a link, relayed. Only for a well-formed room id
 * (the same weak gate as the cloud buffer); credentials are cached per isolate for an hour and
 * valid for 12 h. TURN relays DTLS-encrypted traffic it can't read.
 */
let iceCache: { at: number; body: string } | null = null;
async function ice(req: Request, env: Env): Promise<Response> {
  const headers = { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": env.ALLOW_ORIGIN ?? "*", "access-control-allow-headers": ROOM_HEADER };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (!ROOM_ID_RE.test(req.headers.get(ROOM_HEADER) ?? "")) return new Response(JSON.stringify({ error: "bad room" }), { status: 400, headers });
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return new Response(JSON.stringify({ iceServers: null }), { headers });
  if (!iceCache || Date.now() - iceCache.at > 3_600_000) {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 12 * 3600 }),
    });
    if (!res.ok) return new Response(JSON.stringify({ iceServers: null, error: `turn ${res.status}` }), { headers });
    const { iceServers } = (await res.json()) as { iceServers: unknown };
    iceCache = { at: Date.now(), body: JSON.stringify({ iceServers }) };
  }
  return new Response(iceCache.body, { headers });
}

/** Answers without touching a room (CORS preflight, health, bad credentials). */
const noRoom: Backend = {
  mutate: () => Promise.reject(new Error("no room")),
  putBlob: () => Promise.reject(new Error("no room")),
  getBlob: () => Promise.resolve(null),
  deleteBlobs: () => Promise.resolve(),
  adopt: () => Promise.resolve(),
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === "/ws") {
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected a WebSocket", { status: 426 });
      return env.SIGNAL.get(env.SIGNAL.idFromName("global")).fetch(req);
    }
    if (!pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (pathname === "/api/ice") return ice(req, env);
    if (pathname === "/api/report") {
      const kv = env.REPORTS;
      const store: ReportStore | null = kv ? { get: (k) => kv.get(k), put: (k, v, ttl) => kv.put(k, v, { expirationTtl: Math.max(60, ttl) }) } : null;
      return handleReport(req, store, req.headers.get("cf-connecting-ip") ?? "unknown", { allowOrigin: env.ALLOW_ORIGIN });
    }
    const roomId = req.headers.get(ROOM_HEADER) ?? "";
    const tooBig = req.method === "PUT" && Number(req.headers.get("content-length") ?? 0) > CLOUD_MAX_FILE;
    if (req.method === "OPTIONS" || !ROOM_ID_RE.test(roomId) || tooBig) {
      return handleCloud(req, noRoom, { allowOrigin: env.ALLOW_ORIGIN });
    }
    const stub = env.ROOMS.get(env.ROOMS.idFromName(await roomKey(roomId)));
    return stub.fetch(req);
  },
} satisfies ExportedHandler<Env>;

/**
 * One room. State is held in memory and written through to Durable Object storage, one key
 * per item, so a room never hits the per-value size limit. Mutations are synchronous on the
 * in-memory copy, which makes every read-modify-write atomic.
 */
export class Room extends DurableObject<Env> {
  private state: RoomState = emptyState();
  private backend: Backend;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const all = await ctx.storage.list();
      const s = emptyState();
      for (const [k, v] of all) {
        if (k.startsWith("e:")) s.entries[k.slice(2)] = v as Entry;
        else if (k.startsWith("d:")) s.deleted[k.slice(2)] = v as number;
        else if (k === "movedTo") s.movedTo = v as string;
        else if (k === "destructAt") s.destructAt = v as number;
      }
      this.state = s;
    });

    const bucket = env.FILES;
    this.backend = {
      mutate: async (_key, fn) => this.mutate(fn),
      async putBlob(key, body, size, mime) {
        // R2 needs a known length; FixedLengthStream also rejects a body that is too short or too long.
        const { readable, writable } = new FixedLengthStream(size);
        await Promise.all([body.pipeTo(writable), bucket.put(key, readable, { httpMetadata: { contentType: mime } })]);
      },
      async getBlob(key) {
        const obj = await bucket.get(key);
        return obj?.body ?? null;
      },
      async deleteBlobs(keys) {
        for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
      },
      adopt: async (toKey, state) => {
        const next = env.ROOMS.get(env.ROOMS.idFromName(toKey));
        await next.adopt(state);
      },
    };
  }

  /** Apply `fn` to the room and persist what changed. */
  private mutate<T>(fn: (s: RoomState) => T): T {
    const before = snapshot(this.state);
    const out = fn(this.state);
    const after = snapshot(this.state);
    const puts: Record<string, unknown> = {};
    const dels: string[] = [];
    for (const [k, v] of after) if (before.get(k) !== v) puts[k] = JSON.parse(v);
    for (const k of before.keys()) if (!after.has(k)) dels.push(k);
    // Writes are not awaited: the output gate holds the response until they are durable.
    for (let i = 0; i < dels.length; i += 128) void this.ctx.storage.delete(dels.slice(i, i + 128));
    const keys = Object.keys(puts);
    for (let i = 0; i < keys.length; i += 128) {
      void this.ctx.storage.put(Object.fromEntries(keys.slice(i, i + 128).map((k) => [k, puts[k]])));
    }
    void this.schedule();
    return out;
  }

  /** Wake up when the next item expires, to delete it and its bytes on time. */
  private async schedule() {
    const at = this.state.movedTo ? null : nextExpiry(this.state);
    if (at === null) return void (await this.ctx.storage.deleteAlarm());
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  async fetch(req: Request): Promise<Response> {
    return handleCloud(req, this.backend, { allowOrigin: this.env.ALLOW_ORIGIN });
  }

  async alarm() {
    const drop = this.mutate((s) => unreferenced(s, prune(s, Date.now())));
    await this.backend.deleteBlobs(drop);
  }

  /** RPC from the old room's object when "Remove" / "Disconnect all" rotated the room id. */
  async adopt(from: RoomState) {
    const drop = this.mutate((s) => merge(s, from));
    await this.backend.deleteBlobs(drop);
  }
}

/** Storage keys and their serialized values for one room state. */
function snapshot(s: RoomState): Map<string, string> {
  const m = new Map<string, string>();
  for (const [id, e] of Object.entries(s.entries)) m.set(`e:${id}`, JSON.stringify(e));
  for (const [id, at] of Object.entries(s.deleted)) m.set(`d:${id}`, JSON.stringify(at));
  if (s.movedTo) m.set("movedTo", JSON.stringify(s.movedTo));
  if (s.destructAt) m.set("destructAt", JSON.stringify(s.destructAt));
  return m;
}
