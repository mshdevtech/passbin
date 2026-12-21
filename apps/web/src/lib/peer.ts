import type { SignalData } from "@passbin/protocol";
import { uid } from "./id";

const STUN: RTCIceServer[] = import.meta.env.VITE_ICE_SERVERS
  ? JSON.parse(import.meta.env.VITE_ICE_SERVERS)
  : [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
let iceServers: RTCIceServer[] = STUN;
let iceAt = 0;

/**
 * Fetch ICE servers with TURN credentials from the backend (/api/ice), so devices that can't
 * reach each other directly (a phone on mobile data) still connect, relayed. Falls back to STUN
 * only. Refreshed every 6 h (the credentials last 12 h). Links made after this use them.
 */
export async function loadIce(base: string | null, roomId: string, header: string): Promise<boolean> {
  if (!base || (iceAt && Date.now() - iceAt < 6 * 3600_000)) return false;
  try {
    const res = await fetch(`${base}/api/ice`, { headers: { [header]: roomId }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      void res.body?.cancel();
      iceAt = Date.now(); // no TURN here (local dev server): don't ask again for a while
      return false;
    }
    const { iceServers: got } = (await res.json()) as { iceServers: RTCIceServer[] | null };
    iceAt = Date.now();
    if (!Array.isArray(got) || !got.length) return false;
    iceServers = got;
    return true;
  } catch {
    return false;
  }
}

/**
 * One RTCPeerConnection to one remote device, using the "perfect negotiation"
 * pattern so either side can start without offer collisions.
 * The DataChannel is pre-negotiated (id 0) so both sides create it identically.
 */
export class Peer {
  readonly pc: RTCPeerConnection;
  readonly channel: RTCDataChannel;
  /** Identifies this RTCPeerConnection, so the other side can tell a brand-new connection from a renegotiation. */
  readonly sid: string = uid();
  /** The other side's connection id, learned from its first signal. */
  remoteSid: string | null = null;
  private makingOffer = false;
  private ignoreOffer = false;
  readonly createdAt = Date.now();
  private disconnectedAt: number | null = null;

  constructor(
    readonly remoteId: string,
    private polite: boolean,
    private sendSignal: (data: SignalData, sid: string) => void,
    ice: RTCIceServer[] = iceServers,
  ) {
    this.pc = new RTCPeerConnection({ iceServers: ice });
    this.channel = this.pc.createDataChannel("files", { negotiated: true, id: 0, ordered: true });
    this.channel.binaryType = "arraybuffer";

    this.pc.onicecandidate = ({ candidate }) =>
      this.sendSignal({ kind: "candidate", candidate: candidate?.toJSON() ?? null }, this.sid);

    this.pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await this.pc.setLocalDescription();
        this.sendSignal({ kind: "description", description: this.pc.localDescription!.toJSON() }, this.sid);
      } catch (err) {
        console.error("negotiation failed", err);
      } finally {
        this.makingOffer = false;
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      if (this.pc.iceConnectionState === "failed") this.pc.restartIce();
    };
    this.pc.addEventListener("connectionstatechange", () => {
      this.disconnectedAt = this.pc.connectionState === "disconnected" ? (this.disconnectedAt ?? Date.now()) : null;
    });
  }

  async handleSignal(data: SignalData) {
    try {
      if (data.kind === "description") {
        const { description } = data;
        const collision =
          description.type === "offer" && (this.makingOffer || this.pc.signalingState !== "stable");
        this.ignoreOffer = !this.polite && collision;
        if (this.ignoreOffer) return;

        await this.pc.setRemoteDescription(description);
        if (description.type === "offer") {
          await this.pc.setLocalDescription();
          this.sendSignal({ kind: "description", description: this.pc.localDescription!.toJSON() }, this.sid);
        }
      } else {
        try {
          await this.pc.addIceCandidate(data.candidate ?? undefined);
        } catch (err) {
          if (!this.ignoreOffer) throw err;
        }
      }
    } catch (err) {
      console.error("signal handling failed", err);
    }
  }

  /** Resolves when the DataChannel is open, rejects after `timeoutMs` (caller falls back to cloud). */
  ready(timeoutMs = 10_000): Promise<void> {
    if (this.channel.readyState === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        cleanup();
        reject(new Error("p2p-timeout"));
      }, timeoutMs);
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(t);
        this.channel.removeEventListener("open", onOpen);
      };
      this.channel.addEventListener("open", onOpen);
    });
  }

  /**
   * How the link is routed, from the selected ICE candidate pair: "lan" when both ends are
   * host candidates, "relay" through a TURN server, otherwise "wan" (direct via STUN, srflx/prflx).
   */
  /** Round-trip time of the active candidate pair, in ms (null until known). */
  async rtt(): Promise<number | null> {
    try {
      const stats = await this.pc.getStats();
      let pairId: string | undefined;
      stats.forEach((r) => {
        if (r.type === "transport" && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
      });
      let rtt: number | null = null;
      stats.forEach((r) => {
        if (r.type !== "candidate-pair") return;
        const p = r as RTCIceCandidatePairStats;
        if ((pairId ? p.id === pairId : p.nominated && p.state === "succeeded") && typeof p.currentRoundTripTime === "number") rtt = p.currentRoundTripTime * 1000;
      });
      return rtt;
    } catch {
      return null;
    }
  }

  async path(): Promise<{ kind: "lan" | "wan" | "relay"; detail: string } | null> {
    try {
      const stats = await this.pc.getStats();
      let pairId: string | undefined;
      stats.forEach((r) => {
        if (r.type === "transport" && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
      });
      let pair: RTCIceCandidatePairStats | undefined;
      stats.forEach((r) => {
        if (r.type !== "candidate-pair") return;
        if (pairId ? r.id === pairId : r.nominated && r.state === "succeeded") pair = r as RTCIceCandidatePairStats;
      });
      if (!pair) return null;
      type Cand = { candidateType?: string; address?: string; ip?: string };
      const local = stats.get(pair.localCandidateId) as Cand | undefined;
      const remote = stats.get(pair.remoteCandidateId) as Cand | undefined;
      if (!local?.candidateType || !remote?.candidateType) return null;
      const lt = local.candidateType;
      const rt = remote.candidateType;
      const raddr = remote.address ?? remote.ip ?? "";
      const detail = `${lt} → ${rt}${raddr ? ` ${raddr}` : ""}`;
      if (lt === "relay" || rt === "relay") return { kind: "relay", detail };
      if (lt === "host" && rt === "host") return { kind: "lan", detail };
      // Browsers hide host IPs behind mDNS names, so a peer on the same network often shows up
      // as "prflx" (learned from its connectivity checks) with a private or hidden address.
      if (lt === "host" && rt === "prflx" && (!raddr || isPrivate(raddr))) return { kind: "lan", detail };
      return { kind: "wan", detail };
    } catch {
      return null;
    }
  }

  /** Connection is gone for good and must be replaced. */
  get dead() {
    const s = this.pc.connectionState;
    return s === "failed" || s === "closed" || this.channel.readyState === "closing" || this.channel.readyState === "closed";
  }

  /**
   * Not dead yet, but not working either: never opened within 15 s, or ICE "disconnected" for
   * 8 s (a phone that slept, a network switch). Browsers can sit in these states for a long
   * time before declaring "failed", so the caller replaces it sooner.
   */
  get stuck() {
    const now = Date.now();
    if (this.channel.readyState === "connecting" && now - this.createdAt > 15_000) return true;
    return this.disconnectedAt !== null && now - this.disconnectedAt > 8_000;
  }

  close() {
    this.channel.close();
    this.pc.close();
  }
}

/** Private, link-local or loopback address (RFC 1918, RFC 4193, ...). */
function isPrivate(ip?: string): boolean {
  if (!ip) return false;
  if (/^(10\.|192\.168\.|127\.|169\.254\.)/.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  const v6 = ip.toLowerCase();
  return v6 === "::1" || v6.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(v6);
}
