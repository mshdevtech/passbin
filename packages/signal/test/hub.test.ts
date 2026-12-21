import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerMsg } from "@passbin/protocol";
import { CODE_TTL_MS, Hub, newRoomId, type Conn } from "../src/hub";

let clock = 1_800_000_000_000;
const now = () => clock;

function client(hub: Hub, name: string, roomId = newRoomId(), ip = "1.1.1.1") {
  const inbox: ServerMsg[] = [];
  let closed = false;
  const conn: Conn = hub.open({ send: (d) => inbox.push(JSON.parse(d)), close: () => void (closed = true) }, ip);
  const id = `${name}-device`.padEnd(8, "0");
  const c = {
    conn,
    inbox,
    get closed() {
      return closed;
    },
    deviceId: id,
    roomId,
    send: (m: object) => hub.message(conn, JSON.stringify(m)),
    last: <T extends ServerMsg["type"]>(type: T) => [...inbox].reverse().find((m) => m.type === type) as Extract<ServerMsg, { type: T }> | undefined,
    hello(connId = `${name}-conn-1`) {
      c.send({ type: "hello", connId, device: { deviceId: id, name }, roomId: c.roomId });
    },
  };
  return c;
}

function pair(hub: Hub, a: ReturnType<typeof client>, b: ReturnType<typeof client>) {
  a.send({ type: "create-code" });
  const code = a.last("code")!.code;
  b.send({ type: "pair", code });
  b.roomId = b.last("room")!.roomId;
  return code;
}

test("devices only see each other after pairing, and a code works once", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  mac.hello();
  phone.hello();
  assert.deepEqual(mac.last("peers")!.peers, []);
  const code = pair(hub, mac, phone);
  assert.equal(phone.roomId, mac.roomId);
  assert.deepEqual(mac.last("peers")!.peers.map((p) => p.name), ["Phone"]);
  assert.ok(mac.last("code-used"));
  const other = client(hub, "Other");
  other.hello();
  other.send({ type: "pair", code });
  assert.equal(other.last("error")!.code, "bad-code");
});

test("codes expire after 5 minutes and pairing is rate-limited per IP", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const guess = client(hub, "Guess");
  mac.hello();
  guess.hello();
  mac.send({ type: "create-code" });
  const code = mac.last("code")!.code;
  clock += CODE_TTL_MS + 1;
  guess.send({ type: "pair", code });
  assert.equal(guess.last("error")!.code, "bad-code");
  for (let i = 0; i < 10; i++) guess.send({ type: "pair", code: "000000" });
  assert.equal(guess.last("error")!.code, "rate-limited");
});

test("signals are relayed only inside a room", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  const stranger = client(hub, "Stranger");
  [mac, phone, stranger].forEach((c) => c.hello());
  pair(hub, mac, phone);
  const data = { kind: "candidate", candidate: null };
  stranger.send({ type: "signal", to: "Mac-conn-1", sid: "s1", data });
  assert.equal(mac.last("signal"), undefined);
  phone.send({ type: "signal", to: "Mac-conn-1", sid: "s1", data });
  assert.deepEqual(mac.last("signal"), { type: "signal", from: "Phone-conn-1", sid: "s1", data });
});

test("removing a device rotates the room; the removed one is reset even after a restart", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  mac.hello();
  phone.hello();
  pair(hub, mac, phone);
  const oldRoom = mac.roomId;
  mac.send({ type: "kick", deviceId: phone.deviceId });
  const moved = mac.last("room")!;
  assert.equal(moved.reason, "rotated");
  assert.deepEqual(moved.keep, [mac.deviceId], "the rotation names the devices that stayed");
  assert.notEqual(moved.roomId, oldRoom);
  assert.ok(phone.last("room-reset"));

  // Restart: a fresh hub loaded from what the old one persisted.
  const saved = hub.takeChanges();
  const hub2 = new Hub({ now });
  hub2.load(Object.entries(saved.put));
  const phone2 = client(hub2, "Phone", oldRoom);
  phone2.hello();
  assert.ok(phone2.last("room-reset"), "removed device can't come back with the old id");
  const mac2 = client(hub2, "Mac", oldRoom);
  mac2.hello();
  assert.equal(mac2.last("room")!.roomId, moved.roomId, "kept device follows the rotation");
});

test("a reconnecting tab replaces its old socket instead of showing up twice", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  mac.hello();
  phone.hello();
  pair(hub, mac, phone);
  const again = client(hub, "Phone", phone.roomId);
  again.hello("Phone-conn-1");
  assert.ok(phone.closed);
  assert.deepEqual(mac.last("peers")!.peers.map((p) => p.connId), ["Phone-conn-1"]);
  hub.close(phone.conn); // the old socket's close event arrives late: no effect
  assert.deepEqual(mac.last("peers")!.peers.map((p) => p.connId), ["Phone-conn-1"]);
});

test("restored connections keep their room after hibernation", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  mac.hello();
  phone.hello();
  pair(hub, mac, phone);
  const saved = hub.takeChanges();
  const hub2 = new Hub({ now });
  hub2.load(Object.entries(saved.put));
  const macInbox: ServerMsg[] = [];
  const m = hub2.restore({ send: (d) => macInbox.push(JSON.parse(d)), close() {} }, { ip: mac.conn.ip, info: mac.conn.info, roomId: mac.conn.roomId });
  const p = hub2.restore({ send() {}, close() {} }, { ip: phone.conn.ip, info: phone.conn.info, roomId: phone.conn.roomId });
  hub2.message(p, JSON.stringify({ type: "signal", to: "Mac-conn-1", sid: "s", data: { kind: "candidate", candidate: null } }));
  assert.equal(macInbox.at(-1)?.type, "signal");
  hub2.close(p);
  const peers = [...macInbox].reverse().find((x) => x.type === "peers") as Extract<ServerMsg, { type: "peers" }>;
  assert.deepEqual(peers.peers, []);
  assert.deepEqual(peers.members.map((x) => [x.name, x.online]).sort(), [["Mac", true], ["Phone", false]]);
  void m;
});

test("file-delivered ACKs reach the room with the sender's real device id", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  const stranger = client(hub, "Stranger");
  mac.hello();
  phone.hello();
  stranger.hello();
  pair(hub, mac, phone);
  phone.send({ type: "file-delivered", itemIds: ["item-0001", "bad id!"], deviceId: "spoofed-id" });
  const ack = mac.last("file-delivered")!;
  assert.equal(ack.deviceId, phone.deviceId);
  assert.deepEqual(ack.itemIds, ["item-0001"]);
  assert.equal(phone.last("file-delivered"), undefined);
  assert.equal(stranger.last("file-delivered"), undefined);
});

test("the room creator is the host; destroy-room purges everyone, also devices offline at the time", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  const tablet = client(hub, "Tablet");
  mac.hello();
  phone.hello();
  tablet.hello();
  pair(hub, mac, phone);
  pair(hub, mac, tablet);
  const members = phone.last("peers")!.members;
  assert.deepEqual(members.filter((m) => m.host).map((m) => m.name), ["Mac"]);
  const oldRoom = mac.roomId;
  hub.close(tablet.conn); // tablet goes offline
  phone.send({ type: "destroy-room" });
  assert.equal(phone.last("error")!.code, "not-host", "only the host can destroy the room");
  assert.equal(mac.last("room-destroyed"), undefined);
  mac.send({ type: "destroy-room" });
  assert.ok(mac.last("room-destroyed"), "the host that destroyed it is told");
  assert.ok(phone.last("room-destroyed"), "so is every other device");
  assert.equal(phone.last("room-destroyed")!.by, "Mac", "with the name of the device that destroyed it");
  const back = client(hub, "Tablet", oldRoom);
  back.hello("Tablet-conn-2");
  assert.ok(back.last("room-destroyed"), "a device that was offline is told when it comes back");
});

test("when the host leaves, the next oldest device becomes host", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  mac.hello();
  phone.hello();
  pair(hub, mac, phone);
  mac.send({ type: "leave-room" });
  assert.deepEqual(phone.last("peers")!.members.filter((m) => m.host).map((m) => m.name), ["Phone"]);
});

test("joining another room by code removes the device from its old room", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  const pc = client(hub, "PC");
  [mac, phone, pc].forEach((c) => c.hello());
  pair(hub, mac, phone); // room of Mac: Mac + Phone
  pair(hub, pc, phone); // Phone moves to the room of PC
  assert.deepEqual(mac.last("peers")!.members.map((m) => m.name), ["Mac"]);
  assert.deepEqual(pc.last("peers")!.members.map((m) => m.name).sort(), ["PC", "Phone"]);
});

test("only the host can remove devices or disconnect everyone", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  const tablet = client(hub, "Tablet");
  [mac, phone, tablet].forEach((c) => c.hello());
  pair(hub, mac, phone);
  pair(hub, mac, tablet);
  const room = mac.roomId;
  phone.send({ type: "kick", deviceId: mac.deviceId });
  phone.send({ type: "reset-room" });
  assert.equal(phone.last("error")!.code, "not-host");
  assert.equal(mac.last("room-reset"), undefined, "the host was not removed");
  assert.equal(mac.last("room")?.reason, undefined, "the room was not rotated");
  assert.deepEqual(mac.last("peers")!.members.map((m) => m.name), ["Mac", "Phone", "Tablet"]);
  mac.send({ type: "kick", deviceId: tablet.deviceId });
  assert.ok(tablet.last("room-reset"), "the host can remove a device");
  assert.notEqual(mac.last("room")!.roomId, room);
});

test("sealed room keys, device keys and key requests reach only the room's other devices", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  const stranger = client(hub, "Stranger");
  mac.hello();
  phone.hello();
  stranger.hello();
  pair(hub, mac, phone);
  mac.send({ type: "room-keys", boxes: { [phone.deviceId]: "boxForPhone", [stranger.deviceId]: "boxForStranger" } });
  assert.deepEqual(phone.last("room-keys"), { type: "room-keys", deviceId: mac.deviceId, box: "boxForPhone" });
  assert.equal(mac.last("room-keys"), undefined);
  assert.equal(stranger.last("room-keys"), undefined);
  phone.send({ type: "keys-wanted", has: ["0011aabb", "bad"], missing: ["ffee0011"], itemIds: ["item-0001", "x"] });
  assert.deepEqual(mac.last("keys-wanted"), { type: "keys-wanted", deviceId: phone.deviceId, has: ["0011aabb"], missing: ["ffee0011"], itemIds: ["item-0001"] });
  assert.equal(stranger.last("keys-wanted"), undefined);
  mac.send({ type: "device-pub", pub: "P".repeat(87), kid: "0011aabb", mac: "m" });
  assert.deepEqual(phone.last("device-pub"), { type: "device-pub", deviceId: mac.deviceId, pub: "P".repeat(87), kid: "0011aabb", mac: "m" });
  assert.equal(stranger.last("device-pub"), undefined);
  mac.send({ type: "room-keys", boxes: { [phone.deviceId]: "x".repeat(20_000) } });
  assert.equal(phone.inbox.filter((m) => m.type === "room-keys").length, 1);
});

test("leaving rotates the room for the others; the leaver isn't told it was removed", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac");
  const phone = client(hub, "Phone");
  const tablet = client(hub, "Tablet");
  mac.hello();
  phone.hello();
  tablet.hello();
  pair(hub, mac, phone);
  pair(hub, mac, tablet);
  const room = mac.roomId;
  mac.send({ type: "leave-room" });
  const moved = phone.last("room")!;
  assert.equal(moved.reason, "rotated");
  assert.notEqual(moved.roomId, room);
  assert.deepEqual(moved.keep, [phone.deviceId, tablet.deviceId]);
  assert.equal(mac.last("room-reset"), undefined);
});
