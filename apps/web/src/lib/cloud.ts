// Client for the cloud buffer: a 24 h store for room metadata and files up to 50 MB, used when
// a device can't be reached peer-to-peer. The room id travels in a header and is the only credential.
import { ROOM_HEADER, type CloudPush, type CloudRoom, type InboxItem } from "@passbin/protocol";
import { CLOUD_URL } from "./config";
import { e2eAvailable, kidOf, openBlob, openItem, sealBlob, sealItem } from "./e2e";

export const cloudEnabled = CLOUD_URL !== null;

export class CloudError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function call<T>(roomId: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${CLOUD_URL}/api${path}`, {
    ...init,
    headers: { ...init.headers, [ROOM_HEADER]: roomId, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    cache: "no-store",
  });
  if (!res.ok) throw new CloudError(res.status, await errorOf(res));
  return (await res.json()) as T;
}

async function errorOf(res: Response) {
  try {
    return ((await res.json()) as { error?: string }).error ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/**
 * Merge local changes into the room's cloud copy and get the whole copy back. Items go up
 * encrypted and come back decrypted; `unreadable` counts items this device has no key for yet.
 */
export type Unreadable = { id: string; origin: string; kid: string | null };
export async function pushRoom(roomId: string, body: CloudPush): Promise<CloudRoom & { unreadable: Unreadable[] }> {
  const sealed = { ...body, items: body.items && (await Promise.all(body.items.map(sealItem))) };
  const view = await call<CloudRoom>(roomId, "/room", { method: "POST", body: JSON.stringify(sealed) });
  const opened = await Promise.all(view.items.map(openItem));
  const items = opened.filter((x): x is InboxItem => x !== null);
  const unreadable = view.items.flatMap((it, i) => (opened[i] ? [] : [{ id: it.id, origin: it.origin, kid: it.enc ? kidOf(it.enc) : null }]));
  return { ...view, items, unreadable };
}

/** Hand the cloud copy over to the room's new id after "Remove" / "Disconnect all". */
export const moveRoom = (from: string, to: string) =>
  call<{ ok: true }>(from, "/move", { method: "POST", body: JSON.stringify({ to }) });

/** Upload a file's bytes (its item must be pushed first). XHR, because fetch can't report upload progress. */
export function uploadFile(roomId: string, item: InboxItem, blob: Blob, onProgress: (bytes: number) => void) {
  return new Promise<number>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `${CLOUD_URL}/api/files/${encodeURIComponent(item.id)}`);
    xhr.setRequestHeader(ROOM_HEADER, roomId);
    // Encrypted: the cloud learns neither the bytes nor the type.
    xhr.setRequestHeader("Content-Type", e2eAvailable ? "application/octet-stream" : item.mime || "application/octet-stream");
    xhr.upload.onprogress = (e) => onProgress(Math.min(e.loaded, item.size));
    xhr.onload = () => {
      let body: { cloudUntil?: number; error?: string } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* keep {} */
      }
      if (xhr.status >= 200 && xhr.status < 300 && body.cloudUntil) resolve(body.cloudUntil);
      else reject(new CloudError(xhr.status, body.error ?? `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new CloudError(0, "network error"));
    xhr.onabort = () => reject(new CloudError(0, "aborted"));
    (e2eAvailable ? sealBlob(blob) : Promise.resolve(blob)).then((body) => xhr.send(body), reject);
  });
}

/** Download a file's bytes from the cloud, reporting progress. */
export async function downloadFile(roomId: string, item: InboxItem, onProgress: (bytes: number) => void): Promise<Blob> {
  const res = await fetch(`${CLOUD_URL}/api/files/${encodeURIComponent(item.id)}`, {
    headers: { [ROOM_HEADER]: roomId },
    cache: "no-store",
  });
  if (!res.ok || !res.body) throw new CloudError(res.status, await errorOf(res));
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bytes += value.byteLength;
    onProgress(bytes);
  }
  const total = Number(res.headers.get("content-length") ?? bytes);
  if (bytes !== total || bytes < item.size) throw new CloudError(0, "incomplete download");
  const blob = await openBlob(new Blob(chunks as BlobPart[]), item.mime); // decrypt (older uploads are plain)
  if (blob.size !== item.size) throw new CloudError(0, "file doesn't match its size");
  return blob;
}
