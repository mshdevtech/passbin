/**
 * Short authentication string ("safety emoji") for a pairing, so a signaling server can't
 * silently sit in the middle of a new P2P link.
 *
 * WebRTC encrypts the DataChannel with DTLS, and each side learns the other's DTLS certificate
 * fingerprint from the SDP that the signaling server relays. A server that swaps in its own
 * certificate (to read the room key sent over the channel) has to hand each side a different
 * fingerprint. So both devices hash the two fingerprints they see (theirs and the peer's, sorted)
 * and show the result as emoji: the same emoji on both screens means one direct link between
 * the two; different emoji mean someone is in between.
 */

import { currentKey, e2eAvailable, keyPending } from "./e2e";

// 64 emoji that are easy to tell apart and to say out loud; 6 bits each.
const EMOJI = [
  "🐶", "🐱", "🦊", "🐻", "🐼", "🐨", "🐯", "🦁", "🐮", "🐷", "🐸", "🐵", "🐔", "🐧", "🦆", "🦉",
  "🐴", "🦄", "🐝", "🦋", "🐌", "🐞", "🐢", "🐍", "🐙", "🦀", "🐬", "🐳", "🐟", "🌵", "🌲", "🌻",
  "🌹", "🍄", "🌙", "⭐", "🔥", "🌈", "🍋", "🥝", "🍎", "🍌", "🍇", "🍓", "🍒", "🍍", "🥕", "🌽",
  "🍕", "🍩", "🎂", "🎲", "🎈", "🎁", "⚽", "🎸", "🚲", "🚀", "🎺", "🔑", "🔔", "💡", "📚", "🧲",
];
export const SAS_LENGTH = 5; // 30 bits: a swapped key goes unnoticed 1 time in a billion

/** The DTLS certificate fingerprint in an SDP ("sha-256 AB:CD:..."), lowercased. */
export function dtlsFingerprint(sdp: string | undefined): string | null {
  const m = sdp?.match(/^a=fingerprint:(\S+) ([0-9A-Fa-f:]+)\s*$/m);
  return m ? `${m[1]!.toLowerCase()} ${m[2]!.toLowerCase()}` : null;
}

/** The safety emoji for one connection, or null until both descriptions are in place. */
export async function sasEmoji(pc: RTCPeerConnection): Promise<string[] | null> {
  const local = dtlsFingerprint(pc.currentLocalDescription?.sdp);
  const remote = dtlsFingerprint(pc.currentRemoteDescription?.sdp);
  if (!local || !remote || !globalThis.crypto?.subtle) return null;
  return emojiOf(`passbin-sas-v1|${[local, remote].sort().join("|")}`);
}

/**
 * Room emoji: the same on every device of the room, from the room's current encryption key
 * (never sent anywhere; only 30 bits of a domain-separated hash are shown). Null without Web
 * Crypto (http pages) or while a device that joined by code is still waiting for the key.
 */
export async function roomEmoji(): Promise<string[] | null> {
  if (!e2eAvailable || keyPending()) return null;
  return emojiOf(`passbin-room-v1|${currentKey()}`);
}

async function emojiOf(text: string): Promise<string[]> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let bits = 0;
  let acc = 0;
  let i = 0;
  const out: string[] = [];
  while (out.length < SAS_LENGTH) {
    acc = (acc << 8) | hash[i++]!;
    bits += 8;
    while (bits >= 6 && out.length < SAS_LENGTH) {
      bits -= 6;
      out.push(EMOJI[(acc >> bits) & 63]!);
    }
    acc &= (1 << bits) - 1;
  }
  return out;
}
