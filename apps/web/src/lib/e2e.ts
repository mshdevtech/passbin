// End-to-end encryption for the cloud buffer. The cloud buffer (server and storage) only
// ever sees AES-GCM ciphertext: file bytes, and every item's name, text, type, fingerprint and
// sender name. The P2P path is already encrypted by WebRTC (DTLS).
//
// Keys: each room has a 256-bit AES-GCM key. A browser keeps a keyring of every room key it
// has learned (`kid.key` strings, kid = 8 random hex chars), so files encrypted before a pairing
// or by a device that joined later stay readable. The current key encrypts new data.
// - QR / link pairing: the key rides in the URL fragment (#k=...), which browsers never send to a server.
// - 6-digit pairing: the joining device has no key yet; the room's devices send their keyring
//   over the WebRTC DataChannel (DTLS) as soon as it opens, and the joiner adopts their current key.
// - Leave this room / removed: the keyring is wiped and a new key is made.
// - A device was removed (room rotation): every device that stays makes a new current key for
//   the new room id, keeping the old ones to read older data. They swap them over the DataChannel
//   and settle on the lowest key id, so the removed device never learns the key used from then on.
//   The same keys also go over the signaling WebSocket, so devices agree even when no P2P link
//   is up. There each copy is sealed for one device: every browser has its own ECDH P-256 key
//   pair, and a box from A to B is AES-GCM under HKDF(ECDH(A, B)). The new room key is never
//   sealed with an old room key, so the removed device (which holds the old keys) can't open
//   it, not even with the server's help.
// - Device public keys are pinned per device id, first one wins. They arrive over the
//   DataChannel, or over the WebSocket with an HMAC made with a room key this browser holds
//   (so the server can't swap one in). A device that can't decrypt a cloud item asks the room
//   for the missing key ids; any device that has them and knows its public key answers.
// - Threat model: the server is honest-but-curious about who is in the room. A server that
//   actively lies about membership or about WebRTC fingerprints is the next roadmap item
//   (verifying the 6-digit exchange).
//
// Format of an encrypted blob or string: "PBE1" | kid (4 bytes) | IV (12 bytes) | ciphertext + tag.
// Pages served over plain http on a LAN IP have no crypto.subtle: they skip encryption (and
// can't read encrypted cloud items); the footer says so.
import { ENC_OVERHEAD, type InboxItem } from "@passbin/protocol";

const STORE = "passbin.keys";
const PENDING = "passbin.keyPending"; // joined by code, waiting for the room's key
const MAGIC = [0x50, 0x42, 0x45, 0x31]; // "PBE1"

export const e2eAvailable = typeof crypto !== "undefined" && !!crypto.subtle && window.isSecureContext;

/** keys: kid -> base64url raw key. room: the room id the current key was made for (after a rotation). */
type Ring = { current: string; keys: Record<string, string>; room?: string };

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const KID_RE = /^[0-9a-f]{8}$/;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

function newEntry(): [string, string] {
  return [hex(crypto.getRandomValues(new Uint8Array(4))), b64(crypto.getRandomValues(new Uint8Array(32)))];
}

function load(): Ring {
  try {
    const r = JSON.parse(localStorage.getItem(STORE) ?? "") as Ring;
    if (r.keys[r.current]) return r;
  } catch {
    /* make one */
  }
  const [kid, key] = newEntry();
  const r = { current: kid, keys: { [kid]: key } };
  localStorage.setItem(STORE, JSON.stringify(r));
  return r;
}
const save = (r: Ring) => localStorage.setItem(STORE, JSON.stringify(r));

/** "kid.key" of the current room key, for the QR link fragment. */
export const currentKey = () => {
  const r = load();
  return `${r.current}.${r.keys[r.current]}`;
};
export const currentKid = () => load().current;
/** The room id the current key belongs to, if it was made for one (see rotateKey). */
export const currentKeyRoom = () => load().room;

/** Every key this browser knows, for another device of the room. */
export const exportRing = () => Object.entries(load().keys).map(([k, v]) => `${k}.${v}`);

const parse = (s: unknown): [string, string] | null => {
  if (typeof s !== "string") return null;
  const [kid, key] = s.split(".");
  return kid && key && KID_RE.test(kid) && KEY_RE.test(key) ? [kid, key] : null;
};

/**
 * Take in keys from another device of the room. Returns true if anything changed. The current
 * key switches when this browser just joined by code (or `adopt` is set, from a QR link), or
 * when the sender's current key was made for the room this browser is in (`keyRoom` equals
 * `myRoom`) and this browser has none for it yet, or a higher key id for it (both made one).
 */
export function mergeKeys(ring: unknown[], current?: unknown, adopt = false, keyRoom?: unknown, myRoom?: string): boolean {
  const r = load();
  let changed = false;
  for (const s of [...ring, current].slice(0, 200)) {
    const e = parse(s);
    if (e && !r.keys[e[0]]) {
      r.keys[e[0]] = e[1];
      changed = true;
    }
  }
  const cur = parse(current);
  const forRoom = typeof keyRoom === "string" && !!myRoom && keyRoom === myRoom;
  if (cur && (adopt || localStorage.getItem(PENDING))) {
    if (r.current !== cur[0]) {
      r.current = cur[0];
      changed = true;
    }
    const room = forRoom ? keyRoom : undefined;
    if (r.room !== room) {
      r.room = room;
      changed = true;
    }
    localStorage.removeItem(PENDING);
  } else if (cur && forRoom && r.current !== cur[0] && (r.room !== myRoom || cur[0] < r.current)) {
    r.current = cur[0];
    r.room = myRoom;
    changed = true;
  }
  if (changed) save(r);
  return changed;
}

/** Joined a room by 6-digit code: adopt the first room key a peer sends. */
export const markPendingKey = () => localStorage.setItem(PENDING, "1");
export const keyPending = () => !!localStorage.getItem(PENDING);

/**
 * A device was removed and the room moved to `roomId`: make a new current key for it, unless
 * this browser already has one (another tab made it, or a peer's arrived first). Older keys
 * stay, so data encrypted before still opens. Returns true if a key was made.
 */
export function rotateKey(roomId: string): string | null {
  const r = load();
  if (r.room === roomId || localStorage.getItem(PENDING)) return null;
  const prev = r.current;
  const [kid, key] = newEntry();
  r.keys[kid] = key;
  r.current = kid;
  r.room = roomId;
  save(r);
  return prev;
}

/** Ids of every key this browser holds. */
export const knownKids = () => Object.keys(load().keys);

/** The key id an encrypted item or blob was sealed with (from its "PBE1" header). */
export function kidOf(enc: string): string | null {
  try {
    const b = unb64(enc);
    return isSealed(b) ? hex(b.subarray(4, 8)) : null;
  } catch {
    return null;
  }
}

export type KeysBox = { current: string; ring: string[]; room?: string };
const keysBox = (): KeysBox => {
  const r = load();
  return { current: `${r.current}.${r.keys[r.current]}`, ring: exportRing(), room: r.room };
};

// ---- device key pairs (ECDH P-256) ------------------------------------------------------

const DEVKEY = "passbin.devkey";
const PINS = "passbin.pins";
const PUB_RE = /^[A-Za-z0-9_-]{87}$/; // 65-byte uncompressed P-256 point, base64url
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

let devKeyP: Promise<{ pub: string; priv: CryptoKey }> | null = null;
/** This browser's ECDH key pair: made once, kept in localStorage like the room keys. */
function devKey() {
  devKeyP ??= (async () => {
    try {
      const k = JSON.parse(localStorage.getItem(DEVKEY) ?? "") as { pub: string; priv: JsonWebKey };
      if (PUB_RE.test(k.pub)) return { pub: k.pub, priv: await crypto.subtle.importKey("jwk", k.priv, ECDH, false, ["deriveBits"]) };
    } catch {
      /* make one */
    }
    const pair = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
    const pub = b64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    localStorage.setItem(DEVKEY, JSON.stringify({ pub, priv: await crypto.subtle.exportKey("jwk", pair.privateKey) }));
    return { pub, priv: pair.privateKey };
  })();
  devKeyP.catch(() => (devKeyP = null));
  return devKeyP;
}

/** This browser's public key (base64url), or null where there is no WebCrypto. */
export const myPub = async () => (e2eAvailable ? (await devKey()).pub : null);

function pins(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(PINS) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}
export const pinnedPub = (deviceId: string): string | undefined => pins()[deviceId];
/** Remember a device's public key. The first one seen for a device id stays. True if new. */
export function pinPub(deviceId: string, pub: unknown): boolean {
  if (typeof pub !== "string" || !PUB_RE.test(pub)) return false;
  const p = pins();
  if (p[deviceId]) return false;
  p[deviceId] = pub;
  const entries = Object.entries(p).slice(-200);
  localStorage.setItem(PINS, JSON.stringify(Object.fromEntries(entries)));
  return true;
}

/** AES-GCM key shared by this browser and the device with public key `peerPub`, for one direction. */
async function pairKey(peerPub: string, info: string) {
  const { priv } = await devKey();
  const pub = await crypto.subtle.importKey("raw", unb64(peerPub), ECDH, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const hk = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(info) },
    hk,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** This browser's room keys, sealed for device `to` only (null if its public key isn't pinned). */
export async function sealKeysFor(from: string, to: string): Promise<string | null> {
  const pub = pinnedPub(to);
  if (!e2eAvailable || !pub) return null;
  const key = await pairKey(pub, `passbin-keys|${from}|${to}`);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(keysBox()))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64(out);
}

/** Open a box sealed for this browser by device `from`; null if it isn't one, or `from`'s key isn't pinned. */
export async function openKeysFrom(from: string, self: string, box: string): Promise<KeysBox | null> {
  const pub = pinnedPub(from);
  if (!e2eAvailable || !pub) return null;
  try {
    const b = unb64(box);
    const key = await pairKey(pub, `passbin-keys|${from}|${self}`);
    const k = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, key, b.subarray(12)))) as KeysBox;
    if (typeof k.current !== "string" || !Array.isArray(k.ring)) return null;
    return k;
  } catch {
    return null;
  }
}

const hmacKey = (kid: string) => {
  const raw = load().keys[kid];
  return raw ? crypto.subtle.importKey("raw", unb64(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]) : null;
};
const pubMsg = (deviceId: string, pub: string) => new TextEncoder().encode(`passbin-pub|${deviceId}|${pub}`);

/**
 * This browser's public key for the WebSocket, with an HMAC under the current room key. A device
 * that just joined by code has no room key yet: it says so (kid "pending", no HMAC), and the
 * room's devices take its key on first use (see pinFromProof).
 */
export async function pubProof(deviceId: string): Promise<{ pub: string; kid: string; mac: string } | null> {
  if (!e2eAvailable) return null;
  const pub = (await devKey()).pub;
  if (keyPending()) return { pub, kid: "pending", mac: "-" };
  const kid = currentKid();
  const k = await hmacKey(kid);
  if (!k) return null;
  return { pub, kid, mac: b64(new Uint8Array(await crypto.subtle.sign("HMAC", k, pubMsg(deviceId, pub)))) };
}

/**
 * Pin a public key that came over the WebSocket. Normally its HMAC must check out with a room key
 * we hold. Trust on first use, without an HMAC, in the two cases a 6-digit pairing needs when no
 * P2P link comes up: the sender just joined and has no room key yet ("pending"), or this browser
 * just joined and can't check anyone's HMAC yet. Either way only for a device the room lists
 * (`listed`) and only if no key is pinned for it, so a pinned key is never replaced. As with the
 * P2P key exchange, this trusts the server during pairing; checking that is the next roadmap item.
 */
export async function pinFromProof(deviceId: string, pub: unknown, kid: unknown, mac: unknown, listed: boolean): Promise<boolean> {
  if (!e2eAvailable || typeof pub !== "string" || typeof kid !== "string" || typeof mac !== "string" || pinnedPub(deviceId)) return false;
  if (listed && (kid === "pending" || keyPending())) return pinPub(deviceId, pub);
  try {
    const k = await hmacKey(kid);
    if (!k || !(await crypto.subtle.verify("HMAC", k, unb64(mac), pubMsg(deviceId, pub)))) return false;
    return pinPub(deviceId, pub);
  } catch {
    return false;
  }
}

/** Left the room or was removed: forget every key and start a new one. */
export function resetKeys() {
  localStorage.removeItem(PENDING);
  const [kid, key] = newEntry();
  save({ current: kid, keys: { [kid]: key } });
}

const aesKeys = new Map<string, Promise<CryptoKey>>();
const aes = (kid: string) => {
  const raw = load().keys[kid];
  if (!raw) return null;
  let k = aesKeys.get(`${kid}.${raw}`);
  if (!k) {
    k = crypto.subtle.importKey("raw", unb64(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
    aesKeys.set(`${kid}.${raw}`, k);
  }
  return k;
};

async function seal(data: BufferSource, kid = currentKid()): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(kid)!, data as BufferSource));
  const out = new Uint8Array(ENC_OVERHEAD - 16 + ct.length);
  out.set(MAGIC, 0);
  out.set(Uint8Array.from(kid.match(/../g)!.map((h) => parseInt(h, 16))), 4);
  out.set(iv, 8);
  out.set(ct, 20);
  return out;
}

const isSealed = (b: Uint8Array) => b.length >= ENC_OVERHEAD && MAGIC.every((m, i) => b[i] === m);

async function open(b: Uint8Array): Promise<ArrayBuffer> {
  const key = aes(hex(b.subarray(4, 8)));
  if (!key) throw new Error("this device doesn't have the room key yet");
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(8, 20) as BufferSource }, await key, b.subarray(20) as BufferSource);
}

/** Encrypt a file for the cloud (one AES-GCM message; files there are at most 50 MB). */
export async function sealBlob(blob: Blob): Promise<Blob> {
  return new Blob([(await seal(await blob.arrayBuffer())) as BlobPart], { type: "application/octet-stream" });
}

/** Decrypt a file from the cloud. Files uploaded before encryption existed pass through. */
export async function openBlob(blob: Blob, mime?: string): Promise<Blob> {
  const b = new Uint8Array(await blob.arrayBuffer());
  if (!isSealed(b)) return new Blob([b as BlobPart], { type: mime || "application/octet-stream" });
  return new Blob([await open(b)], { type: mime || "application/octet-stream" });
}

type Secret = Pick<InboxItem, "name" | "text" | "mime" | "fp" | "from" | "format">;

/** The item as the cloud gets it: secrets encrypted, the visible fields blank. */
export async function sealItem(it: InboxItem): Promise<InboxItem> {
  if (!e2eAvailable) return it;
  const secret: Secret = { name: it.name, text: it.text, mime: it.mime, fp: it.fp, from: it.from, format: it.format };
  const enc = b64(await seal(new TextEncoder().encode(JSON.stringify(secret))));
  const out: InboxItem = { id: it.id, kind: it.kind, name: "", size: it.size, origin: it.origin, from: "", at: it.at, transport: it.transport, enc };
  if (it.kind === "text") out.text = "";
  if (it.deliveredTo) out.deliveredTo = it.deliveredTo;
  if (it.keepCloud) out.keepCloud = true; // not secret; without it a cloud text arrived labeled "Direct P2P"
  // Lets the cloud store identical files once without learning their hash.
  if (it.fp?.startsWith("sha256:")) out.fp = `keyed:${await keyed(it.fp)}`;
  return out;
}

/** The item from the cloud, decrypted; null if this device can't read it (yet). */
export async function openItem(it: InboxItem): Promise<InboxItem | null> {
  if (!it.enc) return it;
  if (!e2eAvailable) return null;
  try {
    const secret = JSON.parse(new TextDecoder().decode(await open(unb64(it.enc)))) as Secret;
    const out: InboxItem = { ...it, ...secret };
    delete out.enc;
    if (!secret.fp) delete out.fp;
    for (const k of ["text", "mime", "format"] as const) if (out[k] === undefined) delete out[k];
    return out;
  } catch {
    return null;
  }
}

/** HMAC of a fingerprint with a key derived from the current room key. */
async function keyed(fp: string) {
  const raw = unb64(load().keys[currentKid()]!);
  const k = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", new Uint8Array([...new TextEncoder().encode("passbin-fp:"), ...raw])), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(fp))));
}

/** Size of the encrypted upload of a file of `size` bytes. */
export const sealedSize = (size: number) => (e2eAvailable ? size + ENC_OVERHEAD : size);
