// Wire protocol shared by server, web app and extension.

/** One browser (all its tabs share this, via localStorage). */
export type DeviceInfo = { deviceId: string; name: string };

/** One open tab of a device: the unit WebRTC connects to. */
export type ConnInfo = DeviceInfo & { connId: string };

/** A device that belongs to the room, whether or not it has a tab open right now. */
export type Member = DeviceInfo & { online: boolean; lastSeen: number; host?: boolean };

/** Same shapes as the DOM's RTCSessionDescriptionInit / RTCIceCandidateInit (no DOM types needed here). */
export type SessionDescription = { type: "offer" | "answer" | "pranswer" | "rollback"; sdp?: string };
export type IceCandidate = { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string | null };

/** WebRTC signaling payload, relayed verbatim by the server. */
export type SignalData =
  | { kind: "description"; description: SessionDescription }
  | { kind: "candidate"; candidate: IceCandidate | null };

// Client -> server
export type ClientMsg =
  /**
   * First message on every connect. `secret` proves the device id is this browser's own: device ids
   * are listed to the whole room, the secret is only ever sent to the server.
   */
  | { type: "hello"; connId: string; device: DeviceInfo; secret: string; roomId: string }
  | { type: "create-code" } // one-time code that lets another device join this room
  | { type: "pair"; code: string } // join the room behind a code
  | { type: "signal"; to: string; sid: string; data: SignalData } // to = connId, sid = sender's peer-connection id
  | { type: "reset-room" } // "Disconnect all devices": everyone else is unpaired, this device moves to a new room
  | { type: "kick"; deviceId: string } // remove one device; everyone else moves to a new room
  | { type: "leave-room" } // this device leaves for good: drop it from the room's member list
  | { type: "destroy-room" } // "Destroy & clear all": every device purges the room's files and leaves it
  | { type: "cloud-changed" } // I changed the room's cloud buffer: tell the others to pull it
  | { type: "file-delivered"; itemIds: string[] } // this device saved these files' bytes (ACK, relayed to the room)
  /**
   * This device's room keys, sealed separately for each listed device with a key only that device
   * and this one can derive (ECDH, see apps/web/src/lib/e2e.ts). The server hands each device its
   * own box and can't read any of them. Lets devices agree on a new key after a rotation even
   * when no P2P link is up.
   */
  | { type: "room-keys"; boxes: Record<string, string> }
  /** This device's ECDH public key, with an HMAC under a room key (`kid`) so the server can't swap it. */
  | { type: "device-pub"; pub: string; kid: string; mac: string }
  /** This device can't decrypt some cloud items: `missing` key ids, the ones it `has`, and those items. */
  | { type: "keys-wanted"; has: string[]; missing: string[]; itemIds: string[] }
  | { type: "ping" }; // app-level heartbeat (browsers can't send WebSocket pings)

// Server -> client
export type ServerMsg =
  // peers: every other open tab in the room; members: every device of the room, online or not (incl. this one)
  | { type: "peers"; peers: ConnInfo[]; members: Member[] } // sent whenever either changes
  | { type: "code"; code: string; expiresAt: number; roomId: string } // roomId: the room the code joins
  | { type: "code-used"; code: string } // to the tab that showed it: get a fresh one
  | { type: "room"; roomId: string; reason: "paired" | "rotated"; keep?: string[] } // now in this room (already joined server-side); keep: after a rotation, the device ids that stayed
  | { type: "signal"; from: string; sid: string; data: SignalData } // from = connId
  | { type: "room-reset" } // this device was removed: start a fresh private room with an empty inbox
  | { type: "room-destroyed"; by?: string } // the room was destroyed: purge its files and start a fresh private room; by: the destroying device's name
  | { type: "cloud-changed" } // another device changed the cloud buffer
  | { type: "file-delivered"; deviceId: string; itemIds: string[] } // deviceId: the sender's persistent id, set by the server
  | { type: "room-keys"; deviceId: string; box: string } // the box sealed for this device; deviceId: the sender, set by the server
  | { type: "device-pub"; deviceId: string; pub: string; kid: string; mac: string }
  | { type: "keys-wanted"; deviceId: string; has: string[]; missing: string[]; itemIds: string[] }
  | { type: "pong" }
  | { type: "error"; code: "bad-code" | "rate-limited" | "bad-room" | "bad-msg" | "bad-device" | "not-host" | "room-full" | "busy"; message: string };

/** An inbox entry, shared by every device in the room. */
export type InboxItem = {
  id: string;
  kind: "file" | "text";
  name: string; // file name, or the text itself
  text?: string;
  size: number;
  mime?: string;
  origin: string; // deviceId that sent it
  from: string; // that device's name at the time
  at: number; // when it was sent, or last re-sent ("bumped" to the top by dropping it again)
  transport: "p2p" | "cloud"; // "cloud" once its bytes are in the cloud buffer
  cloudUntil?: number; // when the cloud copy of the bytes expires (ms epoch)
  /**
   * Content fingerprint of a file, for deduplication: "sha256:<hex>" (files up to 50 MB, when
   * Web Crypto is available) or "meta:<size>:<lastModified>:<name>" otherwise.
   */
  fp?: string;
  /** Devices that saved the file's bytes (file-delivered ACKs). Only ever grows. */
  deliveredTo?: string[];
  /** Files: the sender ticked "Keep in cloud", so the bytes go to the cloud buffer too (else P2P only). */
  keepCloud?: true;
  /** Text items: "code" shows it in monospace with whitespace kept. */
  format?: "code";
  /**
   * Cloud copy only: name, text, mime, fingerprint, sender name and format, AES-GCM encrypted
   * with the room key (see apps/web/src/lib/e2e.ts). The visible fields are then blank.
   */
  enc?: string;
};

// DataChannel control frames (JSON strings; file bytes go as ArrayBuffer between "bytes" and "end")
export type ChannelCtl =
  | { t: "sync"; items: InboxItem[]; have: string[]; deleted: string[]; partial?: true } // sent on channel open; partial: still reading saved files from storage, a full one follows
  | { t: "item"; item: InboxItem } // new item announced
  | { t: "have"; id: string } // I can serve this file's bytes
  | { t: "cloud"; id: string; until: number } // the file's bytes are in the cloud buffer until `until`
  | { t: "delivered"; id: string; deviceId: string } // file-delivered ACK: that device saved the bytes
  | { t: "save-failed"; id: string; error: string } // the bytes arrived but this device couldn't store them
  | { t: "recv"; id: string; bytes: number } // receiver: this many bytes of the file arrived (drives the sender's bar)
  | { t: "queued"; ids: string[] } // the sender will send these files to you, after the transfer in progress
  | { t: "pub"; pub: string } // this device's ECDH public key (see "device-pub")
  | { t: "keys"; current: string; ring: string[]; room?: string } // room encryption keys ("kid.key"), over the DTLS channel only; room: the room id `current` was made for
  | { t: "get"; id: string } // please send me this file's bytes
  | { t: "room-destroy"; timer?: boolean } // from the host only: the room is being destroyed, purge everything (the WebSocket says it too); timer: by the auto-destruct timer
  | { t: "delete"; ids: string[] }
  | { t: "bytes"; id: string; size: number } // file bytes follow
  | { t: "end"; id: string }
  | { t: "cancel"; id: string };

export const CHUNK_SIZE = 64 * 1024;

// Cloud buffer (temporary encrypted storage: the production backend, or a temp dir in local dev).
export const CLOUD_TTL_MS = 24 * 60 * 60_000;
export const CLOUD_MAX_FILE = 50 * 1024 * 1024;
/** File bytes one room may keep in the cloud at a time; past it, new files are P2P only. */
export const CLOUD_ROOM_QUOTA = 250 * 1024 * 1024;
/** Files one room may keep in the cloud at a time ("Keep in cloud"). */
export const CLOUD_MAX_FILES = 10;
/** Longer texts stay peer-to-peer only. */
export const CLOUD_MAX_TEXT = 16 * 1024;
/** Header that carries the room id (the room's capability) on every cloud request. */
export const ROOM_HEADER = "X-Room-Id";
export const ROOM_ID_RE = /^[A-Za-z0-9_-]{22,64}$/;

/** GET /api/room and POST /api/room response. */
export type CloudRoom = { items: InboxItem[]; deleted: string[]; now: number; destructAt?: number };
/** Who is asking, for host-only changes: the device id and the secret it said hello with. */
export type DeviceProof = { deviceId: string; secret: string };
/** POST /api/room body: merged into the room's cloud copy. `destructAt` needs `by` to be the room's host. */
export type CloudPush = { items?: InboxItem[]; deleted?: string[]; destructAt?: number | null; by?: DeviceProof };
/** Bytes an encrypted file gains: magic (4) + key id (4) + IV (12) + GCM tag (16). */
export const ENC_OVERHEAD = 36;
/** Room auto-destruct: the room is destroyed at destructAt. Choices: 10, 15, 30 or 60 min (the max). */
export const DESTRUCT_MS = 60 * 60_000;
export const DESTRUCT_CHOICES_MIN = [10, 15, 30, 60] as const;

/** "Report a problem" form limits (characters). */
export const REPORT_MAX_MESSAGE = 2000;
export const REPORT_MAX_CONTACT = 200;
