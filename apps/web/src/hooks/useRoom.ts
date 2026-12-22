import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnInfo, DeviceInfo, Member, ServerMsg } from "@passbin/protocol";
import { SignalingClient, type SocketStatus } from "../lib/signaling";
import { SIGNALING_URL } from "../lib/config";
import { cloudEnabled, moveRoom } from "../lib/cloud";
import { uid } from "../lib/id";
import { markPendingKey, mergeKeys, resetKeys } from "../lib/e2e";
import { toast } from "../lib/toast";
import { deviceProof, loadDevice, loadOrCreateRoomId, newRoomId, recordRotation, ROOM_KEY, saveRoomId } from "../lib/storage";

const JOIN_PATH = /^\/join\/(\d{6})\/?$/;

// /join/123456#k=<room key> (from the QR code). Read once at startup: StrictMode runs effects twice.
// The fragment never reaches a server; it is removed from the address bar right away.
let pendingJoin: string | null = location.pathname.match(JOIN_PATH)?.[1] ?? null;
let pendingKey: string | null = pendingJoin ? new URLSearchParams(location.hash.slice(1)).get("k") : null;
if (pendingJoin) history.replaceState(null, "", "/");

export type PairingCode = { code: string; expiresAt: number; roomId: string };
/** Another device of the room. Offline devices have no open tabs (conns is empty). */
/** Who ended the room, for the toast: this device, another device by name, or the auto-destruct timer. */
export type DestroyedBy = { self?: boolean; name?: string; timer?: boolean };

export type RemoteDevice = DeviceInfo & { conns: string[]; online: boolean; lastSeen: number };

/**
 * Room membership. Each browser starts in its own private room; other devices join it
 * only with a one-time code. All tabs of a browser share one device identity.
 */
export function useRoom(onLeave: (purge: boolean) => void) {
  const onLeaveRef = useRef(onLeave);
  onLeaveRef.current = onLeave;
  const [self] = useState(loadDevice);
  const [connId] = useState(uid); // this tab
  const roomRef = useRef<string>(loadOrCreateRoomId());
  const [roomId, setRoomIdState] = useState(roomRef.current);
  /** Every room change goes through here: a code shown for the old room is useless now. */
  const switchRoom = useCallback((id: string) => {
    roomRef.current = id;
    setRoomIdState(id);
    setPairing(null);
  }, []);
  const [conns, setConns] = useState<ConnInfo[]>([]); // other tabs in the room, incl. other devices
  const [members, setMembers] = useState<Member[]>([]); // every device of the room, online or not
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joined, setJoined] = useState(0); // bumps on every successful code join
  const [client, setClient] = useState<SignalingClient | null>(null);
  const clientRef = useRef<SignalingClient | null>(null);
  const [status, setStatus] = useState<SocketStatus>("connecting");
  const announceJoin = useRef(false); // a code join succeeded: toast the room's devices once they're known

  /**
   * Move this browser to a brand-new private room and clear its inbox.
   * With `revoked`, only create a new room if no sibling tab has done so already,
   * so all tabs of this browser end up in the same new room.
   */
  const moveToFreshRoom = useCallback((revoked?: string, purge = false) => {
    const stored = localStorage.getItem(ROOM_KEY);
    let next = stored;
    if (!revoked || !stored || stored === revoked) {
      next = newRoomId();
      saveRoomId(next);
      resetKeys(); // a fresh room gets a fresh encryption key
    }
    switchRoom(next!);
    setConns([]);
    setMembers([]);
    onLeaveRef.current(purge);
    clientRef.current?.reconnect();
  }, [switchRoom]);

  /**
   * The room was destroyed (by any device, or its auto-destruct timer): purge every file of it
   * from this device, start over in a fresh private room, and say so. Runs once per room, however
   * many paths (WebSocket, DataChannel, timer) announce it.
   */
  const destroyedRoom = useRef<string | null>(null);
  const onDestroyed = useCallback((by?: DestroyedBy) => {
    const id = roomRef.current;
    if (destroyedRoom.current === id) return;
    destroyedRoom.current = id;
    moveToFreshRoom(id, true);
    const who = by?.timer
      ? "The auto-destruct timer ended: the room was destroyed"
      : by?.self
        ? "You destroyed the room"
        : by?.name
          ? `${by.name} destroyed the room`
          : "The room was destroyed";
    toast(`${who} and all files were cleared on every device.`, "info", { duration: 8000 });
  }, [moveToFreshRoom]);
  const onDestroyedRef = useRef(onDestroyed);
  onDestroyedRef.current = onDestroyed;

  useEffect(() => {
    const c = new SignalingClient(SIGNALING_URL, () => ({ type: "hello", connId, device: self, secret: deviceProof().secret, roomId: roomRef.current }));
    setClient(c);
    clientRef.current = c;
    const offStatus = c.onStatus(setStatus);
    const off = c.on((msg: ServerMsg) => {
      switch (msg.type) {
        case "peers":
          setConns(msg.peers);
          setMembers(msg.members ?? []);
          if (announceJoin.current) {
            // First roster of a room just joined: say who is in it.
            announceJoin.current = false;
            const others = (msg.members ?? []).filter((m) => m.deviceId !== self.deviceId).map((m) => m.name);
            toast(others.length ? `Joined the room with ${others.join(", ")}.` : "Joined the room.", "info");
          }
          if (pendingJoin) {
            c.send({ type: "pair", code: pendingJoin });
            pendingJoin = null;
          }
          break;
        case "room": { // joined another room by code (fresh inbox), or this room was rotated (a device was removed; inbox stays)
          const prev = roomRef.current;
          // Recorded before the id changes anywhere (this tab, or siblings via the storage event),
          // so the inbox knows a rotation keeps its items and any other change swaps them.
          if (msg.reason === "rotated" && prev !== msg.roomId) recordRotation(prev, msg.roomId, msg.keep);
          if (msg.reason === "rotated" && cloudEnabled && prev !== msg.roomId) {
            // The cloud copy follows the room to its new id. Every device that stays asks; the first one wins.
            moveRoom(prev, msg.roomId).then(() => c.send({ type: "cloud-changed" }), () => {});
          }
          switchRoom(msg.roomId);
          saveRoomId(msg.roomId); // other tabs pick this up via the storage event
          if (msg.reason === "paired") {
            // The room's key: from the QR link, or (6-digit code) from the first peer that connects.
            // A key that doesn't parse leaves the pending mark: the first peer's key is adopted then.
            markPendingKey();
            if (pendingKey) mergeKeys([], pendingKey, true);
            pendingKey = null;
            announceJoin.current = true;
            setJoined((n) => n + 1);
            setError(null);
          }
          break;
        }
        case "code":
          // Ignore a code that arrives for a room we have already left.
          if (msg.roomId === roomRef.current) setPairing({ code: msg.code, expiresAt: msg.expiresAt, roomId: msg.roomId });
          break;
        case "code-used":
          setPairing((p) => (p?.code === msg.code ? null : p));
          break;
        case "room-reset": // this device was removed from the room (by the host, or Disconnect all)
          moveToFreshRoom(roomRef.current);
          toast("This device was removed from the room by its host. Its inbox here was cleared; pair again to rejoin.", "info", { duration: 10000 });
          break;
        case "room-destroyed":
          onDestroyedRef.current(msg.by ? { name: msg.by } : undefined);
          break;
        case "error":
          // A host-only action from a device that isn't (or is no longer) the host.
          if (["not-host", "bad-device", "room-full", "busy"].includes(msg.code)) toast(msg.message, "error");
          else setError(msg.message);
          break;
      }
    });

    // Another tab of this browser paired into a different room: follow it.
    const onStorage = (e: StorageEvent) => {
      if (e.key === ROOM_KEY && e.newValue && e.newValue !== roomRef.current) {
        switchRoom(e.newValue);
        c.reconnect();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      offStatus();
      off();
      c.close();
    };
  }, [self, connId, moveToFreshRoom, switchRoom]);

  useEffect(() => {
    if (!pairing) return;
    const t = setTimeout(() => setPairing(null), pairing.expiresAt - Date.now());
    return () => clearTimeout(t);
  }, [pairing]);

  /**
   * Other devices of the room (unique per browser), online ones with their open tabs.
   * Offline devices stay listed until they are removed or leave. Own tabs are excluded.
   */
  const devices = useMemo(() => {
    const map = new Map<string, RemoteDevice>();
    for (const m of members) {
      if (m.deviceId === self.deviceId) continue;
      map.set(m.deviceId, { deviceId: m.deviceId, name: m.name, conns: [], online: false, lastSeen: m.lastSeen });
    }
    for (const c of conns) {
      if (c.deviceId === self.deviceId) continue;
      const d = map.get(c.deviceId) ?? { deviceId: c.deviceId, name: c.name, conns: [], online: true, lastSeen: Date.now() };
      d.conns.push(c.connId);
      d.online = true;
      d.name = c.name;
      map.set(c.deviceId, d);
    }
    return [...map.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [conns, members, self.deviceId]);

  const ownTabs = conns.filter((c) => c.deviceId === self.deviceId).length + 1;

  /** Request a fresh one-time code for the current room (replaces any code shown before). */
  const createCode = useCallback(() => {
    setError(null);
    setPairing(null);
    client?.send({ type: "create-code" });
  }, [client]);

  /** Join the room behind a code; `key` is the room key when the code came with a pasted link. */
  const pair = useCallback(
    (code: string, key?: string) => {
      setError(null);
      pendingKey = key ?? null;
      client?.send({ type: "pair", code: code.replace(/\D/g, "") });
    },
    [client],
  );

  /** Leave this room: new private room for this browser, local inbox cleared. */
  const leaveRoom = useCallback(() => {
    // Stop being listed there as an offline device. Never queue it: it would hit the new room.
    if (clientRef.current?.status === "open") clientRef.current.send({ type: "leave-room" });
    moveToFreshRoom();
  }, [moveToFreshRoom]);

  /** Unpair every other device. This device keeps its inbox and moves to a new room id. */
  const disconnectAll = useCallback(() => client?.send({ type: "reset-room" }), [client]);

  /** Whether this device is the room's host (its creator, or the oldest device left). */
  const selfHost = members.length === 0 || !!members.find((m) => m.deviceId === self.deviceId)?.host;
  const selfHostRef = useRef(selfHost);
  selfHostRef.current = selfHost;

  /**
   * Destroy & clear all: every device of the room purges its files and starts over. Only the
   * host closes the room on the server; when the auto-destruct timer fires on other devices,
   * they just purge their own copy (the host's timer, or the cloud copy's expiry, does the rest).
   */
  const destroyRoom = useCallback((by: DestroyedBy = { self: true }) => {
    if (selfHostRef.current && clientRef.current?.status === "open") clientRef.current.send({ type: "destroy-room" });
    onDestroyedRef.current(by); // don't wait for the server's answer (or for being online)
  }, []);
  const hostId = members.find((m) => m.host)?.deviceId ?? self.deviceId;

  /** Unpair one device. Everyone else keeps their inbox and moves to a new room id. */
  const removeDevice = useCallback((deviceId: string) => client?.send({ type: "kick", deviceId }), [client]);

  return {
    client, status, self, connId, roomId, devices, ownTabs, pairing, error, joined,
    createCode, pair, leaveRoom, disconnectAll, removeDevice, destroyRoom, onDestroyed, selfHost, hostId,
  };
}
