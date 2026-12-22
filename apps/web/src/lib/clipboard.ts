import { toast } from "./toast";

/** Copy text; throws if the browser blocks it. Falls back to execCommand on plain-http LAN origins where the Clipboard API is missing. */
export async function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) throw new Error("blocked by the browser");
}

/** Copy text, or say that it couldn't be copied. Returns whether it was. */
export async function copyOrWarn(text: string): Promise<boolean> {
  try {
    await copyText(text);
    return true;
  } catch {
    toast("Couldn't copy: the browser blocked the clipboard. Select the text and copy it yourself.");
    return false;
  }
}

export const isLink = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());

/** The Clipboard API can take images here (secure context, ClipboardItem). Safari included. */
export const canCopyImage = () => typeof ClipboardItem !== "undefined" && !!navigator.clipboard?.write && window.isSecureContext;

/**
 * Copy an image (from an object URL) to the clipboard as PNG, the one image type every browser
 * accepts on paste. The ClipboardItem gets a Promise, created right in the click handler:
 * Safari only allows clipboard writes that start synchronously inside the user gesture.
 */
export async function copyImage(url: string, mime?: string) {
  if (!canCopyImage()) throw new Error("unsupported");
  const png = (async () => {
    const blob = await (await fetch(url)).blob();
    if ((mime ?? blob.type) === "image/png") return blob.type === "image/png" ? blob : new Blob([blob], { type: "image/png" });
    return toPng(url);
  })();
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

/** Draw any image the browser can decode (JPEG, WebP, GIF, SVG, HEIC on Safari...) and re-encode it as PNG. */
function toPng(url: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || 1;
      canvas.height = img.naturalHeight || 1;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("no canvas"));
      ctx.drawImage(img, 0, 0);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("couldn't encode PNG"))), "image/png");
    };
    img.onerror = () => reject(new Error("couldn't decode the image"));
    img.src = url;
  });
}

/**
 * A URL split into pieces with a line-break opportunity after each `/ ? & = # .`, so a long link
 * wraps between its parts instead of in the middle of a word (render the pieces joined by <wbr>).
 */
export const urlParts = (url: string) => url.replace(/([/?&=#.])/g, "$1\n").split("\n").filter(Boolean); // no lookbehind: Safari < 16.4
