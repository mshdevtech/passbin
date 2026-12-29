const SIZE = 160; // px, for a 64 px square on screens with up to 2.5x density
const MAX_BYTES = 50 * 1024 * 1024; // decoding bigger pictures can exhaust a phone's memory
const MAX_SVG = 1024 * 1024;

/** One picture is decoded at a time: ten phone photos at once need gigabytes. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * A small square preview as a data: URL, or null if this browser can't show the picture (HEIC
 * outside Safari, damaged files). The full picture is decoded once and let go, so a long inbox
 * stays light.
 */
export function makeThumbnail(blob: Blob, mime: string): Promise<string | null> {
  if (blob.size > MAX_BYTES) return Promise.resolve(null);
  const job = queue.then(() => draw(blob, mime)).catch(() => null);
  queue = job;
  return job;
}

async function draw(blob: Blob, mime: string): Promise<string | null> {
  // The detected type, not the declared one: a picture named .pdf still gets its preview.
  const typed = blob.slice(0, blob.size, mime);
  if (mime === "image/svg+xml") return blob.size > MAX_SVG ? null : svg(typed); // stays sharp, and some have no size to draw at
  const url = URL.createObjectURL(typed);
  try {
    const img = await load(url);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIZE;
    const ctx = canvas.getContext("2d");
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    if (!ctx || !side) return null;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, SIZE, SIZE);
    return canvas.toDataURL("image/webp", 0.8); // PNG where WebP can't be written (Safari); both keep transparency
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Scripts and outside links in an SVG don't run or load inside an <img>. */
async function svg(blob: Blob): Promise<string> {
  const data = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
  await load(data); // rejects if it can't be shown
  return data;
}

function load(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error("timed out")), 20_000); // never hold up the queue
    img.onload = () => (clearTimeout(timer), resolve(img));
    img.onerror = () => (clearTimeout(timer), reject(new Error("couldn't decode the image")));
    img.src = src;
  });
}
