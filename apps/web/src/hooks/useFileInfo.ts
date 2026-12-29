import { useEffect, useState } from "react";
import { identify, infoFromName, type FileInfo } from "../lib/filetype";
import { makeThumbnail } from "../lib/thumbnail";

type Look = { info: FileInfo; thumb: string | null };

/** Results per file held in memory: rows come and go with the filters, and a file is only looked at once. */
const looks = new WeakMap<Blob, { name: string; done?: Look; job: Promise<Look> }>();

function look(blob: Blob, name: string) {
  let entry = looks.get(blob);
  if (!entry || entry.name !== name) {
    const job = (async (): Promise<Look> => {
      const info = await identify(blob, name).catch(() => infoFromName(name)); // bytes not readable: the name is all we have
      return { info, thumb: info.imageMime ? await makeThumbnail(blob, info.imageMime) : null };
    })();
    const e: { name: string; done?: Look; job: Promise<Look> } = { name, job };
    void job.then((d) => (e.done = d));
    looks.set(blob, (entry = e));
  }
  return entry;
}

/** What a file is, and a preview if it's an image. Until its bytes are on this device, only what its name says. */
export function useFileInfo(name: string | null, blob: Blob | undefined): { info: FileInfo | null; thumb: string | null } {
  const [, setReady] = useState(0);
  const entry = name !== null && blob ? look(blob, name) : null;
  useEffect(() => {
    if (!entry || entry.done) return;
    let alive = true;
    void entry.job.then(() => alive && setReady((n) => n + 1));
    return () => {
      alive = false;
    };
  }, [entry]);
  if (name === null) return { info: null, thumb: null };
  return entry?.done ?? { info: infoFromName(name), thumb: null };
}
