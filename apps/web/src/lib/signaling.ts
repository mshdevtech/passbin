import type { ClientMsg, ServerMsg } from "@passbin/protocol";

type Listener = (msg: ServerMsg) => void;
export type SocketStatus = "connecting" | "open";

const PING_EVERY_MS = 20_000;
const PONG_TIMEOUT_MS = 6_000;

/**
 * WebSocket with auto-reconnect and an app-level heartbeat.
 * - Re-sends "hello" after every (re)connect.
 * - Mobile browsers pause or silently kill sockets while backgrounded (e.g. while the
 *   Android file picker is open). A socket can even look OPEN but be dead. So on every
 *   return to the page (visibilitychange / focus / pageshow / online) it pings and
 *   reconnects if the server doesn't answer quickly.
 * - Messages sent while reconnecting are queued and flushed after hello.
 */
export class SignalingClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private statusListeners = new Set<(s: SocketStatus) => void>();
  private retry = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private outbox: ClientMsg[] = [];
  status: SocketStatus = "connecting";

  constructor(private url: string, private hello: () => ClientMsg | null) {
    this.connect();
    document.addEventListener("visibilitychange", this.onReturn);
    window.addEventListener("focus", this.onReturn);
    window.addEventListener("pageshow", this.onReturn);
    window.addEventListener("online", this.onReturn);
    // Close cleanly when the tab goes away so peers drop it at once instead of after the heartbeat.
    window.addEventListener("pagehide", this.onHide);
    this.pingTimer = setInterval(() => this.check(PONG_TIMEOUT_MS), PING_EVERY_MS);
  }

  private onHide = (e: PageTransitionEvent) => {
    if (!e.persisted) this.ws?.close(1000, "pagehide");
  };

  private onReturn = () => {
    if (document.visibilityState !== "visible") return;
    if (this.ws?.readyState !== WebSocket.OPEN) this.reconnect();
    else this.check(3_000); // looks open; make sure it really is
  };

  /** Ping the server; reconnect if nothing comes back in time. */
  private check(timeout: number) {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN || this.pongTimer) return;
    this.ws.send(JSON.stringify({ type: "ping" } satisfies ClientMsg));
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined;
      this.reconnect();
    }, timeout);
  }

  private setStatus(s: SocketStatus) {
    if (this.status === s) return;
    this.status = s;
    this.statusListeners.forEach((l) => l(s));
  }

  private connect() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    this.setStatus("connecting");
    ws.onopen = () => {
      this.retry = 0;
      const msg = this.hello();
      if (msg) ws.send(JSON.stringify(msg));
      const queued = this.outbox.splice(0);
      for (const m of queued) ws.send(JSON.stringify(m));
      this.setStatus("open");
    };
    ws.onmessage = (e) => {
      clearTimeout(this.pongTimer); // any message proves the socket is alive
      this.pongTimer = undefined;
      const msg = JSON.parse(e.data as string) as ServerMsg;
      if (msg.type === "pong") return;
      this.listeners.forEach((l) => l(msg));
    };
    ws.onclose = () => {
      if (this.closed || this.ws !== ws) return;
      this.setStatus("connecting");
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      this.timer = setTimeout(() => this.connect(), delay);
    };
  }

  /** Drop the socket and connect again right away (re-sends hello). */
  reconnect() {
    if (this.closed) return;
    this.retry = 0;
    clearTimeout(this.timer);
    clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
    const old = this.ws;
    this.ws = null;
    if (old) {
      old.onclose = null;
      old.close();
    }
    this.connect();
  }

  /** Send now, or queue until the socket is back (signals are dropped: they are stale by then). */
  send(msg: ClientMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    else if (msg.type !== "signal" && msg.type !== "ping") this.outbox.push(msg);
  }

  on(l: Listener) {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }

  onStatus(l: (s: SocketStatus) => void) {
    this.statusListeners.add(l);
    return () => void this.statusListeners.delete(l);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.pongTimer);
    clearInterval(this.pingTimer);
    document.removeEventListener("visibilitychange", this.onReturn);
    window.removeEventListener("focus", this.onReturn);
    window.removeEventListener("pageshow", this.onReturn);
    window.removeEventListener("online", this.onReturn);
    window.removeEventListener("pagehide", this.onHide);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
    }
  }
}
