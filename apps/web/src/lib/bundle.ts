// Bulk drops: a folder, or more than 10 files, are packed into one .zip in the browser
// (fflate, streaming) when they add up to at most 250 MB. Already-compressed media is stored
// as is (level 0); the rest is deflated lightly. Anything bigger is sent file by file.
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";

export const ZIP_MIN_FILES = 11; // "more than 10 files"
export const ZIP_MAX_TOTAL = 250 * 1024 * 1024;

export type Picked = { file: File; path: string }; // path inside the drop, e.g. "photos/a.jpg"

const COMPRESSED = /\.(jpe?g|png|gif|webp|avif|heic|heif|mp4|m4v|mov|webm|mkv|avi|mp3|m4a|aac|ogg|opus|flac|zip|gz|tgz|bz2|xz|7z|rar|zst|pdf|docx|xlsx|pptx|apk|ipa|dmg|woff2?)$/i;

/** Files of a drop, walking into folders. Call it synchronously from the drop handler. */
export function readDrop(dt: DataTransfer): Promise<{ picked: Picked[]; folders: string[] }> {
  const entries = [...dt.items].map((i) => (i.kind === "file" ? i.webkitGetAsEntry?.() : null));
  if (!entries.some((e) => e?.isDirectory)) {
    return Promise.resolve({ picked: [...dt.files].map((f) => ({ file: f, path: f.name })), folders: [] });
  }
  const folders = entries.filter((e) => e?.isDirectory).map((e) => e!.name);
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<Picked[]> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      return [{ file, path: prefix + file.name }];
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const all: FileSystemEntry[] = [];
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      all.push(...batch);
    }
    const nested = await Promise.all(all.map((e) => walk(e, `${prefix}${entry.name}/`)));
    return nested.flat();
  };
  return Promise.all(entries.filter(Boolean).map((e) => walk(e!, ""))).then((lists) => ({ picked: lists.flat(), folders }));
}

/** Should these be packed into one zip? */
export function shouldZip(picked: Picked[], hasFolder: boolean) {
  const total = picked.reduce((n, p) => n + p.file.size, 0);
  return { zip: (hasFolder || picked.length >= ZIP_MIN_FILES) && total <= ZIP_MAX_TOTAL && picked.length > 1, total };
}

/** Pack into one zip (in memory, at most 250 MB). */
export async function packZip(picked: Picked[], name: string, onProgress?: (done: number) => void): Promise<File> {
  const parts: Uint8Array[] = [];
  let fail: unknown = null;
  const zip = new Zip((err, chunk) => {
    if (err) fail = err;
    else parts.push(chunk);
  });
  let done = 0;
  for (const { file, path } of picked) {
    const entry = COMPRESSED.test(path) ? new ZipPassThrough(path) : new ZipDeflate(path, { level: 1 });
    entry.mtime = file.lastModified || Date.now();
    zip.add(entry);
    const reader = file.stream().getReader();
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      entry.push(value);
    }
    entry.push(new Uint8Array(0), true);
    if (fail) throw fail;
    onProgress?.(++done);
  }
  zip.end();
  if (fail) throw fail;
  return new File(parts as BlobPart[], name, { type: "application/zip", lastModified: Date.now() });
}

export function zipName(picked: Picked[], folders: string[]) {
  if (folders.length === 1) return `${folders[0]}.zip`;
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}.${String(d.getMinutes()).padStart(2, "0")}`;
  return `PassBin ${picked.length} files ${stamp}.zip`;
}
