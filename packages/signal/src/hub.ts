// Signaling core: private rooms, one-time pairing codes, presence, room rotation and the
// WebRTC signal relay. Transport-agnostic, so the same logic runs in the Node dev server
// (apps/server, `ws`) and in the production Worker (apps/worker, hibernating WebSockets).
//
// Every browser starts in its own private room; devices only see each other after explicit
// pairing with a one-time code. File bytes never pass through signaling.
import type { ClientMsg, ConnInfo, Member, ServerMsg } from "@passbin/protocol";
import { ROOM_ID_RE } from "@passbin/protocol";

export const CODE_TTL_MS = 5 * 60_000;
export const PAIR_ATTEMPTS_PER_MIN = 10;
/** Wrong codes per minute from everyone together: past it, nobody can try for the rest of the minute. */
export const FAILED_PAIRS_PER_MIN = 1000;
export const CODES_PER_MIN = 30; // per network
/** Codes one tab can have at a time; the oldest is dropped for a new one. */
export const CODES_PER_CONN = 3;
/** All live codes, so that random guesses stay hopeless (1 in 20 at worst) and storage stays small. */
export const MAX_CODES = 50_000;
export const NEW_ROOMS_PER_MIN = 120; // per network
/** Every change in a room is told to all of its tabs, so their number is limited. */
export const MAX_DEVICES = 50;
export const MAX_CONNS = 100;
export const MAX_CONNS_PER_DEVICE = 20;
/** Devices not seen for this long are dropped from a room's member list; retired ids are forgotten. */
export const FORGET_AFTER_MS = 30 * 24 * 60 * 60_000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const KID_RE = /^[0-9a-f]{8}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{16,64}$/;
const BAD_DEVICE = "This browser couldn't prove which device it is. Reload the page.";

/** A socket as the hub sees it. */
export interface Sock {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** What a connection is, as plain data (the production backend keeps it as the socket's attachment). */
export type ConnState = { ip: string; info: ConnInfo | null; roomId: string | null; secret?: string };

export type Conn = ConnState & { sock: Sock };

/** secret: what the device proved itself with on its first hello. Never sent to other devices. */
type Known = { name: string; lastSeen: number; secret?: string };
type Retired = { next: string; keep: string[]; at: number; destroyed?: true };
type Code = { roomId: string; expiresAt: number; owner: string };

/** Persistent state as storage entries: `dev:<room>`, `ret:<room>`, `code:<code>`. */
export type Changes = { put: Record<string, unknown>; del: string[] };

export type HubOptions = {
  now?: () => number;
  /** Called whenever a connection's state changed (to re-save a hibernation attachment). */
  onConnChange?: (c: Conn) => void;
};

export class Hub {
  private rooms = new Map<string, Set<Conn>>();
  private byConnId = new Map<string, Conn>();
  // owner = connId of the tab showing the code; codes survive that tab's socket reconnecting.
  private codes = new Map<string, Code>();
  private attempts = new Map<string, { count: number; windowStart: number }>();
  /** Every device that belongs to a room, online or not (shown as Online / Offline). */
  private roomDevices = new Map<string, Map<string, Known>>();
  /**
   * Rooms retired by "Disconnect all" or "Remove". A device coming back with a retired id is
   * redirected to the new room if it was allowed to stay, otherwise reset to an empty room.
   */
  private retired = new Map<string, Retired>();
  private dirty = new Set<string>();
  private now: () => number;

  constructor(private opts: HubOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  // ---- persistence -------------------------------------------------------------------------

  /** Load persisted entries (see Changes). */
  load(entries: Iterable<[string, unknown]>) {
    for (const [k, v] of entries) {
      if (k.startsWith("dev:")) this.roomDevices.set(k.slice(4), new Map(v as [string, Known][]));
      else if (k.startsWith("ret:")) this.retired.set(k.slice(4), v as Retired);
      else if (k.startsWith("code:")) this.codes.set(k.slice(5), v as Code);
    }
  }

  /** Entries changed since the last call, to write to storage. */
  takeChanges(): Changes {
    const out: Changes = { put: {}, del: [] };
    for (const k of this.dirty) {
      const v = this.entry(k);
      if (v === undefined) out.del.push(k);
      else out.put[k] = v;
    }
    this.dirty.clear();
    return out;
  }

  private entry(k: string): unknown {
    if (k.startsWith("dev:")) {
      const d = this.roomDevices.get(k.slice(4));
      return d && d.size ? [...d] : undefined;
    }
    if (k.startsWith("ret:")) return this.retired.get(k.slice(4));
    if (k.startsWith("code:")) return this.codes.get(k.slice(5));
    return undefined;
  }

  private markDevices(roomId: string) {
    this.dirty.add(`dev:${roomId}`);
  }

  // ---- connections -------------------------------------------------------------------------

  /** A new socket. */
  open(sock: Sock, ip: string): Conn {
    return { sock, ip, info: null, roomId: null };
  }

  /** A socket that survived hibernation: put it back in its room without telling anyone. */
  restore(sock: Sock, state: ConnState): Conn {
    const c: Conn = { sock, ...state };
    if (c.info) this.byConnId.set(c.info.connId, c);
    if (c.roomId) {
      let set = this.rooms.get(c.roomId);
      if (!set) this.rooms.set(c.roomId, (set = new Set()));
      set.add(c);
    }
    return c;
  }

  /** Every connection that said hello (for heartbeats). */
  conns(): Conn[] {
    return [...this.byConnId.values()];
  }

  close(c: Conn) {
    this.leave(c);
  }

  message(c: Conn, raw: string) {
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return this.send(c, { type: "error", code: "bad-msg", message: "invalid JSON" });
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") return this.send(c, { type: "pong" });

    if (msg.type === "hello") {
      const d = msg.device;
      if (c.info || !ID_RE.test(String(msg.connId)) || !d || !ID_RE.test(String(d.deviceId)) || !str(d.name)) return;
      if (!ROOM_ID_RE.test(String(msg.roomId))) {
        return this.send(c, { type: "error", code: "bad-room", message: "malformed room id" });
      }
      const roomId = this.resolveRoom(msg.roomId, d.deviceId);
      // Removed (or the room was destroyed) while offline; it reconnects with a new room.
      if (!roomId) return this.send(c, { type: this.wasDestroyed(msg.roomId) ? "room-destroyed" : "room-reset" });
      if (!SECRET_RE.test(String(msg.secret)) || !this.isDevice(roomId, d.deviceId, msg.secret)) {
        return this.send(c, { type: "error", code: "bad-device", message: BAD_DEVICE });
      }
      const prev = this.byConnId.get(msg.connId);
      const full = this.roomFull(roomId, d.deviceId, prev);
      if (full) return this.send(c, { type: "error", code: "room-full", message: full });
      if (!this.roomDevices.has(roomId) && this.limited("room", c.ip, NEW_ROOMS_PER_MIN)) {
        return this.send(c, { type: "error", code: "busy", message: "Too many new rooms from this network. Wait a minute and reload the page." });
      }
      if (prev && prev !== c) {
        // Connection ids are listed to the room too: only the same browser may replace its tab.
        if (prev.info?.deviceId !== d.deviceId || prev.secret !== msg.secret) {
          return this.send(c, { type: "error", code: "bad-device", message: BAD_DEVICE });
        }
        // Same tab reconnecting: drop the old socket now so it isn't listed twice.
        this.leave(prev);
        try {
          prev.sock.close(4000, "replaced");
        } catch {
          /* already closed */
        }
      }
      c.info = { connId: msg.connId, deviceId: d.deviceId, name: d.name };
      c.secret = msg.secret;
      this.byConnId.set(msg.connId, c);
      if (roomId !== msg.roomId) this.send(c, { type: "room", roomId, reason: "rotated", keep: [...(this.roomDevices.get(roomId)?.keys() ?? [])] });
      // The room id is a 128-bit capability; there is no list of valid rooms.
      this.enterRoom(c, roomId);
      this.opts.onConnChange?.(c);
      return;
    }
    if (!c.info || !c.roomId) return;

    // Removing devices and destroying the room are the host's alone (the room's creator, or the
    // oldest device left). Anyone can leave.
    if ((msg.type === "kick" || msg.type === "reset-room" || msg.type === "destroy-room") && !this.isHost(c.roomId, c.info.deviceId)) {
      return this.send(c, { type: "error", code: "not-host", message: "Only the host can remove devices or destroy the room" });
    }

    switch (msg.type) {
      case "create-code": {
        if (this.codes.size >= MAX_CODES || this.limited("code", c.ip, CODES_PER_MIN)) {
          return this.send(c, { type: "error", code: "rate-limited", message: "Too many codes, wait a minute" });
        }
        const mine = [...this.codes].filter(([, e]) => e.owner === c.info!.connId).sort((a, b) => a[1].expiresAt - b[1].expiresAt).map(([k]) => k);
        for (const old of mine.slice(0, Math.max(0, mine.length - CODES_PER_CONN + 1))) {
          this.codes.delete(old);
          this.dirty.add(`code:${old}`);
        }
        const code = this.newCode();
        const expiresAt = this.now() + CODE_TTL_MS;
        this.codes.set(code, { roomId: c.roomId, expiresAt, owner: c.info.connId });
        this.dirty.add(`code:${code}`);
        return this.send(c, { type: "code", code, expiresAt, roomId: c.roomId });
      }
      case "pair": {
        if (this.limited("pair", c.ip, PAIR_ATTEMPTS_PER_MIN) || this.count("failed") >= FAILED_PAIRS_PER_MIN) {
          return this.send(c, { type: "error", code: "rate-limited", message: "Too many attempts, wait a minute" });
        }
        const code = String(msg.code);
        const entry = this.codes.get(code);
        if (!entry || entry.expiresAt < this.now() || this.retired.has(entry.roomId)) {
          this.limited("failed", "", FAILED_PAIRS_PER_MIN);
          return this.send(c, { type: "error", code: "bad-code", message: "Code is wrong or expired" });
        }
        if (!this.isDevice(entry.roomId, c.info.deviceId, c.secret)) {
          return this.send(c, { type: "error", code: "bad-device", message: BAD_DEVICE });
        }
        const full = c.roomId === entry.roomId ? null : this.roomFull(entry.roomId, c.info.deviceId);
        if (full) return this.send(c, { type: "error", code: "room-full", message: full });
        this.codes.delete(code); // single use
        this.dirty.add(`code:${code}`);
        const owner = this.byConnId.get(entry.owner);
        if (owner) this.send(owner, { type: "code-used", code });
        this.send(c, { type: "room", roomId: entry.roomId, reason: "paired" });
        // Joining another room means leaving this one: stop listing the device there (it
        // would show as an offline member forever). Its other tabs follow it to the new room.
        const prev = c.roomId;
        if (prev !== entry.roomId && this.roomDevices.get(prev)?.delete(c.info.deviceId)) this.markDevices(prev);
        this.enterRoom(c, entry.roomId);
        this.opts.onConnChange?.(c);
        return;
      }
      case "reset-room":
        // Keep only this device (all its tabs) and its inbox; everyone else is unpaired.
        return this.rotate(c.roomId, new Set([c.info.deviceId]));
      case "kick": {
        const target = String(msg.deviceId);
        if (target === c.info.deviceId) return;
        const devs = this.roomDevices.get(c.roomId) ?? new Map<string, Known>();
        return this.rotate(c.roomId, new Set([...devs.keys()].filter((d) => d !== target)));
      }
      case "destroy-room":
        // Everyone (this device too) purges and starts over; the id stops working, so devices
        // that are offline now are told when they come back.
        return this.rotate(c.roomId, new Set(), true, undefined, c.info.name);
      case "leave-room": {
        // Leaving for a fresh room. If others stay, the room rotates like a removal, so they make
        // a new key the leaver never gets; the leaver itself isn't sent "room-reset".
        const devs = this.roomDevices.get(c.roomId) ?? new Map<string, Known>();
        const keep = new Set([...devs.keys()].filter((d) => d !== c.info!.deviceId));
        if (keep.size) return this.rotate(c.roomId, keep, false, c.info.deviceId);
        if (devs.delete(c.info.deviceId)) this.markDevices(c.roomId);
        return this.broadcastPeers(c.roomId);
      }
      case "cloud-changed": {
        for (const o of this.rooms.get(c.roomId) ?? []) if (o !== c) this.send(o, { type: "cloud-changed" });
        return;
      }
      case "room-keys": {
        // One sealed box per device: each device's tabs get only their own. Never stored, unreadable here.
        const boxes = msg.boxes && typeof msg.boxes === "object" ? Object.entries(msg.boxes).slice(0, 50) : [];
        for (const o of this.rooms.get(c.roomId) ?? []) {
          if (o === c || !o.info) continue;
          const box = boxes.find(([d]) => d === o.info!.deviceId)?.[1];
          if (str(box, 16 * 1024)) this.send(o, { type: "room-keys", deviceId: c.info.deviceId, box });
        }
        return;
      }
      case "device-pub": {
        if (!str(msg.pub, 200) || !str(msg.kid, 16) || !str(msg.mac, 100)) return;
        const out = { type: "device-pub" as const, deviceId: c.info.deviceId, pub: msg.pub, kid: msg.kid, mac: msg.mac };
        for (const o of this.rooms.get(c.roomId) ?? []) if (o !== c) this.send(o, out);
        return;
      }
      case "keys-wanted": {
        const kids = (v: unknown) => (Array.isArray(v) ? v.filter((k): k is string => typeof k === "string" && KID_RE.test(k)).slice(0, 200) : []);
        const itemIds = Array.isArray(msg.itemIds) ? msg.itemIds.filter((id) => typeof id === "string" && ID_RE.test(id)).slice(0, 50) : [];
        const out = { type: "keys-wanted" as const, deviceId: c.info.deviceId, has: kids(msg.has), missing: kids(msg.missing), itemIds };
        for (const o of this.rooms.get(c.roomId) ?? []) if (o !== c) this.send(o, out);
        return;
      }
      case "file-delivered": {
        // file-delivered ACK. The device id comes from this connection's hello, never from the
        // message, so a device can only acknowledge for itself. Relayed to every other tab in the
        // room (the sender included); the item's deliveredTo is persisted with the room's cloud copy.
        const itemIds = Array.isArray(msg.itemIds) ? msg.itemIds.filter((id) => typeof id === "string" && ID_RE.test(id)).slice(0, 500) : [];
        if (!itemIds.length) return;
        const others = [...(this.rooms.get(c.roomId) ?? [])].filter((o) => o !== c);
        console.log(`[PassBin ACK] relay file-delivered device=${c.info.deviceId} items=${itemIds.length} to=${others.length} tabs`);
        for (const o of others) this.send(o, { type: "file-delivered", deviceId: c.info.deviceId, itemIds });
        return;
      }
      case "signal": {
        const target = this.byConnId.get(String(msg.to));
        if (target && target.roomId === c.roomId && target !== c) {
          this.send(target, { type: "signal", from: c.info.connId, sid: String(msg.sid), data: msg.data });
        }
        return;
      }
    }
  }

  /** Drop expired codes, old rate-limit windows, long-gone devices and old retired ids. */
  sweep() {
    const now = this.now();
    for (const [code, e] of this.codes) {
      if (e.expiresAt < now) {
        this.codes.delete(code);
        this.dirty.add(`code:${code}`);
      }
    }
    for (const [ip, a] of this.attempts) if (now - a.windowStart > 60_000) this.attempts.delete(ip);
    for (const [roomId, devs] of this.roomDevices) {
      if (this.rooms.has(roomId)) continue;
      for (const [d, k] of devs) {
        if (now - k.lastSeen > FORGET_AFTER_MS) {
          devs.delete(d);
          this.markDevices(roomId);
        }
      }
      if (devs.size === 0) this.roomDevices.delete(roomId);
    }
    for (const [roomId, r] of this.retired) {
      if (now - r.at > FORGET_AFTER_MS) {
        this.retired.delete(roomId);
        this.dirty.add(`ret:${roomId}`);
      }
    }
  }

  /** Whether anything time-based is left to sweep (codes waiting to expire). */
  hasPendingCodes() {
    return this.codes.size > 0;
  }

  // ---- internals ---------------------------------------------------------------------------

  private send(c: Conn, msg: ServerMsg) {
    try {
      c.sock.send(JSON.stringify(msg));
    } catch {
      /* socket already closing */
    }
  }

  /** The host: the first device the room remembers (insertion order, kept across rotations). */
  private isHost(roomId: string, deviceId: string) {
    const first = this.roomDevices.get(roomId)?.keys().next().value;
    return first === undefined || first === deviceId;
  }

  /** The device id is free in this room, or `secret` is the one it was first seen with. */
  private isDevice(roomId: string, deviceId: string, secret: string | undefined) {
    const known = this.roomDevices.get(roomId)?.get(deviceId)?.secret;
    return known === undefined || known === secret;
  }

  /** Is this the room's host, proved with its secret? For host-only changes outside the socket (cloud API). */
  provesHost(roomId: string, deviceId: unknown, secret: unknown): boolean {
    const first = this.roomDevices.get(roomId)?.entries().next().value;
    return !!first && first[0] === deviceId && first[1].secret !== undefined && first[1].secret === secret;
  }

  /** Did this server move the room `from` to `to` (a device was removed or left), in one or more steps? */
  movedRoom(from: string, to: string): boolean {
    let id = from;
    for (let hops = 0; hops < 20; hops++) {
      const r = this.retired.get(id);
      if (!r || r.destroyed) return false;
      if (r.next === to) return true;
      id = r.next;
    }
    return false;
  }

  private remember(roomId: string, deviceId: string, name: string, secret?: string) {
    let devs = this.roomDevices.get(roomId);
    if (!devs) this.roomDevices.set(roomId, (devs = new Map()));
    devs.set(deviceId, { name, lastSeen: this.now(), secret: secret ?? devs.get(deviceId)?.secret });
    this.markDevices(roomId);
  }

  /** Note when a device's last tab left, for "last seen". */
  private touch(roomId: string, deviceId: string) {
    const k = this.roomDevices.get(roomId)?.get(deviceId);
    if (k) {
      k.lastSeen = this.now();
      this.markDevices(roomId);
    }
  }

  /** Tell everyone in the room which tabs are open and which devices belong to it. */
  private broadcastPeers(roomId: string) {
    const conns = [...(this.rooms.get(roomId) ?? [])].filter((c) => c.info);
    const online = new Set(conns.map((c) => c.info!.deviceId));
    const now = this.now();
    // The host is the room's creator: the first device it remembers (insertion order). If the
    // host leaves the room, the next oldest device becomes host.
    const members: Member[] = [...(this.roomDevices.get(roomId) ?? [])].map(([deviceId, k], i) => ({
      deviceId,
      name: k.name,
      online: online.has(deviceId),
      lastSeen: online.has(deviceId) ? now : k.lastSeen,
      ...(i === 0 ? { host: true } : {}),
    }));
    for (const c of conns) {
      this.send(c, { type: "peers", peers: conns.filter((o) => o !== c).map((o) => o.info!), members });
    }
  }

  private enterRoom(c: Conn, roomId: string, notify = true) {
    const old = c.roomId;
    if (old === roomId) return;
    if (old) {
      this.rooms.get(old)?.delete(c);
      if (this.rooms.get(old)?.size === 0) this.rooms.delete(old);
    }
    c.roomId = roomId;
    let set = this.rooms.get(roomId);
    if (!set) this.rooms.set(roomId, (set = new Set()));
    set.add(c);
    this.remember(roomId, c.info!.deviceId, c.info!.name, c.secret);
    if (old) this.touch(old, c.info!.deviceId);
    if (!notify) return;
    if (old) this.broadcastPeers(old);
    this.broadcastPeers(roomId);
  }

  private leave(c: Conn) {
    if (c.info && this.byConnId.get(c.info.connId) === c) this.byConnId.delete(c.info.connId);
    if (!c.roomId) return;
    if (c.info) this.touch(c.roomId, c.info.deviceId);
    const set = this.rooms.get(c.roomId);
    set?.delete(c);
    const roomId = c.roomId;
    c.roomId = null;
    if (set?.size === 0) this.rooms.delete(roomId);
    else this.broadcastPeers(roomId);
  }

  /** Follow a retired room id to the room this device belongs in now (or null if it was removed). */
  private resolveRoom(roomId: string, deviceId: string): string | null {
    let id = roomId;
    for (let hops = 0; hops < 20; hops++) {
      const r = this.retired.get(id);
      if (!r) return id;
      if (!r.keep.includes(deviceId)) return null;
      id = r.next;
    }
    return null;
  }

  /**
   * Move the devices in `keep` to a fresh room id and reset everyone else.
   * The old id stops working, so a removed device can't rejoin with it.
   */
  private wasDestroyed(roomId: string): boolean {
    let id = roomId;
    for (let hops = 0; hops < 20; hops++) {
      const r = this.retired.get(id);
      if (!r) return false;
      if (r.destroyed) return true;
      id = r.next;
    }
    return false;
  }

  private rotate(oldRoom: string, keep: Set<string>, destroyed = false, leaver?: string, destroyedBy?: string) {
    const next = newRoomId();
    const devs = this.roomDevices.get(oldRoom) ?? new Map<string, Known>();
    const kept = new Map([...devs].filter(([d]) => keep.has(d)));
    this.retired.set(oldRoom, { next, keep: [...kept.keys()], at: this.now(), ...(destroyed ? { destroyed: true as const } : {}) });
    this.dirty.add(`ret:${oldRoom}`);
    this.roomDevices.delete(oldRoom);
    this.markDevices(oldRoom);
    this.roomDevices.set(next, kept); // offline devices that stay are still listed, as Offline
    this.markDevices(next);
    for (const [code, e] of this.codes) {
      if (e.roomId === oldRoom) {
        this.codes.delete(code);
        this.dirty.add(`code:${code}`);
      }
    }
    for (const c of [...(this.rooms.get(oldRoom) ?? [])]) {
      if (keep.has(c.info!.deviceId)) {
        this.enterRoom(c, next, false);
        this.send(c, { type: "room", roomId: next, reason: "rotated", keep: [...kept.keys()] });
      } else {
        this.leave(c); // drop it from the room now; it reconnects with its own fresh room
        if (c.info!.deviceId !== leaver) this.send(c, destroyed ? { type: "room-destroyed", ...(destroyedBy ? { by: destroyedBy } : {}) } : { type: "room-reset" });
      }
      this.opts.onConnChange?.(c);
    }
    this.rooms.delete(oldRoom);
    this.broadcastPeers(next);
  }

  private newCode() {
    for (;;) {
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      if (!this.codes.has(code)) return code;
    }
  }

  /** Why this device can't open another tab in the room, if it can't. `replaced`: the socket it takes over. */
  private roomFull(roomId: string, deviceId: string, replaced?: Conn): string | null {
    const devs = this.roomDevices.get(roomId);
    if (devs && !devs.has(deviceId) && devs.size >= MAX_DEVICES) return `This room already has ${MAX_DEVICES} devices. Remove one first.`;
    const conns = [...(this.rooms.get(roomId) ?? [])].filter((o) => o !== replaced);
    if (conns.length >= MAX_CONNS || conns.filter((o) => o.info?.deviceId === deviceId).length >= MAX_CONNS_PER_DEVICE) {
      return "PassBin is open in too many tabs in this room. Close some and reload the page.";
    }
    return null;
  }

  /** Count one more `what` from this network; true if that is over `max` in the current minute. */
  private limited(what: string, ip: string, max: number) {
    const key = `${what}|${networkOf(ip)}`;
    const now = this.now();
    const a = this.attempts.get(key);
    if (!a || now - a.windowStart > 60_000) {
      this.attempts.set(key, { count: 1, windowStart: now });
      return false;
    }
    return ++a.count > max;
  }

  /** How many `what` there were in the current minute, from everyone together. */
  private count(what: string) {
    const a = this.attempts.get(`${what}|`);
    return a && this.now() - a.windowStart <= 60_000 ? a.count : 0;
  }
}

/** What limits count by: the IPv4 address, or the /64 of an IPv6 one (one customer has all 2^64 of them). */
export function networkOf(ip: string): string {
  const v4 = ip.match(/^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4) return v4[1]!;
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("%")[0]!.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const all = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return all.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, "")).join(":");
}

const str = (v: unknown, max = 64): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** 128-bit random room id, base64url. Uses Web Crypto (Node 20+ and Workers). */
export function newRoomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Uniform random integer in [0, max), max <= 2^32. */
function randomInt(max: number): number {
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < limit) return buf[0]! % max;
  }
}
