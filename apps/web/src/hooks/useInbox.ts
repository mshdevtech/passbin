import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ROOM_HEADER, CHUNK_SIZE, CLOUD_MAX_FILE, CLOUD_MAX_FILES, CLOUD_MAX_TEXT, CLOUD_ROOM_QUOTA, CLOUD_TTL_MS, DESTRUCT_MS,
  type ChannelCtl, type DeviceInfo, type InboxItem, type ServerMsg,
} from "@passbin/protocol";
import type { SignalingClient } from "../lib/signaling";
import type { DestroyedBy, RemoteDevice } from "./useRoom";
import { loadIce, Peer } from "../lib/peer";
import { CLOUD_URL } from "../lib/config";
import { uid } from "../lib/id";
import { db } from "../lib/db";
import { clearTombstones, deviceProof, keptIn, loadTombstones, moveTombstones, saveTombstones, wasRotated } from "../lib/storage";
import { errorText, toast } from "../lib/toast";
import { CloudError, cloudEnabled, downloadFile, pushRoom, uploadFile, type Unreadable } from "../lib/cloud";
import { currentKey, currentKeyRoom, exportRing, keyPending, knownKids, mergeKeys, myPub, openKeysFrom, pinFromProof, pinPub, pinnedPub, pubProof, rotateKey, sealKeysFor } from "../lib/e2e";
import { fingerprint } from "../lib/fingerprint";
import { sasEmoji } from "../lib/sas";
import { reloadConfirmed } from "../lib/reload";

const HIGH_WATER = 8 * 1024 * 1024; // keep up to this many bytes queued in the DataChannel
const LOW_WATER = 1 * 1024 * 1024; // refill when it drains below this (bufferedamountlow, no polling)
const SLAB = 2 * 1024 * 1024; // read the file in slabs this big, then slice them into messages in memory
const MAX_MESSAGE = 256 * 1024; // largest DataChannel message we send, if the peer's SCTP allows it
const MAX_STORED_FILE = 500 * 1024 * 1024; // bigger files stay in memory only until reload
/** Own files whose cloud upload was cut short (tab closed, network) are retried at most this often. */
const UPLOAD_RETRY_MS = 60_000;
export const QUOTA_MB = Math.round(CLOUD_ROOM_QUOTA / 1024 / 1024);

export type { InboxItem };

/** Live, per-tab state of a file transfer (not persisted). */
export type Progress = {
  dir: "in" | "out";
  bytes: number;
  size: number;
  status: "connecting" | "waiting" | "queued" | "active" | "sent" | "failed"; // queued: behind another transfer; sent: bytes out, awaiting the ACK
  via?: "cloud"; // moving to or from the cloud buffer instead of a peer
  error?: string;
  rate?: number; // bytes per second, smoothed (P2P and cloud downloads)
  path?: NetPath; // how the P2P link is routed
  pathDetail?: string; // e.g. "host → prflx 192.168.0.12", for the tooltip
};

/** Route of a P2P link, from the selected ICE candidate pair. */
export type NetPath = "lan" | "wan" | "relay";

/** This tab's cloud upload of one of its files (not persisted; a finished upload shows as item.cloudUntil). */
/** The direct (P2P) link to one device, as the devices menu shows it. */
export type LinkInfo = { state: "open" | "connecting" | "failed"; rtt?: number; emoji?: string[] };

export type CloudSave =
  | { status: "saving"; bytes: number; size: number }
  | { status: "failed"; error: string }
  | { status: "quota" }; // the room's cloud storage is full: this file stays P2P only

type TabMsg =
  | { type: "reset"; purge?: boolean }
  | { type: "upsert"; item: InboxItem; room: string }
  | { type: "delete"; ids: string[]; room: string }
  | { type: "blob"; id: string };

class UnreadableFile extends Error {}

/**
 * The room's shared inbox.
 * - Items (text, links, file metadata) are kept in IndexedDB and exchanged with every peer
 *   when a data channel opens, so a newly paired device sees the whole history at once.
 * - A sent file is always added locally first. Its bytes are pushed to each other device
 *   online at send time, retrying whenever that device's connection comes back; devices
 *   that join later fetch the bytes on demand from any peer that has them.
 * - Deletes apply room-wide; tombstones stop a sync from bringing items back.
 * - Everything is scoped to the current room: items and tombstones are stored per room, and
 *   moving to another room swaps the whole in-memory state, so rooms never mix.
 * - Tabs of the same browser share IndexedDB and stay in step over a BroadcastChannel.
 * - Peer connections heal themselves: a dead link is replaced as soon as it is noticed.
 * - Cloud buffer (hybrid transfer): items and tombstones are mirrored to the room's cloud copy
 *   for 24 h, so a device that comes online alone still gets the history. Every file up to
 *   50 MB is uploaded right away, in parallel with the P2P push, and stays in the cloud until
 *   it is deleted or expires (24 h), so it can be downloaded after the sender's tab is gone.
 *   Bigger files are P2P only. Download prefers the local copy, then the cloud, then a peer.
 */
export function useInbox(client: SignalingClient | null, self: DeviceInfo, connId: string, devices: RemoteDevice[], roomId: string, hostId: string) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [available, setAvailable] = useState<Record<string, string[]>>({}); // item id -> connIds that have the bytes
  const [saves, setSaves] = useState<Record<string, CloudSave>>({});
  const [, setLinkVersion] = useState(0); // re-render when a data channel opens or closes

  const itemsRef = useRef<InboxItem[]>([]);
  const broadcastRef = useRef<(ctl: ChannelCtl) => void>(() => {});
  itemsRef.current = items;
  const hostRef = useRef(hostId);
  hostRef.current = hostId;
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const blobs = useRef(new Map<string, Blob>()); // bytes this tab can serve / download
  const tombstones = useRef(loadTombstones(roomId));
  const peers = useRef(new Map<string, Peer>()); // connId -> Peer
  const queues = useRef(new Map<string, Promise<void>>()); // one byte stream at a time per peer
  const pending = useRef(new Map<string, Set<string>>()); // item id -> deviceIds still owed the bytes
  const inflight = useRef(new Set<string>()); // `${itemId}|${deviceId}` queued or being sent
  const started = useRef(new Set<string>()); // `${itemId}|${deviceId}` whose bytes are moving now
  const sentBytes = useRef(new Map<string, Map<string, number>>()); // item -> deviceId -> bytes
  /** `${itemId}|${deviceId}` -> bytes the receiver confirmed ("recv"), and when it last moved. */
  const received = useRef(new Map<string, { bytes: number; at: number }>());
  const tab = useRef<BroadcastChannel | null>(null);
  const generation = useRef(0); // bumps on reset, so a history load that started earlier is dropped
  const ownBlobIds = useRef(new Set<string>()); // files sent from this device (bytes kept across room changes)
  const roomRef = useRef(roomId);
  roomRef.current = roomId;
  const availableRef = useRef<Record<string, string[]>>({});
  /** Item id -> the sender's connection that said it has no bytes for its own file any more. */
  const goneRef = useRef<Record<string, string>>({});
  /** The room's saved items and files are in memory. Links can open earlier than that. */
  const loaded = useRef(false);
  // Cloud buffer state for the current room.
  const [cloudOk, setCloudOk] = useState(false); // the last cloud sync worked
  const [unreadable, setUnreadable] = useState(0); // cloud items this device has no key for (yet)
  const lastAsk = useRef(0);
  const [destructAt, setDestructAtState] = useState<number | null>(() => Number(localStorage.getItem("passbin.destructAt")) || null);
  const cloudSeen = useRef(new Set<string>()); // item ids the cloud copy has (or refused): not pushed again
  const cloudDeleted = useRef(new Set<string>()); // tombstones the cloud copy has
  const uploads = useRef(new Map<string, number>()); // item id -> bytes uploaded so far
  const uploadFailedAt = useRef(new Map<string, number>());
  const cloudFetching = useRef(new Set<string>());
  const cloudQueue = useRef<Promise<void>>(Promise.resolve());
  const syncing = useRef<Promise<void> | null>(null);
  const syncAgain = useRef(false);

  const setSave = useCallback((id: string, v: CloudSave | null) => {
    setSaves((cur) => {
      const next = { ...cur };
      if (v) next[id] = v;
      else delete next[id];
      return next;
    });
  }, []);

  const setProg = useCallback((id: string, p: Progress | null) => {
    setProgress((cur) => {
      const next = { ...cur };
      if (p) next[id] = p;
      else delete next[id];
      return next;
    });
  }, []);

  // Transfer speed (smoothed) and link route, per transfer key, shown next to the progress.
  const rates = useRef(new Map<string, { t: number; b: number; rate: number }>());
  const paths = useRef(new Map<string, { kind: NetPath; detail: string }>()); // connId -> route of its link
  const rateOf = (key: string, bytes: number): number | undefined => {
    const now = performance.now();
    const r = rates.current.get(key);
    if (!r || bytes < r.b) {
      rates.current.set(key, { t: now, b: bytes, rate: 0 });
      return undefined;
    }
    const dt = (now - r.t) / 1000;
    if (dt < 0.4) return r.rate || undefined;
    const inst = (bytes - r.b) / dt;
    r.rate = r.rate ? r.rate * 0.6 + inst * 0.4 : inst;
    r.t = now;
    r.b = bytes;
    return r.rate;
  };
  /** Look up how a link is routed (once per connection) and remember it. */
  const probePath = (conn: string) => {
    const peer = peers.current.get(conn);
    if (!peer || paths.current.has(conn)) return;
    void peer.path().then((p) => {
      if (p) paths.current.set(conn, p);
    });
  };

  const deviceOf = (conn: string) => devicesRef.current.find((d) => d.conns.includes(conn));
  const isOpen = (conn: string) => peers.current.get(conn)?.channel.readyState === "open";

  // ---- local store -----------------------------------------------------
  /**
   * Add new items, or merge what may change in one we have: a later `cloudUntil` (bytes
   * uploaded to the cloud buffer), a later `at` (re-sent, moves to the top) and a fingerprint.
   */
  const addItems = useCallback((incoming: InboxItem[], fromTab = false) => {
    const known = new Map(itemsRef.current.map((x) => [x.id, x]));
    const fresh = new Map<string, InboxItem>();
    const updated = new Map<string, InboxItem>();
    for (const it of incoming) {
      if (tombstones.current.has(it.id)) continue;
      const cur = updated.get(it.id) ?? known.get(it.id) ?? fresh.get(it.id);
      if (!cur) {
        fresh.set(it.id, it);
        continue;
      }
      // Items are immutable except for their cloud copy, a re-send ("bump": newer `at`) and a late fingerprint.
      let next: InboxItem | null = null;
      if ((it.cloudUntil ?? 0) > (cur.cloudUntil ?? 0)) next = { ...cur, transport: "cloud", cloudUntil: it.cloudUntil };
      if (it.at > cur.at) next = { ...(next ?? cur), at: it.at };
      if (it.fp && !cur.fp) next = { ...(next ?? cur), fp: it.fp };
      const gained = it.deliveredTo?.filter((d) => !cur.deliveredTo?.includes(d));
      if (gained?.length) next = { ...(next ?? cur), deliveredTo: [...(next ?? cur).deliveredTo ?? [], ...gained] };
      if (!next) continue;
      if (fresh.has(it.id)) fresh.set(it.id, next);
      else updated.set(it.id, next);
    }
    if (!fresh.size && !updated.size) return [];
    const changed = [...fresh.values(), ...updated.values()];
    itemsRef.current = [...itemsRef.current.map((x) => updated.get(x.id) ?? x), ...fresh.values()].sort((a, b) => b.at - a.at);
    setItems(itemsRef.current);
    // A file whose bytes are already stored here (sent from this device earlier, or saved by
    // a sibling tab) is downloadable right away, even if its entry just arrived by sync.
    for (const it of fresh.values()) {
      if (it.kind !== "file" || blobs.current.has(it.id)) continue;
      void db.getBlob(it.id).then((b) => {
        if (b && itemsRef.current.some((x) => x.id === it.id) && !blobs.current.has(it.id)) {
          blobs.current.set(it.id, b);
          setUrls((u) => (u[it.id] ? u : { ...u, [it.id]: URL.createObjectURL(b) }));
          broadcastRef.current({ t: "have", id: it.id });
          markDeliveredRef.current([it.id], "retroactive");
        }
      }, () => {});
    }
    if (!fromTab) {
      for (const it of changed) {
        db.putItem(it, roomRef.current).catch((e) => toast(`Couldn't save "${it.name.slice(0, 40)}" on this device: ${errorText(e)}`));
        tab.current?.postMessage({ type: "upsert", item: it, room: roomRef.current } satisfies TabMsg);
      }
    }
    return [...fresh.values()];
  }, []);

  /** The cloud no longer has this file's bytes (expired or deleted there). */
  const forgetCloud = useCallback((id: string) => {
    const cur = itemsRef.current.find((x) => x.id === id);
    if (!cur?.cloudUntil) return;
    const next: InboxItem = { ...cur, transport: "p2p" };
    delete next.cloudUntil;
    itemsRef.current = itemsRef.current.map((x) => (x.id === id ? next : x));
    setItems(itemsRef.current);
    void db.putItem(next, roomRef.current).catch(() => {});
  }, []);

  const attachBlob = useCallback((id: string, blob: Blob) => {
    blobs.current.set(id, blob);
    setUrls((u) => (u[id] ? u : { ...u, [id]: URL.createObjectURL(blob) }));
  }, []);

  const broadcastCtl = useCallback((ctl: ChannelCtl) => {
    const s = JSON.stringify(ctl);
    for (const p of peers.current.values()) if (p.channel.readyState === "open") p.channel.send(s);
  }, []);
  broadcastRef.current = broadcastCtl;

  /**
   * Send this browser's room keys to every open link of a device that is in the room now. A
   * removed device's link can stay open for a moment after a rotation: it never gets them.
   */
  const clientRef = useRef(client);
  clientRef.current = client;
  const keysCtl = (): ChannelCtl => ({ t: "keys", current: currentKey(), ring: exportRing(), room: currentKeyRoom() });
  const sendKeys = useCallback(() => {
    const s = JSON.stringify(keysCtl());
    const ok = new Set(keyTargets());
    for (const [conn, p] of peers.current) {
      const d = deviceOf(conn);
      if (p.channel.readyState === "open" && d && ok.has(d.deviceId)) p.channel.send(s);
    }
  }, []);
  const selfDevice = useRef(self.deviceId);
  selfDevice.current = self.deviceId;
  /**
   * Right after a rotation the device list can still show the removed device for a moment.
   * Those devices get no keys until a device list without them arrives; if one shows up again
   * after that, it was paired again and is a member like any other.
   */
  const staleDevices = useRef(new Set<string>());
  /** Devices a sealed copy of our keys may go to: in the room now, minus ones just removed. */
  const keyTargets = (only?: string[]) => {
    const listed = devicesRef.current.map((d) => d.deviceId).filter((d) => !staleDevices.current.has(d));
    return (only ?? listed).filter((d) => d !== selfDevice.current && listed.includes(d));
  };
  /**
   * The same keys over the signaling WebSocket, so devices agree on keys even without a working
   * P2P link: one box per device, sealed with a key only that device and this one can derive
   * (ECDH). Never sealed with an old room key, so a removed device can't open it.
   */
  const sendKeysWs = useCallback(async (only?: string[]) => {
    const boxes: Record<string, string> = {};
    for (const d of keyTargets(only)) {
      const box = await sealKeysFor(selfDevice.current, d).catch(() => null);
      if (box) boxes[d] = box;
    }
    if (Object.keys(boxes).length) clientRef.current?.send({ type: "room-keys", boxes });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /** Tell the room this browser's public key, with an HMAC under the room keys we hold (newest first). */
  const announcePub = useCallback(async () => {
    const proof = await pubProof(selfDevice.current).catch(() => null);
    if (proof) clientRef.current?.send({ type: "device-pub", ...proof });
  }, []);
  const cloudSyncRef = useRef<() => void>(() => {});
  /** Boxes that came before their sender's public key: opened once it's pinned. */
  const unopened = useRef(new Map<string, string>());
  /** Keys sealed for this device by another one: take them in, pass on what changed. */
  const onRoomKeys = useCallback(async (from: string, box: string) => {
    if (!pinnedPub(from)) {
      unopened.current.set(from, box);
      void announcePub(); // it answers with its own public key
      return;
    }
    const k = await openKeysFrom(from, selfDevice.current, box);
    if (!k) return; // not for us
    if (!mergeKeys(k.ring, k.current, false, k.room, roomRef.current)) return;
    sendKeys();
    void sendKeysWs();
    void announcePub(); // now with an HMAC under the room key
    cloudSyncRef.current();
  }, [sendKeys, sendKeysWs, announcePub]);
  /** A device's public key over the WebSocket: pin it if it checks out, answer with ours and our keys. */
  const onDevicePub = useCallback(async (msg: { deviceId: string; pub: string; kid: string; mac: string }) => {
    const listed = devicesRef.current.some((d) => d.deviceId === msg.deviceId);
    if (!(await pinFromProof(msg.deviceId, msg.pub, msg.kid, msg.mac, listed))) return;
    void announcePub();
    if (!keyPending()) void sendKeysWs([msg.deviceId]);
    const box = unopened.current.get(msg.deviceId);
    if (box) {
      unopened.current.delete(msg.deviceId);
      void onRoomKeys(msg.deviceId, box);
    }
  }, [announcePub, sendKeysWs, onRoomKeys]);
  /**
   * Another device can't decrypt some cloud items. If we hold a missing key and know its public
   * key, send our keys sealed for it. If we sent one of those items and can't help it (or it
   * keeps asking), say so here: the item looks sent, but that device can't open it.
   */
  const asked = useRef(new Map<string, { n: number; first: number; warned: number }>());
  const onKeysWanted = useCallback((msg: { deviceId: string; has: string[]; missing: string[]; itemIds: string[] }) => {
    const mine = new Set(knownKids());
    const canHelp = msg.missing.some((k) => mine.has(k)) && !!pinnedPub(msg.deviceId) && keyTargets([msg.deviceId]).length > 0;
    if (canHelp) void sendKeysWs([msg.deviceId]);
    else void announcePub(); // it may not know our public key yet; it announces its own back
    const own = msg.itemIds.map((id) => itemsRef.current.find((x) => x.id === id)).filter((x): x is InboxItem => !!x && x.origin === self.deviceId);
    if (!own.length) return;
    const now = Date.now();
    let a = asked.current.get(msg.deviceId);
    if (!a || now - a.first > 120_000) asked.current.set(msg.deviceId, (a = { n: 0, first: now, warned: a?.warned ?? 0 }));
    a.n++;
    if (canHelp && a.n < 3) return; // keys are on their way
    if (now - a.warned < 300_000) return;
    a.warned = now;
    const dev = devicesRef.current.find((d) => d.deviceId === msg.deviceId)?.name ?? "A paired device";
    const what = own.length === 1 ? `"${own[0]!.name.slice(0, 40)}"` : `${own.length} of your items`;
    toast(`${dev} can't decrypt ${what}: it doesn't have this room's key. Keep PassBin open on both devices, or remove it and pair it again.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendKeysWs, announcePub, self.deviceId]);
  useEffect(() => {
    if (!client) return;
    return client.on((msg) => {
      if (msg.type === "room-keys") void onRoomKeys(msg.deviceId, msg.box);
      else if (msg.type === "device-pub") void onDevicePub(msg);
      else if (msg.type === "keys-wanted") onKeysWanted(msg);
      else if (msg.type === "peers") void announcePub(); // (re)connected or the room changed: say who we are
    });
  }, [client, onRoomKeys, onDevicePub, onKeysWanted, announcePub]);

  /** Room auto-destruct, as the cloud copy reports it: remember it (the timer below wipes the inbox). */
  const applyDestructRef = useRef((at: number | null) => {
    if (at) localStorage.setItem("passbin.destructAt", String(at));
    else localStorage.removeItem("passbin.destructAt");
    setDestructAtState(at);
  });

  /** Record that `deviceId` saved these files (from an ACK), immutably, and log the result. */
  const applyDelivered = useCallback(
    (deviceId: string, ids: string[], via: string) => {
      const updates: InboxItem[] = [];
      for (const id of ids) {
        const cur = itemsRef.current.find((x) => x.id === id);
        if (!cur || cur.deliveredTo?.includes(deviceId)) continue;
        updates.push({ ...cur, deliveredTo: [...(cur.deliveredTo ?? []), deviceId] });
      }
      if (updates.length) addItems(updates);
      for (const it of updates) {
        if (it.origin !== self.deviceId) continue;
        const roster = devicesRef.current.map((d) => d.deviceId);
        console.info("[PassBin ACK] sender received", { via, item: it.id, name: it.name, from: deviceId, deliveredTo: it.deliveredTo, paired: roster, missing: roster.filter((d) => !it.deliveredTo?.includes(d)) });
      }
    },
    [addItems, self.deviceId],
  );
  /**
   * file-delivered ACK: this device saved a file someone else sent. Recorded in the item's
   * `deliveredTo` (synced to peers and the cloud copy), so the sender can tell it's safe to close.
   */
  const markDelivered = useCallback(
    (ids: string[], why: "saved" | "retroactive") => {
      const mine = ids.filter((id) => {
        const cur = itemsRef.current.find((x) => x.id === id);
        // Files once their bytes are saved here; texts as soon as they arrive.
        return !!cur && cur.origin !== self.deviceId && (cur.kind === "text" || blobs.current.has(id));
      });
      if (!mine.length) return;
      const fresh = mine.filter((id) => !itemsRef.current.find((x) => x.id === id)?.deliveredTo?.includes(self.deviceId));
      applyDelivered(self.deviceId, mine, "self");
      // Every path at once, so the ACK survives a DataChannel that closes right after the transfer:
      // 1. peers over the DataChannel, 2. the room over the signaling WebSocket,
      // 3. the room's cloud copy (persisted, for devices that are offline now).
      for (const id of mine) broadcastCtl({ t: "delivered", id, deviceId: self.deviceId });
      clientRef.current?.send({ type: "file-delivered", itemIds: mine });
      for (const id of fresh) cloudSeen.current.delete(id);
      if (fresh.length) cloudSyncRef.current();
      console.info(`[PassBin ACK] file-delivered sent (${why})`, { device: self.deviceId, items: mine, newlyRecorded: fresh.length });
    },
    [applyDelivered, broadcastCtl, self.deviceId],
  );
  const markDeliveredRef = useRef(markDelivered);
  markDeliveredRef.current = markDelivered;

  /** We now hold a file's bytes: show Download, persist, tell tabs and peers. */
  const storeBlob = useCallback(
    (id: string, blob: Blob, name: string) => {
      attachBlob(id, blob); // Download + "Saved on this device" right away (functional state update)
      broadcastCtl({ t: "have", id });
      if (blob.size > MAX_STORED_FILE) return markDelivered([id], "saved"); // kept in memory only
      // ACK only once the bytes are safely in IndexedDB: then the sender can close and the file
      // survives a reload or the phone suspending this tab. Until then: "Saving on this device…".
      const theirs = itemsRef.current.find((x) => x.id === id)?.origin !== self.deviceId;
      if (theirs) {
        setProg(id, { dir: "in", bytes: blob.size, size: blob.size, status: "sent" });
        void navigator.storage?.persist?.().catch(() => {}); // ask the browser not to evict it
      }
      const t0 = performance.now();
      db.putBlob(id, blob, (b) => theirs && setProg(id, { dir: "in", bytes: b, size: blob.size, status: "sent" })).then(
        () => {
          console.info("[PassBin ACK] receiver saved to IndexedDB", { item: id, name, bytes: blob.size, ms: Math.round(performance.now() - t0) });
          tab.current?.postMessage({ type: "blob", id } satisfies TabMsg);
          if (theirs) setProg(id, null);
          markDelivered([id], "saved");
        },
        (e) => {
          console.warn("[PassBin ACK] receiver could not save", { item: id, name, error: errorText(e) });
          if (!theirs) return;
          setProg(id, { dir: "in", bytes: 0, size: blob.size, status: "failed", error: `couldn't save on this device (${errorText(e)}) — Download it now` });
          broadcastCtl({ t: "save-failed", id, error: errorText(e) });
          toast(`Couldn't save "${name}" on this device (${errorText(e)}). Download it now: it's lost on reload, and the sender still has it.`);
        },
      );
    },
    [attachBlob, broadcastCtl, markDelivered, setProg, self.deviceId],
  );

  const removeLocal = useCallback((ids: string[], fromTab = false) => {
    let changed = false;
    for (const id of ids) {
      if (!tombstones.current.has(id)) {
        tombstones.current.add(id);
        changed = true;
      }
      blobs.current.delete(id);
      pending.current.delete(id);
      sentBytes.current.delete(id);
    }
    if (changed) saveTombstones(roomRef.current, tombstones.current);
    const set = new Set(ids);
    itemsRef.current = itemsRef.current.filter((x) => !set.has(x.id));
    setItems(itemsRef.current);
    setUrls((u) => {
      const next = { ...u };
      for (const id of ids) {
        if (next[id]) URL.revokeObjectURL(next[id]!);
        delete next[id];
      }
      return next;
    });
    setProgress((p) => Object.fromEntries(Object.entries(p).filter(([id]) => !set.has(id))));
    setSaves((v) => Object.fromEntries(Object.entries(v).filter(([id]) => !set.has(id))));
    if (!fromTab) {
      for (const id of ids) {
        void db.deleteItem(id).catch(() => {});
        void db.deleteBlob(id).catch(() => {});
      }
      tab.current?.postMessage({ type: "delete", ids, room: roomRef.current } satisfies TabMsg);
    }
  }, []);

  /** Drop this room from memory: items, files, tombstones, transfers, peer connections. */
  const clearMemory = useCallback(() => {
    generation.current++;
    for (const p of peers.current.values()) p.close();
    peers.current.clear();
    queues.current.clear();
    pending.current.clear();
    inflight.current.clear();
    started.current.clear();
    sentBytes.current.clear();
    received.current.clear();
    blobs.current.clear();
    tombstones.current = new Set();
    itemsRef.current = [];
    setItems([]);
    setUrls((u) => {
      Object.values(u).forEach((x) => URL.revokeObjectURL(x));
      return {};
    });
    setProgress({});
    setAvailable({});
    availableRef.current = {};
    goneRef.current = {};
    cloudSeen.current = new Set();
    cloudDeleted.current = new Set();
    setSaves({});
  }, []);

  /** Forget the room this device is leaving: in memory and on disk (other rooms are untouched). */
  const resetLocal = useCallback((fromTab = false, purge = false) => {
    const room = roomRef.current; // still the room being left: the new id renders later
    const itemsBefore = itemsRef.current;
    clearMemory();
    if (!fromTab) {
      clearTombstones(room);
      // Files this device sent keep their bytes (hidden), so if their history comes back
      // through a future pairing, Download still works here. Clear all / Delete remove them.
      const own = new Set(itemsBefore.filter((x) => x.origin === self.deviceId).map((x) => x.id));
      const ids = new Set(itemsBefore.map((x) => x.id));
      if (purge) {
        // Room destroyed: nothing of it stays on this device, own files included.
        for (const id of ids) ownBlobIds.current.delete(id);
        applyDestructRef.current(null);
        void db
          .roomIds(room)
          .then((stored) => Promise.all([db.clearRoom(room), ...[...new Set([...stored, ...ids])].map((id) => db.deleteBlob(id))]))
          .catch(() => {});
      } else {
        void db
          .clearRoom(room)
          .then(() => db.allIds())
          .then((kept) => db.pruneBlobs((id) => kept.has(id) || own.has(id) || ownBlobIds.current.has(id)))
          .catch(() => {});
      }
      tab.current?.postMessage({ type: "reset", purge } satisfies TabMsg);
    }
  }, [self.deviceId, clearMemory]);

  /** Set by the app: the room was destroyed (a peer said so over the DataChannel, or the timer ran out). */
  const onRoomDestroyed = useRef<(announce: boolean, by?: DestroyedBy) => void>(() => {});

  /** Set below, once files can be sent. */
  const syncToRef = useRef<(conn: string) => void>(() => {});

  /** Drop all peer links (room changed) but keep the inbox. */
  const dropPeers = useCallback(() => {
    for (const p of peers.current.values()) p.close();
    peers.current.clear();
    queues.current.clear();
    inflight.current.clear();
    setAvailable({});
    availableRef.current = {};
    goneRef.current = {};
  }, []);

  /** Load one room's saved history into memory (after a reset or a room switch). */
  const loadRoom = useCallback(
    async (room: string, legacy?: boolean) => {
      const gen = generation.current;
      const stale = () => gen !== generation.current || room !== roomRef.current;
      loaded.current = false;
      let saved: InboxItem[] = [];
      try {
        // Items saved before rooms were tagged belong to the room this browser is in at startup.
        saved = (await db.roomItems<InboxItem>(room, legacy ? room : undefined)).filter((x) => x.origin && x.from);
      } catch (e) {
        toast(`Couldn't load the saved inbox: ${errorText(e)}`);
      }
      if (stale()) return;
      addItems(saved, true);
      for (const it of saved) {
        if (it.kind !== "file") continue;
        const blob = await db.getBlob(it.id).catch(() => undefined);
        if (blob && !stale()) attachBlob(it.id, blob);
      }
      if (stale()) return;
      loaded.current = true;
      // Links that opened meanwhile were told only part of it: say it all, and send what they're owed.
      for (const conn of peers.current.keys()) if (isOpen(conn)) syncToRef.current(conn);
      // Retroactive ACKs for files saved earlier (also by an older version of the app).
      markDeliveredRef.current([...blobs.current.keys(), ...itemsRef.current.filter((x) => x.kind === "text").map((x) => x.id)], "retroactive");
    },
    [addItems, attachBlob],
  );

  /**
   * The room id changed. A rotation (a device was removed) keeps the same group and inbox: its
   * stored data follows the new id. Any other change (joined another room by code or link, left,
   * was removed) swaps everything: the old room's data stays on disk under its own id and is
   * never shown, synced or served here; the new room's saved data, if any, is loaded.
   */
  const scopeRef = useRef(roomId);
  useEffect(() => {
    const prev = scopeRef.current;
    if (prev === roomId) return;
    scopeRef.current = roomId;
    if (wasRotated(prev, roomId)) {
      moveTombstones(prev, roomId);
      void db.moveRoom(prev, roomId).catch(() => {});
      // A device was removed: new data gets a key it never saw. Sent once the device list
      // no longer has the removed device (its "peers" update follows the rotation).
      // Also over the WebSocket, sealed for each device that stayed (ECDH), so they agree on
      // the new key even if no P2P link is up. The removed device can't open any of it.
      const keep = keptIn(roomId);
      if (keep) staleDevices.current = new Set(devicesRef.current.map((d) => d.deviceId).filter((d) => !keep.includes(d)));
      if (rotateKey(roomId)) {
        setTimeout(sendKeys, 1500);
        void sendKeysWs();
      }
      return;
    }
    clearMemory();
    tombstones.current = loadTombstones(roomId);
    applyDestructRef.current(null); // the new room's timer, if any, comes with its cloud copy
    void loadRoom(roomId);
  }, [roomId, clearMemory, loadRoom, sendKeys, sendKeysWs]);

  // Load history, listen to sibling tabs.
  useEffect(() => {
    void loadRoom(roomRef.current, true); // StrictMode runs this twice: addItems ignores repeats

    if ("BroadcastChannel" in window) {
      const bc = new BroadcastChannel("passbin");
      tab.current = bc;
      bc.onmessage = async ({ data }: MessageEvent<TabMsg>) => {
        // A sibling tab may still be in another room for a moment: only take what belongs here.
        if (data.type === "reset") resetLocal(true, !!data.purge);
        else if (data.type === "upsert") data.room === roomRef.current && addItems([data.item], true);
        else if (data.type === "delete") data.room === roomRef.current && removeLocal(data.ids, true);
        else if (data.type === "blob" && !blobs.current.has(data.id) && itemsRef.current.some((x) => x.id === data.id)) {
          const blob = await db.getBlob(data.id).catch(() => undefined);
          if (blob) attachBlob(data.id, blob);
        }
      };
    }
    return () => {
      tab.current?.close();
      tab.current = null;
    };
  }, [addItems, attachBlob, loadRoom, removeLocal, resetLocal]);

  // ---- pushing file bytes to devices --------------------------------------
  const showOut = useCallback(
    (id: string) => {
      const owed = pending.current.get(id);
      const size = itemsRef.current.find((x) => x.id === id)?.size ?? 0;
      if (!owed?.size) return setProg(id, null);
      const per = sentBytes.current.get(id);
      const active = [...owed].filter((d) => started.current.has(`${id}|${d}`));
      if (!active.length && [...owed].some((d) => inflight.current.has(`${id}|${d}`))) {
        // One transfer per device at a time: this file waits behind another one.
        return setProg(id, { dir: "out", bytes: 0, size, status: "queued" });
      }
      if (!active.length) {
        const names = [...owed].map((d) => devicesRef.current.find((x) => x.deviceId === d)?.name ?? "a paired device");
        return setProg(id, { dir: "out", bytes: 0, size, status: "waiting", error: `Waiting for ${names.join(", ")}` });
      }
      const bytes = Math.min(...active.map((d) => per?.get(d) ?? 0));
      const conn = devicesRef.current.find((x) => x.deviceId === active[0])?.conns.find((c) => paths.current.has(c));
      setProg(id, { dir: "out", bytes, size, status: "active", rate: rateOf(`out|${id}`, bytes), path: conn ? paths.current.get(conn)?.kind : undefined, pathDetail: conn ? paths.current.get(conn)?.detail : undefined });
    },
    [setProg],
  );

  // Sends the bytes of `id` over one connection. Resolves true when delivered.
  const sendBytes = useCallback(
    async (conn: string, id: string, blob: Blob, onProgress?: (bytes: number) => void): Promise<boolean> => {
      const peer = peers.current.get(conn);
      if (!peer || peer.channel.readyState !== "open") return false;
      const ch = peer.channel;
      ch.bufferedAmountLowThreshold = LOW_WATER;
      // Biggest message both sides' SCTP accepts, capped at 256 KB (64 KB if unknown).
      const negotiated = peer.pc.sctp?.maxMessageSize;
      const chunk = negotiated && negotiated >= CHUNK_SIZE ? Math.min(negotiated, MAX_MESSAGE) : Math.min(negotiated || CHUNK_SIZE, CHUNK_SIZE);
      probePath(conn);
      ch.send(JSON.stringify({ t: "bytes", id, size: blob.size } satisfies ChannelCtl));
      let offset = 0;
      let lastUi = 0;
      const drained = () =>
        new Promise<void>((r, reject) => {
          // No drain for 20 s: the link is stalled (ICE went quiet). Drop it so it's rebuilt
          // and the queue resumes, instead of hanging until the browser gives up.
          const t = setTimeout(() => {
            cleanup();
            console.warn("[PassBin P2P] send stalled, reconnecting", { conn });
            peer.close();
            reject(new Error("connection stalled"));
          }, 20_000);
          const cleanup = () => {
            clearTimeout(t);
            ch.removeEventListener("bufferedamountlow", done);
            ch.removeEventListener("close", done);
          };
          const done = () => {
            cleanup();
            r();
          };
          ch.addEventListener("bufferedamountlow", done);
          ch.addEventListener("close", done);
        });
      try {
        // Read the next slab while the current one is being sent, so the disk never stalls the link.
        const read = (at: number) =>
          blob.slice(at, Math.min(at + SLAB, blob.size)).arrayBuffer().catch((e) => {
            throw new UnreadableFile(errorText(e));
          });
        let next: Promise<ArrayBuffer> | null = blob.size ? read(0) : null;
        while (next) {
          const slab = new Uint8Array(await next);
          const slabEnd = offset + slab.byteLength;
          next = slabEnd < blob.size ? read(slabEnd) : null;
          for (let i = 0; i < slab.byteLength; i += chunk) {
            if (ch.readyState !== "open") throw new Error("connection closed");
            if (ch.bufferedAmount > HIGH_WATER) await drained();
            if (ch.readyState !== "open") throw new Error("connection closed");
            const part = slab.subarray(i, Math.min(i + chunk, slab.byteLength));
            ch.send(part);
            offset += part.byteLength;
            const now = performance.now();
            if (onProgress && now - lastUi > 150) {
              lastUi = now;
              onProgress(offset);
            }
          }
        }
        ch.send(JSON.stringify({ t: "end", id } satisfies ChannelCtl));
        onProgress?.(blob.size);
        return true;
      } catch (e) {
        if (ch.readyState === "open") ch.send(JSON.stringify({ t: "cancel", id } satisfies ChannelCtl));
        if (e instanceof UnreadableFile) throw e;
        return false;
      }
    },
    [],
  );

  const enqueue = useCallback((conn: string, job: () => Promise<void>) => {
    const prev = queues.current.get(conn) ?? Promise.resolve();
    queues.current.set(conn, prev.then(job).catch(() => {}));
  }, []);

  /** Resolves true once the receiver confirmed `size` bytes; false if it stays silent for 15 s or the link closes. */
  const untilReceived = (key: string, size: number, conn: string) =>
    new Promise<boolean>((resolve) => {
      const t0 = Date.now();
      const check = () => {
        const r = received.current.get(key);
        if (r && r.bytes >= size) return resolve(true);
        const ch = peers.current.get(conn)?.channel;
        if (!ch || ch.readyState !== "open") return resolve(false);
        if (Date.now() - (r?.at ?? t0) > 15_000) return resolve(false);
        setTimeout(check, 200);
      };
      check();
    });

  /** Push every file still owed to this device over one of its open connections. */
  const flushTo = useCallback(
    (deviceId: string) => {
      const dev = devicesRef.current.find((d) => d.deviceId === deviceId);
      const conn = dev?.conns.slice().sort().find(isOpen);
      if (!conn) return;
      for (const [id, owed] of pending.current) {
        const key = `${id}|${deviceId}`;
        const blob = blobs.current.get(id);
        if (!owed.has(deviceId) || !blob || inflight.current.has(key)) continue;
        inflight.current.add(key);
        showOut(id);
        peers.current.get(conn)?.channel.send(JSON.stringify({ t: "queued", ids: [id] } satisfies ChannelCtl));
        enqueue(conn, async () => {
          const name = itemsRef.current.find((x) => x.id === id)?.name ?? "file";
          started.current.add(key);
          received.current.delete(key);
          sentBytes.current.get(id)?.delete(deviceId);
          let ok = false;
          try {
            // The bar shows what the receiver confirmed ("recv"), not what went into our buffer.
            console.info("[PassBin P2P] send start", { item: id, device: deviceId, conn, bytes: blob.size });
            ok = await sendBytes(conn, id, blob);
            console.info("[PassBin P2P] bytes out, waiting for the receiver", { item: id, ok });
            // Bytes are out; wait until the receiver says it has all of them. A link that went
            // quiet without closing (a phone that slept) is dropped and the file retried.
            if (ok) ok = await untilReceived(key, blob.size, conn);
            console.info("[PassBin P2P] send done", { item: id, confirmed: ok, received: received.current.get(key)?.bytes });
            if (ok) pending.current.get(id)?.delete(deviceId);
            else {
              console.warn("[PassBin P2P] transfer not confirmed by the receiver, retrying", { item: id, device: deviceId });
              peers.current.get(conn)?.close();
              toast(`Sending "${name}" to ${dev!.name} was interrupted. Retrying as soon as the connection is back.`, "info");
            }
          } catch (e) {
            pending.current.get(id)?.delete(deviceId); // unreadable: retrying won't help
            toast(`Couldn't read "${name}" on this device: ${errorText(e)}. Try picking it again.`);
            setProg(id, { dir: "out", bytes: 0, size: blob.size, status: "failed", error: "file could not be read" });
            inflight.current.delete(key);
            return;
          } finally {
            inflight.current.delete(key);
            started.current.delete(key);
          }
          if (!pending.current.get(id)?.size) {
            pending.current.delete(id);
            // All bytes handed over: show "Sent" until the receiver's ACK lands.
            if (ok) return setProg(id, { dir: "out", bytes: blob.size, size: blob.size, status: "sent" });
          }
          showOut(id);
        });
      }
    },
    [enqueue, sendBytes, showOut, setProg],
  );

  // ---- peer links ----------------------------------------------------------
  const addAvailable = useCallback((id: string, conn: string) => {
    delete goneRef.current[id];
    const a = availableRef.current;
    if (!a[id]?.includes(conn)) availableRef.current = { ...a, [id]: [...(a[id] ?? []), conn] };
    setAvailable(availableRef.current);
    // That device has the bytes now (from us, another peer or the cloud): stop owing them.
    const dev = deviceOf(conn);
    const owed = pending.current.get(id);
    if (dev && owed?.has(dev.deviceId) && !inflight.current.has(`${id}|${dev.deviceId}`)) {
      owed.delete(dev.deviceId);
      if (!owed.size) pending.current.delete(id);
      showOut(id);
    }
  }, [showOut]);

  /** Sync one open link: our whole history, what we can serve, what was deleted, and the files we owe that device. */
  const syncTo = (conn: string) => {
    peers.current.get(conn)?.channel.send(
      JSON.stringify({
        t: "sync",
        items: itemsRef.current,
        have: [...blobs.current.keys()],
        deleted: [...tombstones.current].slice(-2000),
        ...(loaded.current ? {} : { partial: true as const }),
      } satisfies ChannelCtl),
    );
    const dev = deviceOf(conn);
    if (!dev) return;
    // Files this device sent in the last 24 h that the other one hasn't saved (it was
    // offline or not paired yet): push them now, so it gets them without asking.
    const since = Date.now() - CLOUD_TTL_MS;
    for (const it of itemsRef.current) {
      if (it.kind !== "file" || it.origin !== self.deviceId || it.at < since || !blobs.current.has(it.id)) continue;
      if (it.deliveredTo?.includes(dev.deviceId) || tombstones.current.has(it.id) || (it.cloudUntil ?? 0) > Date.now()) continue;
      if (availableRef.current[it.id]?.some((c) => dev.conns.includes(c))) continue; // it just said it has the bytes
      const cur = pending.current.get(it.id) ?? new Set<string>();
      cur.add(dev.deviceId);
      pending.current.set(it.id, cur);
    }
    flushTo(dev.deviceId);
  };
  syncToRef.current = syncTo;

  const reconcileRef = useRef<() => void>(() => {});

  const attach = useCallback(
    (peer: Peer) => {
      const remote = peer.remoteId;
      let incoming: { id: string; size: number; chunks: ArrayBuffer[]; bytes: number } | null = null;
      let lastUi = 0;

      const onDead = () => {
        if (peers.current.get(remote) === peer) {
          peers.current.delete(remote);
          peer.close();
        }
        if (incoming?.id) setProg(incoming.id, null); // the sender will retry
        incoming = null;
        // Files this link had lined up for us are re-announced when it's back.
        setProgress((p) => {
          const left = Object.entries(p).filter(([, v]) => !(v.dir === "in" && v.status === "queued"));
          return left.length === Object.keys(p).length ? p : Object.fromEntries(left);
        });
        if (!peers.current.has(remote)) {
          availableRef.current = Object.fromEntries(Object.entries(availableRef.current).map(([id, cs]) => [id, cs.filter((c) => c !== remote)]));
          setAvailable(availableRef.current);
        }
        setLinkVersion((v) => v + 1);
        setTimeout(() => reconcileRef.current(), 500);
      };
      peer.pc.addEventListener("connectionstatechange", () => {
        if (peer.pc.connectionState === "failed" || peer.pc.connectionState === "closed") onDead();
      });
      peer.channel.addEventListener("close", onDead);

      peer.channel.addEventListener("open", () => {
        retry.current.delete(remote); // healthy again: next failure starts the backoff over
        setLinkVersion((v) => v + 1);
        syncToRef.current(remote);
        // Room encryption keys, only ever over this DTLS-encrypted channel (see lib/e2e.ts).
        const toDev = deviceOf(remote);
        if (toDev && keyTargets([toDev.deviceId]).length) peer.channel.send(JSON.stringify(keysCtl()));
        void myPub().then((pub) => pub && peer.channel.readyState === "open" && peer.channel.send(JSON.stringify({ t: "pub", pub } satisfies ChannelCtl)), () => {});
        // Retroactive ACKs: every file someone else sent that this device has saved.
        const saved = [
          ...[...blobs.current.keys()].filter((id) => {
            const it = itemsRef.current.find((x) => x.id === id);
            return it?.kind === "file" && it.origin !== self.deviceId;
          }),
          ...itemsRef.current.filter((x) => x.kind === "text" && x.origin !== self.deviceId).map((x) => x.id),
        ];
        for (const id of saved) peer.channel.send(JSON.stringify({ t: "delivered", id, deviceId: self.deviceId } satisfies ChannelCtl));
        if (saved.length) console.info("[PassBin ACK] file-delivered sent (retroactive, on connect)", { to: toDev?.deviceId, items: saved });
      });

      peer.channel.onmessage = async ({ data }) => {
        if (typeof data !== "string") {
          if (!incoming) return;
          incoming.chunks.push(data as ArrayBuffer);
          incoming.bytes += (data as ArrayBuffer).byteLength;
          const now = performance.now();
          if (incoming.id && now - lastUi > 150) {
            lastUi = now;
            // Tell the sender what actually arrived: its bar follows ours, and it can tell a dead link.
            if (peer.channel.readyState === "open") peer.channel.send(JSON.stringify({ t: "recv", id: incoming.id, bytes: incoming.bytes } satisfies ChannelCtl));
            setProg(incoming.id, {
              dir: "in", bytes: incoming.bytes, size: incoming.size, status: "active",
              rate: rateOf(`in|${incoming.id}`, incoming.bytes),
              path: paths.current.get(remote)?.kind, pathDetail: paths.current.get(remote)?.detail,
            });
          }
          return;
        }
        const ctl = JSON.parse(data) as ChannelCtl;
        switch (ctl.t) {
          case "sync": {
            const gone = ctl.deleted.filter((id) => !tombstones.current.has(id));
            if (gone.length) removeLocal(gone);
            addItems(ctl.items);
            if (!ctl.partial) {
              const from = deviceOf(remote)?.deviceId;
              for (const it of itemsRef.current) if (it.kind === "file" && it.origin === from) goneRef.current[it.id] = remote;
              setLinkVersion((v) => v + 1);
            }
            for (const id of ctl.have) addAvailable(id, remote);
            markDeliveredRef.current(ctl.items.filter((x) => x.kind === "text").map((x) => x.id), "retroactive");
            break;
          }
          case "item":
            addItems([ctl.item]);
            if (ctl.item?.kind === "text") markDeliveredRef.current([ctl.item.id], "saved");
            break;
          case "have":
            addAvailable(ctl.id, remote);
            break;
          case "pub": {
            // Over DTLS from a device in the room: pin its public key (first one wins).
            const d = deviceOf(remote);
            if (d) pinPub(d.deviceId, ctl.pub);
            break;
          }
          case "keys": {
            if (!Array.isArray(ctl.ring)) break;
            if (mergeKeys(ctl.ring, ctl.current, false, ctl.room, roomRef.current)) {
              // New keys: pass them on (devices that never met the sender), and read what we couldn't.
              sendKeys();
              cloudSyncRef.current();
            }
            break;
          }
          case "delivered": {
            // Trust the device behind this connection, not the id in the message.
            const from = deviceOf(remote)?.deviceId;
            if (from && typeof ctl.id === "string") applyDelivered(from, [ctl.id], "datachannel");
            break;
          }
          case "recv": {
            const dev = deviceOf(remote);
            if (!dev || typeof ctl.bytes !== "number") break;
            const key = `${ctl.id}|${dev.deviceId}`;
            const prev = received.current.get(key);
            if (!prev || ctl.bytes > prev.bytes) received.current.set(key, { bytes: ctl.bytes, at: Date.now() });
            let per = sentBytes.current.get(ctl.id);
            if (!per) sentBytes.current.set(ctl.id, (per = new Map()));
            per.set(dev.deviceId, ctl.bytes);
            if (started.current.has(key)) showOut(ctl.id);
            break;
          }
          case "room-destroy":
            // Fallback path; the WebSocket announces it too. Handled once per room either way.
            // Only the host may end the room, and this message doesn't pass the server's check.
            if (deviceOf(remote)?.deviceId !== hostRef.current) break;
            onRoomDestroyed.current(false, ctl.timer ? { timer: true } : { name: deviceOf(remote)?.name });
            break;
          case "save-failed": {
            // The receiver got the bytes but couldn't store them: say so instead of waiting forever.
            const dev = deviceOf(remote);
            const it = itemsRef.current.find((x) => x.id === ctl.id);
            if (dev && it?.origin === self.deviceId) {
              setProg(ctl.id, { dir: "out", bytes: 0, size: it.size, status: "failed", error: `${dev.name} couldn't save it (${String(ctl.error).slice(0, 80)})` });
              toast(`${dev.name} received "${it.name.slice(0, 40)}" but couldn't save it: ${String(ctl.error).slice(0, 80)}`);
            }
            break;
          }
          case "queued":
            // The sender has these lined up for us: show it right away, before the bytes start.
            for (const id of Array.isArray(ctl.ids) ? ctl.ids : []) {
              const it = itemsRef.current.find((x) => x.id === id);
              if (!it || blobs.current.has(id)) continue;
              setProgress((p) => (p[id] ? p : { ...p, [id]: { dir: "in", bytes: 0, size: it.size, status: "queued" } }));
            }
            break;
          case "cloud": {
            const cur = itemsRef.current.find((x) => x.id === ctl.id);
            if (cur) addItems([{ ...cur, cloudUntil: ctl.until }]);
            break;
          }
          case "delete":
            removeLocal(ctl.ids);
            break;
          case "get": {
            // A device asks for a file: same path as a push (queue, bars on both sides, ACK, retry).
            // Only files of this room: bytes kept from other rooms are never served here.
            const ours = itemsRef.current.some((x) => x.id === ctl.id && x.kind === "file");
            const blob = ours ? blobs.current.get(ctl.id) ?? (await db.getBlob(ctl.id).catch(() => undefined)) : undefined;
            const dev = deviceOf(remote);
            if (!blob || !dev) {
              peer.channel.send(JSON.stringify({ t: "cancel", id: ctl.id } satisfies ChannelCtl));
              break;
            }
            if (!blobs.current.has(ctl.id)) blobs.current.set(ctl.id, blob);
            const cur = pending.current.get(ctl.id) ?? new Set<string>();
            cur.add(dev.deviceId);
            pending.current.set(ctl.id, cur);
            flushTo(dev.deviceId);
            break;
          }
          case "bytes":
            if (blobs.current.has(ctl.id) || tombstones.current.has(ctl.id)) {
              incoming = { id: "", size: ctl.size, chunks: [], bytes: 0 }; // already have it: drain and drop
            } else {
              incoming = { id: ctl.id, size: ctl.size, chunks: [], bytes: 0 };
              rates.current.delete(`in|${ctl.id}`);
              probePath(remote);
              setProg(ctl.id, { dir: "in", bytes: 0, size: ctl.size, status: "active" });
            }
            break;
          case "end":
            if (incoming && !incoming.id && blobs.current.has(ctl.id)) {
              // We already had it (a resend after a reconnect): confirm, so the sender stops waiting.
              peer.channel.send(JSON.stringify({ t: "recv", id: ctl.id, bytes: incoming.size } satisfies ChannelCtl));
              markDeliveredRef.current([ctl.id], "retroactive");
            }
            if (incoming && incoming.id === ctl.id) {
              peer.channel.send(JSON.stringify({ t: "recv", id: ctl.id, bytes: incoming.bytes } satisfies ChannelCtl));
              const meta = itemsRef.current.find((x) => x.id === ctl.id);
              const blob = new Blob(incoming.chunks, { type: meta?.mime || "application/octet-stream" });
              if (blob.size === incoming.size) {
                setProg(ctl.id, null);
                storeBlob(ctl.id, blob, meta?.name ?? "file");
              } else {
                setProg(ctl.id, { dir: "in", bytes: blob.size, size: incoming.size, status: "failed", error: "incomplete transfer" });
              }
            }
            incoming = null;
            break;
          case "cancel":
            if (incoming?.id === ctl.id) incoming = null;
            setProgress((p) => {
              if (p[ctl.id]?.dir !== "in") return p;
              const next = { ...p };
              delete next[ctl.id];
              return next;
            });
            break;
        }
      };
    },
    [addItems, addAvailable, removeLocal, setProg, storeBlob, flushTo, enqueue, sendBytes],
  );

  const createPeer = useCallback(
    (remote: string) => {
      if (!client) return null;
      peers.current.get(remote)?.close();
      const peer = new Peer(remote, connId < remote, (data, sid) => client.send({ type: "signal", to: remote, sid, data }));
      attach(peer);
      peers.current.set(remote, peer);
      return peer;
    },
    [client, connId, attach],
  );

  // Every tab of every other device should have a live link (needed for sync and delivery).
  // The lower connId initiates; dead links are replaced, links to tabs that left are closed.
  const remoteKey = devices.flatMap((d) => d.conns).sort().join(",");
  const retry = useRef(new Map<string, { n: number; at: number }>()); // remote -> reconnect backoff
  const reconcile = useCallback(() => {
    if (!client) return;
    const want = new Set(remoteKey ? remoteKey.split(",") : []);
    for (const [id, p] of peers.current) {
      if (!want.has(id) || p.dead || p.stuck) {
        if (p.stuck) console.warn("[PassBin P2P] link stuck, replacing", { remote: id, state: p.pc.connectionState });
        p.close();
        peers.current.delete(id);
      }
    }
    const now = Date.now();
    for (const id of want) {
      if (connId >= id || peers.current.has(id)) continue;
      // Exponential backoff between attempts to the same tab: 1 s, 2 s, 4 s … 30 s.
      const r = retry.current.get(id);
      if (r && now < r.at) continue;
      const n = (r?.n ?? -1) + 1;
      retry.current.set(id, { n, at: now + Math.min(30_000, 1000 * 2 ** n) });
      createPeer(id);
    }
  }, [client, remoteKey, connId, createPeer]);
  reconcileRef.current = reconcile;
  useEffect(() => reconcile(), [reconcile]);
  // The device list changed: links that opened before their device was listed never got our
  // keys (they're only sent to devices in the room). Send them now.
  useEffect(() => {
    const listed = new Set(devices.map((d) => d.deviceId));
    for (const d of staleDevices.current) if (!listed.has(d)) staleDevices.current.delete(d);
  }, [devices]);
  useEffect(() => {
    const t = setTimeout(sendKeys, 800);
    return () => clearTimeout(t);
  }, [remoteKey, sendKeys]);
  // TURN credentials from the backend, so devices behind strict NATs still connect (relayed).
  // Links that aren't open yet are rebuilt with them; refreshed hourly (fetched every 6 h).
  useEffect(() => {
    const go = () =>
      void loadIce(CLOUD_URL, roomRef.current, ROOM_HEADER).then((got) => {
        if (!got) return;
        for (const [id, p] of peers.current) {
          if (p.channel.readyState !== "open") {
            p.close();
            peers.current.delete(id);
          }
        }
        reconcileRef.current();
      });
    go();
    const t = setInterval(go, 3600_000);
    return () => clearInterval(t);
  }, [roomId]);
  // Self-healing: every 2 s, replace links that died or got stuck, so queued transfers resume
  // on their own (no new drop or page reload needed).
  useEffect(() => {
    const t = setInterval(() => {
      const broken = [...peers.current.values()].some((p) => p.dead || p.stuck);
      const missing = (remoteKey ? remoteKey.split(",") : []).some((id) => connId < id && !peers.current.has(id));
      if (broken || missing) reconcileRef.current();
    }, 2000);
    return () => clearInterval(t);
  }, [remoteKey, connId]);

  useEffect(() => {
    if (!client) return;
    const offMsg = client.on((msg: ServerMsg) => {
      if (msg.type === "signal") {
        let peer = peers.current.get(msg.from);
        // A signal from a different RTCPeerConnection on the other side means it started over.
        if (!peer || peer.dead || (peer.remoteSid && peer.remoteSid !== msg.sid)) peer = createPeer(msg.from) ?? undefined;
        if (!peer) return;
        peer.remoteSid ??= msg.sid;
        if (peer.remoteSid !== msg.sid) return;
        void peer.handleSignal(msg.data);
      } else if (msg.type === "peers") {
        setTimeout(() => reconcileRef.current(), 0); // also heals links after a socket reconnect
      }
    });
    const onReturn = () => document.visibilityState === "visible" && reconcileRef.current();
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      offMsg();
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [client, createPeer]);

  useEffect(() => () => peers.current.forEach((p) => p.close()), []);

  // ---- cloud buffer ----------------------------------------------------------
  const selfId = useRef(self.deviceId);
  selfId.current = self.deviceId;
  const savesRef = useRef(saves);
  savesRef.current = saves;
  const isOnline = (deviceId: string) => !!devicesRef.current.find((d) => d.deviceId === deviceId)?.online;
  const reachable = (deviceId: string) => !!devicesRef.current.find((d) => d.deviceId === deviceId)?.conns.some(isOpen);
  const inCloud = (it: InboxItem | undefined) => !!it && it.kind === "file" && (it.cloudUntil ?? 0) > Date.now();
  const itemOf = (id: string) => itemsRef.current.find((x) => x.id === id);

  const cloud = useMemo(() => {
    /** Tell the other devices to pull the cloud copy (for those we can't reach peer-to-peer). */
    const notify = () => clientRef.current?.send({ type: "cloud-changed" });
    /** Items this device can't decrypt: ask the room for their keys (at most every 10 s). */
    const askForKeys = (stuck: Unreadable[]) => {
      if (!stuck.length || Date.now() - lastAsk.current < 10_000) return;
      lastAsk.current = Date.now();
      const have = new Set(knownKids());
      const missing = [...new Set(stuck.map((x) => x.kid).filter((k): k is string => !!k && !have.has(k)))];
      clientRef.current?.send({ type: "keys-wanted", has: [...have], missing, itemIds: stuck.slice(0, 50).map((x) => x.id) });
    };

    /** Push what the cloud copy is missing, then take in what it has that we don't. Serialized. */
    const sync = (): Promise<void> => {
      if (!cloudEnabled) return Promise.resolve();
      if (syncing.current) {
        syncAgain.current = true;
        return syncing.current;
      }
      const run = async () => {
        do {
          syncAgain.current = false;
          const room = roomRef.current;
          const gen = generation.current;
          const now = Date.now();
          const items = itemsRef.current.filter(
            // Texts go to the cloud copy only with "Keep in cloud"; otherwise they're P2P only.
            (it) => !cloudSeen.current.has(it.id) && it.at > now - CLOUD_TTL_MS + 60_000 && (it.kind === "file" || (!!it.keepCloud && (it.text?.length ?? 0) <= CLOUD_MAX_TEXT)),
          );
          const deleted = [...tombstones.current].filter((id) => !cloudDeleted.current.has(id));
          const hadCloud = new Set(itemsRef.current.filter((x) => x.cloudUntil).map((x) => x.id)); // before the request
          let view;
          try {
            view = await pushRoom(room, { items, deleted });
          } catch (e) {
            if (!(e instanceof CloudError && e.status === 410)) setCloudOk(false); // 410: room id rotated, a new one is coming
            return;
          }
          if (room !== roomRef.current || gen !== generation.current) {
            syncAgain.current = true; // the room changed meanwhile: start over for the new one
            continue;
          }
          setCloudOk(true);
          setUnreadable(view.unreadable.length);
          askForKeys(view.unreadable);
          applyDestructRef.current(view.destructAt ?? null);
          for (const it of items) cloudSeen.current.add(it.id);
          for (const id of deleted) cloudDeleted.current.add(id);
          const gone = view.deleted.filter((id) => !tombstones.current.has(id));
          for (const id of view.deleted) cloudDeleted.current.add(id);
          if (gone.length) removeLocal(gone);
          for (const it of view.items) cloudSeen.current.add(it.id);
          // Files we think are in the cloud but aren't any more (expired, or a sibling's upload failed).
          const stored = new Set(view.items.filter((x) => x.cloudUntil).map((x) => x.id));
          const listed = new Set(view.items.map((x) => x.id));
          for (const id of hadCloud) if (!stored.has(id) && listed.has(id)) forgetCloud(id);
          addItems(view.items);
          if (items.length || deleted.length) notify();
          autoFetch();
          retryUploads();
        } while (syncAgain.current);
      };
      syncing.current = run().finally(() => (syncing.current = null));
      return syncing.current;
    };

    /**
     * Upload a file's bytes to the cloud, in parallel with any P2P push. Every file up to 50 MB
     * goes up right away and stays there until it is deleted or expires, so it can be
     * downloaded after this tab is gone.
     */
    const upload = async (id: string) => {
      const item = itemOf(id);
      const blob = blobs.current.get(id);
      // P2P first: only files the sender ticked "Keep in cloud" for go to the cloud buffer.
      if (!cloudEnabled || !item || !blob || item.kind !== "file" || !item.keepCloud || item.size > CLOUD_MAX_FILE || uploads.current.has(id)) return;
      if (inCloud(item)) return release(id);
      const room = roomRef.current;
      uploads.current.set(id, 0);
      setSave(id, { status: "saving", bytes: 0, size: item.size });
      let lastUi = 0;
      try {
        if (!cloudSeen.current.has(id)) {
          await pushRoom(room, { items: [item] });
          cloudSeen.current.add(id);
        }
        const until = await uploadFile(room, item, blob, (b) => {
          uploads.current.set(id, b);
          const now = performance.now();
          if (now - lastUi > 100) {
            lastUi = now;
            setSave(id, { status: "saving", bytes: b, size: item.size });
          }
        });
        uploadFailedAt.current.delete(id);
        if (room !== roomRef.current || tombstones.current.has(id)) return setSave(id, null);
        setSave(id, null);
        addItems([{ ...item, cloudUntil: until }]);
        broadcastCtl({ t: "cloud", id, until });
        notify();
        release(id);
      } catch (e) {
        uploadFailedAt.current.set(id, Date.now());
        if (room !== roomRef.current || tombstones.current.has(id)) return setSave(id, null);
        if (e instanceof CloudError && e.status === 507) {
          setSave(id, { status: "quota" });
          toast(
            /files/.test(errorText(e))
              ? `Cloud limit reached (${CLOUD_MAX_FILES}/${CLOUD_MAX_FILES} files): "${item.name.slice(0, 40)}" is P2P only. Delete old cloud files to free a slot.`
              : `Room cloud limit reached (${QUOTA_MB} MB): "${item.name.slice(0, 40)}" is P2P only. Delete items to free space.`,
            "info",
          );
        } else {
          setSave(id, { status: "failed", error: errorText(e) });
          toast(`Couldn't save "${item.name.slice(0, 40)}" to the cloud: ${errorText(e)}. Use Retry on the file.`);
        }
      } finally {
        uploads.current.delete(id);
      }
    };

    /** The file is in the cloud: stop waiting for devices we can't reach right now, they fetch it from there. */
    const release = (id: string) => {
      const owed = pending.current.get(id);
      if (!owed) return;
      for (const d of owed) if (!reachable(d) && !inflight.current.has(`${id}|${d}`)) owed.delete(d);
      if (!owed.size) pending.current.delete(id);
      showOut(id);
    };

    /**
     * Own files that should be in the cloud but aren't (the upload was cut short by a closed
     * tab or a network error): upload again, at most once a minute each. Files refused for the
     * room quota wait for a manual Retry.
     */
    const retryUploads = () => {
      const now = Date.now();
      for (const it of itemsRef.current) {
        if (it.kind !== "file" || !it.keepCloud || it.origin !== selfId.current || it.size > CLOUD_MAX_FILE || inCloud(it)) continue;
        if (!blobs.current.has(it.id) || uploads.current.has(it.id) || it.at < now - CLOUD_TTL_MS + 60_000) continue;
        if (savesRef.current[it.id]?.status === "quota") continue;
        if (now - (uploadFailedAt.current.get(it.id) ?? 0) < UPLOAD_RETRY_MS) continue;
        void upload(it.id);
      }
    };

    /** Download a file's bytes from the cloud (one at a time). Resolves true once the bytes are here. */
    const download = (id: string, manual = false): Promise<boolean> => {
      const item = itemOf(id);
      if (!item || blobs.current.has(id)) return Promise.resolve(blobs.current.has(id));
      if (cloudFetching.current.has(id)) return cloudQueue.current.then(() => blobs.current.has(id));
      cloudFetching.current.add(id);
      const room = roomRef.current;
      const gen = generation.current;
      setProg(id, { dir: "in", bytes: 0, size: item.size, status: manual ? "connecting" : "waiting", via: "cloud" });
      const job = cloudQueue.current.then(async (): Promise<boolean> => {
        let lastUi = 0;
        try {
          if (blobs.current.has(id) || tombstones.current.has(id)) {
            setProg(id, null);
            return blobs.current.has(id);
          }
          const blob = await downloadFile(room, item, (b) => {
            const now = performance.now();
            if (now - lastUi < 100) return;
            lastUi = now;
            setProg(id, { dir: "in", bytes: b, size: item.size, status: "active", via: "cloud", rate: rateOf(`cloud|${id}`, b) });
          });
          if (gen !== generation.current || tombstones.current.has(id)) return false;
          setProg(id, null);
          if (!blobs.current.has(id)) storeBlob(id, blob, item.name); // cached in IndexedDB for next time
          return true;
        } catch (e) {
          setProg(id, null);
          if (e instanceof CloudError && e.status === 404) forgetCloud(id);
          if (manual) toast(`Couldn't download "${item.name.slice(0, 40)}" from the cloud: ${errorText(e)}`);
          return false;
        } finally {
          cloudFetching.current.delete(id);
        }
      });
      cloudQueue.current = job.then(() => {});
      return job;
    };

    /** Files waiting in the cloud that no connected peer can send us: fetch them in the background. */
    const autoFetch = () => {
      for (const it of itemsRef.current) {
        if (!inCloud(it) || blobs.current.has(it.id) || cloudFetching.current.has(it.id)) continue;
        if ((availableRef.current[it.id] ?? []).some(isOpen)) continue; // a peer is pushing it, or can
        void download(it.id);
      }
    };

    return { sync, notify, upload, download };
  }, [addItems, removeLocal, forgetCloud, storeBlob, broadcastCtl, showOut, setProg, setSave]);

  // Closing the tab while a cloud upload is running would leave the file P2P only: warn first.
  const savingCount = Object.values(saves).filter((v) => v.status === "saving").length;
  useEffect(() => {
    if (!savingCount) return;
    const warn = (e: BeforeUnloadEvent) => {
      if (reloadConfirmed()) return; // the person already confirmed a reload from the logo
      e.preventDefault();
      e.returnValue = ""; // older browsers need this to show the dialog
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [savingCount]);

  cloudSyncRef.current = () => void cloud.sync();

  // Sync the cloud copy when the room changes, the socket (re)connects, another device
  // changed it, or the tab comes back to the foreground.
  useEffect(() => {
    cloudSeen.current = new Set();
    cloudDeleted.current = new Set();
    const t = setTimeout(() => void cloud.sync(), 300);
    return () => clearTimeout(t);
  }, [roomId, cloud]);

  useEffect(() => {
    if (!client || !cloudEnabled) return;
    let last = 0;
    const throttled = () => {
      if (Date.now() - last < 3_000) return;
      last = Date.now();
      void cloud.sync();
    };
    const offStatus = client.onStatus((st) => st === "open" && throttled());
    const offMsg = client.on((msg) => {
      if (msg.type === "cloud-changed") void cloud.sync();
      else if (msg.type === "file-delivered") applyDelivered(msg.deviceId, msg.itemIds, "websocket");
    });
    const onVisible = () => document.visibilityState === "visible" && throttled();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      offStatus();
      offMsg();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client, cloud]);

  // ---- public API --------------------------------------------------------
  const newItem = (kind: InboxItem["kind"], name: string, size: number, extra: Partial<InboxItem> = {}): InboxItem => ({
    id: uid(), kind, name, size, origin: self.deviceId, from: self.name, at: Date.now(), transport: "p2p", ...extra,
  });

  /**
   * The item is already in the inbox and was sent again: move it to the top (a newer `at`,
   * synced to peers and the cloud) instead of adding a duplicate, and get it to whoever is missing it.
   */
  const bump = useCallback(
    (cur: InboxItem, file?: File, keepCloud = false) => {
      const item: InboxItem = { ...cur, at: Math.max(Date.now(), cur.at + 1), ...(keepCloud && cur.size <= (cur.kind === "file" ? CLOUD_MAX_FILE : CLOUD_MAX_TEXT) ? { keepCloud: true as const } : {}) };
      addItems([item]);
      broadcastCtl({ t: "item", item });
      cloudSeen.current.delete(item.id); // push the new time to the cloud copy
      void cloud.sync();
      toast(`"${(cur.kind === "file" ? cur.name : (cur.text ?? "").slice(0, 40)) || "This item"}" is already in the list: moved it to the top and sent it again to devices that don't have it.`, "info");
      if (item.kind !== "file") return;
      // This device has the bytes now, if it didn't (it was sent from elsewhere): keep and serve them.
      if (file && !blobs.current.has(item.id)) storeBlob(item.id, file, item.name);
      if (!blobs.current.has(item.id)) return;
      // Not in the cloud (P2P only, or its upload failed): offer it again to devices that don't have it.
      if (!inCloud(itemOf(item.id))) {
        const have = new Set(availableRef.current[item.id] ?? []);
        const owed = new Set(devicesRef.current.filter((d) => !d.conns.some((c) => have.has(c))).map((d) => d.deviceId));
        if (owed.size) {
          const cur = pending.current.get(item.id) ?? new Set<string>();
          owed.forEach((d) => cur.add(d));
          pending.current.set(item.id, cur);
          owed.forEach((d) => flushTo(d));
          showOut(item.id);
        }
        if (saves[item.id]?.status !== "quota") void cloud.upload(item.id);
      }
    },
    [addItems, broadcastCtl, cloud, storeBlob, flushTo, showOut, saves],
  );

  const sendFiles = useCallback(
    (files: Iterable<File>, opts: { keepCloud?: boolean } = {}) => {
      for (const file of [...files]) {
        void (async () => {
          // Same content already in the inbox? Bump it instead of adding (and uploading) it again.
          const fp = await fingerprint(file);
          const dup = itemsRef.current.find((x) => x.kind === "file" && x.fp === fp && x.size === file.size);
          if (dup) return bump(dup, file, opts.keepCloud);
          // Always land in the local inbox first, connected or not. P2P only unless "Keep in cloud".
          const keep = opts.keepCloud && file.size <= CLOUD_MAX_FILE ? { keepCloud: true as const } : {};
          if (opts.keepCloud && file.size > CLOUD_MAX_FILE) {
            toast(`"${(file.name || "file").slice(0, 40)}" is larger than 50 MB: sent directly only, so devices that are offline now won't receive it. Keep this tab open until it's delivered.`, "info", { duration: 10000 });
          }
          const item = newItem("file", file.name || "file", file.size, { mime: file.type, fp, ...keep });
          addItems([item]);
          ownBlobIds.current.add(item.id);
          storeBlob(item.id, file, item.name);
          broadcastCtl({ t: "item", item });
          const owed = new Set(devicesRef.current.map((d) => d.deviceId));
          if (owed.size) pending.current.set(item.id, owed);
          showOut(item.id);
          void cloud.sync(); // the item itself, for devices that come online when this one is gone
          // Android can hand out files that can't actually be read (e.g. revoked cloud URIs): check now.
          file.slice(0, 1).arrayBuffer().then(
            () => {
              owed.forEach((d) => flushTo(d));
              void cloud.upload(item.id); // "Keep in cloud" only, in parallel with P2P
            },
            (e) => {
              pending.current.delete(item.id);
              toast(`Couldn't read "${item.name}": ${errorText(e)}. Try picking it again.`);
              setProg(item.id, { dir: "out", bytes: 0, size: file.size, status: "failed", error: "file could not be read" });
            },
          );
        })();
      }
    },
    [addItems, storeBlob, broadcastCtl, showOut, flushTo, setProg, cloud, bump],
  );

  const sendText = useCallback(
    (text: string, opts: { keepCloud?: boolean; format?: "code" } = {}) => {
      const { format, keepCloud } = opts;
      const dup = itemsRef.current.find((x) => x.kind === "text" && x.text === text && x.format === format);
      if (dup) return bump(dup, undefined, keepCloud);
      // P2P only unless "Keep in cloud" (then it's mirrored in the cloud copy for 24 h).
      const item = newItem("text", text, text.length, { text, ...(format ? { format } : {}), ...(keepCloud && text.length <= CLOUD_MAX_TEXT ? { keepCloud: true as const } : {}) });
      addItems([item]);
      broadcastCtl({ t: "item", item }); // offline devices get it from the next peer sync, or the cloud
      void cloud.sync();
    },
    [addItems, broadcastCtl, cloud, bump],
  );

  /** Get the bytes: from this device's IndexedDB, else the cloud buffer, else a peer that has them. */
  const fetchFile = useCallback(
    async (id: string) => {
      if (blobs.current.has(id)) return;
      const saved = await db.getBlob(id).catch(() => undefined);
      if (saved) return attachBlob(id, saved);
      if (cloudEnabled && inCloud(itemOf(id)) && (await cloud.download(id, !(availableRef.current[id] ?? []).some(isOpen)))) return;
      if (blobs.current.has(id)) return;
      const from = (availableRef.current[id] ?? []).find(isOpen);
      if (!from) return toast("No paired device that has this file is online right now.", "info");
      const size = itemsRef.current.find((x) => x.id === id)?.size ?? 0;
      setProg(id, { dir: "in", bytes: 0, size, status: "connecting" });
      peers.current.get(from)!.channel.send(JSON.stringify({ t: "get", id } satisfies ChannelCtl));
    },
    [setProg, cloud, attachBlob],
  );

  /** Try a failed (or quota-refused) cloud upload again. */
  const retrySave = useCallback((id: string) => void cloud.upload(id), [cloud]);

  /**
   * Send a P2P-only item through the cloud buffer after all (a device can't be reached directly):
   * mark it "Keep in cloud", push it, and upload the file's bytes.
   */
  const sendViaCloud = useCallback(
    (id: string) => {
      const cur = itemsRef.current.find((x) => x.id === id);
      if (!cur || !cloudEnabled) return;
      if (cur.size > (cur.kind === "file" ? CLOUD_MAX_FILE : CLOUD_MAX_TEXT)) return toast("Too large for the cloud buffer.");
      const item: InboxItem = { ...cur, keepCloud: true };
      itemsRef.current = itemsRef.current.map((x) => (x.id === id ? item : x));
      setItems(itemsRef.current);
      void db.putItem(item, roomRef.current).catch(() => {});
      cloudSeen.current.delete(id);
      void cloud.sync().then(() => {
        if (item.kind === "file") void cloud.upload(id);
      });
    },
    [cloud],
  );

  /** Online devices with no open direct link for 20 s: the UI offers "Send via cloud" for them. */
  const [unreachable, setUnreachable] = useState<string[]>([]);
  const autoCloud = useRef(new Set<string>()); // items already sent via the cloud because a device was unreachable
  const flushToRef = useRef(flushTo);
  flushToRef.current = flushTo;
  const sendViaCloudRef = useRef(sendViaCloud);
  sendViaCloudRef.current = sendViaCloud;
  const linkDownSince = useRef(new Map<string, number>());
  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      const out: string[] = [];
      for (const d of devicesRef.current) {
        if (!d.online || !d.conns.length || d.conns.some(isOpen)) {
          linkDownSince.current.delete(d.deviceId);
          continue;
        }
        const since = linkDownSince.current.get(d.deviceId) ?? now;
        linkDownSince.current.set(d.deviceId, since);
        if (now - since > 20_000) out.push(d.deviceId);
      }
      setUnreachable((prev) => (prev.join() === out.join() ? prev : out));
      // Files owed to a device whose link is open but whose transfer never started (the link came
      // up after the file was queued, or was replaced meanwhile): start them now, no reload needed.
      for (const [id, owed] of pending.current) {
        for (const d of owed) {
          const dev = devicesRef.current.find((x) => x.deviceId === d);
          if (dev?.conns.some(isOpen) && !inflight.current.has(`${id}|${d}`)) flushToRef.current(d);
        }
      }
      // Can't reach a device directly: what this device sent P2P-only goes via the cloud instead,
      // on its own (end-to-end encrypted). Too big for the cloud: the row says why it's stuck.
      if (!out.length || !cloudEnabled) return;
      const dayAgo = now - CLOUD_TTL_MS;
      for (const it of itemsRef.current) {
        if (it.origin !== self.deviceId || it.at < dayAgo || autoCloud.current.has(it.id)) continue;
        const inCloud = it.kind === "file" ? !!it.cloudUntil && it.cloudUntil > now : !!it.keepCloud;
        if (inCloud || it.size > (it.kind === "file" ? CLOUD_MAX_FILE : CLOUD_MAX_TEXT)) continue;
        if (it.kind === "file" && !blobs.current.has(it.id)) continue;
        const missing = out.filter((d) => !it.deliveredTo?.includes(d));
        if (!missing.length) continue;
        autoCloud.current.add(it.id);
        sendViaCloudRef.current(it.id);
        const names = missing.map((d) => devicesRef.current.find((x) => x.deviceId === d)?.name ?? "a device").join(", ");
        toast(`Can't connect directly to ${names}: sent "${((it.kind === "file" ? it.name : it.text) || "item").slice(0, 40)}" via the cloud instead (end-to-end encrypted).`, "info", { duration: 10000 });
      }
    }, 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Delete for every device in the room. */
  const remove = useCallback(
    (ids: string[]) => {
      removeLocal(ids);
      broadcastCtl({ t: "delete", ids });
      void cloud.sync(); // deletes the cloud copy too
    },
    [removeLocal, broadcastCtl, cloud],
  );
  const clearAll = useCallback(() => remove(itemsRef.current.map((x) => x.id)), [remove]);

  /**
   * Destroy & clear all: delete the room's cloud copy (items and bytes), tell every connected
   * device over the DataChannel, then the caller announces it over the WebSocket and resets.
   */
  const destroyAll = useCallback(async () => {
    const ids = itemsRef.current.map((x) => x.id);
    broadcastCtl({ t: "room-destroy" });
    if (cloudEnabled && ids.length) {
      await Promise.race([pushRoom(roomRef.current, { deleted: ids }).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
    }
  }, [broadcastCtl]);

  /** Download is possible: a cloud copy exists (kept in the room's metadata) or a peer that has the bytes is online. */
  /** Files this room keeps in the cloud now (stored or uploading), out of CLOUD_MAX_FILES. */
  const cloudFiles = items.filter((x) => x.kind === "file" && (inCloud(x) || saves[x.id]?.status === "saving")).length;

  /** The sender is linked and said it no longer has this file's bytes (its tab closed before they were saved, or storage was cleared). */
  const senderLost = (id: string) => !!goneRef.current[id] && isOpen(goneRef.current[id]);

  const canFetch = (id: string) => (available[id] ?? []).some(isOpen) || (cloudEnabled && inCloud(itemOf(id)));

  /** The file's bytes, if this tab has them (whenever `urls` has an entry for it). */
  const blobOf = useCallback((id: string) => blobs.current.get(id), []);

  const removeRef = useRef(remove);
  removeRef.current = remove;
  useEffect(() => {
    if (!destructAt) return;
    const fire = () => {
      // Time's up: destroy the room everywhere (the cloud copy deletes itself at destructAt).
      console.info("[PassBin] room auto-destruct", { items: itemsRef.current.length });
      applyDestructRef.current(null);
      broadcastRef.current({ t: "room-destroy", timer: true });
      onRoomDestroyed.current(true, { timer: true });
    };
    const wait = destructAt - Date.now();
    if (wait <= 0) return fire();
    const t = setTimeout(fire, Math.min(wait, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [destructAt]);

  /** Turn auto-destruct on (everything is deleted in 1 h, on every device and in the cloud) or off. */
  /** Auto-destruct in `minutes` (10–60), synced to every device through the room's cloud copy; null turns it off. */
  const setAutoDestruct = useCallback(async (minutes: number | null) => {
    const at = minutes ? Date.now() + Math.min(minutes * 60_000, DESTRUCT_MS) : null;
    try {
      const view = await pushRoom(roomRef.current, { destructAt: at, by: deviceProof() });
      applyDestructRef.current(view.destructAt ?? null);
      clientRef.current?.send({ type: "cloud-changed" });
    } catch (e) {
      toast(`Couldn't change auto-destruct: ${errorText(e)}`);
    }
  }, []);

  /** Round-trip time to each online device (ms), read from its active WebRTC connection. */
  const rtts = useCallback(async () => {
    const out: Record<string, number> = {};
    await Promise.all(
      [...peers.current.entries()].map(async ([conn, p]) => {
        const dev = deviceOf(conn);
        const ms = p.channel.readyState === "open" ? await p.rtt() : null;
        if (dev && ms !== null && (out[dev.deviceId] === undefined || ms < out[dev.deviceId]!)) out[dev.deviceId] = ms;
      }),
    );
    return out;
  }, []);

  /**
   * The direct link to each device this tab has a peer connection for, for the devices menu:
   * state (open, connecting, or failed / closed), round-trip time and link emoji when open.
   * With several tabs on a device, the open link to its lowest connection id is used.
   */
  const links = useCallback(async () => {
    const out: Record<string, LinkInfo> = {};
    const entries = [...peers.current.entries()].sort(([x], [y]) => x.localeCompare(y));
    for (const [conn, p] of entries) {
      const dev = deviceOf(conn);
      if (!dev) continue;
      const open = p.channel.readyState === "open";
      const prev = out[dev.deviceId];
      if (prev?.state === "open") continue;
      if (!open) {
        const failed = p.pc.connectionState === "failed" || p.pc.connectionState === "closed" || p.channel.readyState === "closed";
        if (!prev) out[dev.deviceId] = { state: failed ? "failed" : "connecting" };
        else if (!failed) prev.state = "connecting";
        continue;
      }
      out[dev.deviceId] = { state: "open", rtt: (await p.rtt()) ?? undefined, emoji: (await sasEmoji(p.pc)) ?? undefined };
    }
    return out;
  }, []);

  /**
   * Safety emoji for the direct link to a device (see lib/sas.ts), or null while there's none.
   * With several tabs open, the link to its lowest connection id is used.
   */
  const sas = useCallback(async (deviceId: string) => {
    const open = [...peers.current.entries()]
      .filter(([conn, p]) => deviceOf(conn)?.deviceId === deviceId && p.channel.readyState === "open")
      .sort(([a], [b]) => a.localeCompare(b));
    return open.length ? sasEmoji(open[0]![1].pc) : null;
  }, []);

  return {
    items, urls, progress, saves, cloudOk, cloudFiles, destroyAll, onRoomDestroyed, unreadable, destructAt, blobOf, canFetch, senderLost, sendFiles, sendText, fetchFile, retrySave, sendViaCloud, unreachable, remove, clearAll,
    resetLocal, dropPeers, setAutoDestruct, rtts, sas, links,
  };
}
