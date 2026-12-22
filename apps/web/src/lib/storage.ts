import type { DeviceInfo, DeviceProof } from "@passbin/protocol";
import { uid } from "./id";

const DEVICE_KEY = "passbin:device"; // one identity per browser, shared by all its tabs
export const ROOM_KEY = "passbin:roomId";
const TOMBSTONES_KEY = "passbin:deleted";

const ADJ = ["Blue", "Swift", "Quiet", "Amber", "Lucky", "Brave", "Calm", "Rapid", "Silver", "Sunny", "Bold", "Mint"];
const ANIMAL = ["Fox", "Otter", "Panda", "Falcon", "Koala", "Lynx", "Heron", "Badger", "Orca", "Gecko", "Bison", "Wren"];
const pick = (a: string[]) => a[Math.floor(Math.random() * a.length)]!;

function platform() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "Android";
  if (/iPhone|iPad/i.test(ua)) return "iPhone";
  if (/Mac/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Linux/i.test(ua)) return "Linux";
  return "Browser";
}

/** This browser's device identity, created once and shared by every tab. */
export function loadDevice(): DeviceInfo {
  const { secret: _, ...device } = loadIdentity(); // the secret stays out of everything other devices get
  return device;
}

/** Device id plus the secret that proves it to the server (host-only changes, reconnects). */
export function deviceProof(): DeviceProof {
  const { deviceId, secret } = loadIdentity();
  return { deviceId, secret };
}

type Identity = DeviceInfo & { secret: string };
function loadIdentity(): Identity {
  try {
    const d = JSON.parse(localStorage.getItem(DEVICE_KEY) ?? "null") as (DeviceInfo & { secret?: string }) | null;
    if (d?.deviceId && d.name) {
      if (d.secret) return d as Identity;
      const upgraded = { ...d, secret: uid() }; // from before devices had one
      localStorage.setItem(DEVICE_KEY, JSON.stringify(upgraded));
      return upgraded;
    }
  } catch {
    /* fall through */
  }
  const d = { deviceId: uid(), name: `${platform()} · ${pick(ADJ)} ${pick(ANIMAL)}`, secret: uid() };
  localStorage.setItem(DEVICE_KEY, JSON.stringify(d));
  return d;
}

export function newRoomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16)); // 128-bit capability
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** This browser's private room. Created on first visit; replaced only by pairing. */
export function loadOrCreateRoomId(): string {
  let id = localStorage.getItem(ROOM_KEY);
  if (!id || !/^[A-Za-z0-9_-]{22,64}$/.test(id)) {
    id = newRoomId();
    localStorage.setItem(ROOM_KEY, id);
  }
  return id;
}
export const saveRoomId = (roomId: string) => localStorage.setItem(ROOM_KEY, roomId);

/**
 * Ids deleted anywhere in a room, so a sync from a peer does not bring them back.
 * Kept per room: a delete in one room never touches another room's items.
 */
const tombKey = (roomId: string) => `${TOMBSTONES_KEY}:${roomId}`;
export function loadTombstones(roomId: string): Set<string> {
  try {
    // Before 0.3 tombstones were global: they belong to the room this browser was in.
    const legacy = localStorage.getItem(TOMBSTONES_KEY);
    if (legacy !== null) {
      if (localStorage.getItem(tombKey(roomId)) === null) localStorage.setItem(tombKey(roomId), legacy);
      localStorage.removeItem(TOMBSTONES_KEY);
    }
    return new Set(JSON.parse(localStorage.getItem(tombKey(roomId)) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}
export const clearTombstones = (roomId: string) => localStorage.removeItem(tombKey(roomId));
export function saveTombstones(roomId: string, ids: Set<string>) {
  localStorage.setItem(tombKey(roomId), JSON.stringify([...ids].slice(-2000)));
}
/** The room got a new id (a device was removed): its tombstones follow it. */
export function moveTombstones(from: string, to: string) {
  const v = localStorage.getItem(tombKey(from));
  if (v === null) return;
  if (localStorage.getItem(tombKey(to)) === null) localStorage.setItem(tombKey(to), v);
  localStorage.removeItem(tombKey(from));
}

/**
 * Room id rotations (old id -> new id) this browser saw. The same group of devices keeps its
 * inbox across a rotation; any other room change starts from that room's own data.
 */
const ROTATIONS_KEY = "passbin:rotations";
type Rotation = [from: string, to: string, keep?: string[]];
function rotations(): Rotation[] {
  try {
    return JSON.parse(localStorage.getItem(ROTATIONS_KEY) ?? "[]") as Rotation[];
  } catch {
    return [];
  }
}
export function recordRotation(from: string, to: string, keep?: string[]) {
  const list = rotations().filter(([f]) => f !== from);
  list.push(Array.isArray(keep) ? [from, to, keep.filter((d) => typeof d === "string").slice(0, 50)] : [from, to]);
  localStorage.setItem(ROTATIONS_KEY, JSON.stringify(list.slice(-50)));
}
export const wasRotated = (from: string, to: string) => rotations().some(([f, t]) => f === from && t === to);
/** The device ids that stayed when the room moved to `to` (as the server said), if known. */
export const keptIn = (to: string) => rotations().find(([, t]) => t === to)?.[2];
