import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerMsg } from "@passbin/protocol";
import {
  CODE_TTL_MS, CODES_PER_MIN, FAILED_PAIRS_PER_MIN, Hub, MAX_CONNS_PER_DEVICE, MAX_DEVICES, networkOf, NEW_ROOMS_PER_MIN, newRoomId, PAIR_ATTEMPTS_PER_MIN, type Conn,
} from "../src/hub";
import { originAllowed } from "../src/origin";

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
      c.send({ type: "hello", connId, device: { deviceId: id, name }, secret: `${name}-secret`.padEnd(20, "0"), roomId: c.roomId });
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

test("a device id can't be claimed without its secret, on hello or by pairing in", () => {
  const hub = new Hub({ now });
  const host = client(hub, "Host");
  const guest = client(hub, "Guest");
  host.hello();
  guest.hello();
  pair(hub, host, guest);
  const hello = { type: "hello", connId: "thief-conn-1", device: { deviceId: host.deviceId, name: "Host" }, roomId: host.roomId };
  for (const secret of [undefined, "wrong-secret-0000000"]) {
    const thief = client(hub, "Thief");
    thief.send({ ...hello, secret });
    assert.equal(thief.last("error")!.code, "bad-device");
    thief.send({ type: "destroy-room" });
    assert.equal(host.last("room-destroyed"), undefined);
  }
  // From a room of its own, where the id was free.
  const thief = client(hub, "Thief");
  thief.send({ ...hello, roomId: thief.roomId, secret: "wrong-secret-0000000" });
  host.send({ type: "create-code" });
  thief.send({ type: "pair", code: host.last("code")!.code });
  assert.equal(thief.last("error")!.code, "bad-device");
  // Nor can another device close the host's tab by its connection id.
  const closer = client(hub, "Closer", host.roomId);
  closer.hello("Host-conn-1");
  assert.equal(closer.last("error")!.code, "bad-device");
  assert.equal(host.closed, false);
  assert.ok(!JSON.stringify(guest.inbox).includes("secret"), "secrets are never sent to other devices");
});

test("a removed device can't follow the room by claiming a device that stayed", () => {
  const hub = new Hub({ now });
  const host = client(hub, "Host");
  const phone = client(hub, "Phone");
  const gone = client(hub, "Gone");
  for (const c of [host, phone, gone]) c.hello();
  pair(hub, host, phone);
  pair(hub, host, gone);
  const old = host.roomId;
  host.send({ type: "kick", deviceId: gone.deviceId });
  const back = client(hub, "Back");
  back.send({ type: "hello", connId: "back-conn-1", device: { deviceId: phone.deviceId, name: "Phone" }, secret: "wrong-secret-0000000", roomId: old });
  assert.equal(back.last("error")!.code, "bad-device");
  assert.equal(back.last("room"), undefined);
  const next = host.last("room")!.roomId;
  assert.equal(hub.movedRoom(old, next), true);
  assert.equal(hub.movedRoom(next, old), false);
  assert.equal(hub.provesHost(next, host.deviceId, "Host-secret".padEnd(20, "0")), true);
  assert.equal(hub.provesHost(next, host.deviceId, "wrong-secret-0000000"), false);
  assert.equal(hub.provesHost(next, phone.deviceId, "Phone-secret".padEnd(20, "0")), false);
});

test("one tab keeps its 3 newest codes, and one network can only make so many", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac", undefined, "9.9.9.1");
  mac.hello();
  const codes: string[] = [];
  for (let i = 0; i < 5; i++) {
    clock += 1000;
    mac.send({ type: "create-code" });
    codes.push(mac.last("code")!.code);
  }
  const live = Object.keys(hub.takeChanges().put).filter((k) => k.startsWith("code:")).map((k) => k.slice(5));
  assert.deepEqual(live.sort(), codes.slice(-3).sort());
  for (let i = 0; i < CODES_PER_MIN; i++) mac.send({ type: "create-code" });
  assert.equal(mac.last("error")?.code, "rate-limited");
  clock += 61_000;
  mac.inbox.length = 0;
  mac.send({ type: "create-code" });
  assert.ok(mac.last("code"));
});

test("a room takes a limited number of devices and tabs", () => {
  const hub = new Hub({ now });
  const room = newRoomId();
  const devs = Array.from({ length: MAX_DEVICES + 1 }, (_, i) => client(hub, `Dev${i}`, room));
  devs.forEach((d) => d.hello());
  assert.equal(devs[MAX_DEVICES - 1]!.last("peers")!.members.length, MAX_DEVICES);
  assert.equal(devs[MAX_DEVICES]!.last("error")?.code, "room-full");
  // By code too, and the code isn't used up.
  const late = client(hub, "Late");
  late.hello();
  devs[0]!.send({ type: "create-code" });
  const { code } = devs[0]!.last("code")!;
  late.send({ type: "pair", code });
  assert.equal(late.last("error")?.code, "room-full");
  devs[0]!.send({ type: "kick", deviceId: devs[1]!.deviceId });
  devs[0]!.send({ type: "create-code" });
  late.send({ type: "pair", code: devs[0]!.last("code")!.code });
  assert.equal(late.last("room")?.reason, "paired");

  const mac = client(hub, "Mac");
  mac.hello();
  const tabs = Array.from({ length: MAX_CONNS_PER_DEVICE }, () => client(hub, "Mac", mac.roomId));
  tabs.forEach((t, i) => t.hello(`Mac-tab-${i}x`));
  assert.equal(tabs.at(-1)!.last("error")?.code, "room-full");
  const back = client(hub, "Mac", mac.roomId);
  back.hello("Mac-tab-0x");
  assert.equal(back.last("error"), undefined, "a tab that reconnects takes over its own place");
});

test("one network can't open rooms without end, but known rooms always come back", () => {
  const hub = new Hub({ now });
  const mac = client(hub, "Mac", undefined, "2001:db8:1:2::1");
  mac.hello();
  const more = Array.from({ length: NEW_ROOMS_PER_MIN }, (_, i) => client(hub, `R${i}`, undefined, `2001:db8:1:2::${i + 2}`));
  more.forEach((d) => d.hello());
  assert.equal(more.at(-1)!.last("error")?.code, "busy");
  const again = client(hub, "Mac", mac.roomId, "2001:db8:1:2::1");
  again.hello("Mac-conn-2");
  assert.ok(again.last("peers"));
});

test("wrong codes are limited per IPv6 /64 and in total", () => {
  const hub = new Hub({ now });
  const guess = (name: string, ip: string) => {
    const d = client(hub, name, undefined, ip);
    d.hello();
    d.send({ type: "pair", code: "no-code" });
    return d.last("error")!.code;
  };
  const same = Array.from({ length: PAIR_ATTEMPTS_PER_MIN + 1 }, (_, i) => guess(`Six${i}`, `2001:db8:0:7::${i + 1}`));
  assert.equal(same.filter((c) => c === "bad-code").length, PAIR_ATTEMPTS_PER_MIN);
  assert.equal(same.at(-1), "rate-limited");
  for (let i = 0; i < FAILED_PAIRS_PER_MIN - PAIR_ATTEMPTS_PER_MIN; i++) assert.equal(guess(`Bot${i}`, `10.0.${i >> 8}.${i & 255}`), "bad-code");
  assert.equal(guess("OneMore", "11.0.0.1"), "rate-limited");
  clock += 61_000;
  assert.equal(guess("OneMore2", "11.0.0.1"), "bad-code");
});

test("addresses are grouped by network", () => {
  assert.equal(networkOf("1.2.3.4"), "1.2.3.4");
  assert.equal(networkOf("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(networkOf("2001:db8::1"), networkOf("2001:0DB8:0:0:ffff::2"));
  assert.notEqual(networkOf("2001:db8:0:1::1"), networkOf("2001:db8:0:2::1"));
  assert.equal(networkOf("unknown"), "unknown");
});

test("only the app's own pages may open the socket", () => {
  assert.ok(originAllowed("https://pass.example", "pass.example"));
  assert.ok(originAllowed("http://192.168.1.5:5173", "192.168.1.5:5173"));
  assert.ok(originAllowed(null, "pass.example"), "not a browser");
  assert.ok(originAllowed("https://app.example", "api.example", "https://other.example, https://app.example"));
  for (const o of ["https://evil.example", "https://pass.example.evil.example", "http://pass.example:8080", "null"]) assert.ok(!originAllowed(o, "pass.example"), o);
});
