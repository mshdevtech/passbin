import { CLOUD_MAX_FILE } from "@passbin/protocol";

/**
 * Fingerprint of a file's content, used to spot a file that is dropped again.
 * - Up to 50 MB with Web Crypto available (https or localhost): "sha256:<hex>" of the bytes.
 * - Bigger files, or plain-http LAN pages where crypto.subtle is missing: "meta:<size>:<lastModified>:<name>",
 *   so a huge file is never read into memory just to hash it.
 * Never the name alone: the same name with other content or size is a new version.
 */
export async function fingerprint(file: File): Promise<string> {
  const meta = `meta:${file.size}:${file.lastModified}:${file.name.slice(0, 1024)}`;
  if (file.size > CLOUD_MAX_FILE || !globalThis.crypto?.subtle) return meta;
  try {
    const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return `sha256:${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  } catch {
    return meta; // unreadable here: the send path reports that
  }
}
