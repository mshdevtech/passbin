/**
 * What a file really is, from its first bytes (and, for ZIP-based formats, its table of
 * contents), and whether that fits its extension. Runs on this device only; it reads a few KB,
 * never the whole file.
 *
 * The check is meant to stay quiet unless it is sure: an extension it doesn't know, or a text
 * format, is never reported as wrong just because the contents weren't recognized.
 */
export type FileKind = "image" | "video" | "audio" | "archive" | "document" | "text" | "program" | "font" | "other";

type Type = {
  label: string;
  kind: FileKind;
  exts: string[];
  /** Extensions that are also fine for these contents, without being this type's own. */
  alsoOk?: string[];
  /** Images a browser may be able to show. */
  mime?: string;
  /** Every valid file of this type is recognized, so one that isn't is not of this type. */
  strict?: boolean;
  /** Says little about a file with an unknown extension: other formats build on it (Sketch files are ZIPs), or its signature is short. */
  vague?: boolean;
  /** Contents vary too much to call a file with this extension wrong. */
  loose?: boolean;
};

const OOXML = {
  word: ["docx", "docm", "dotx", "dotm"],
  excel: ["xlsx", "xlsm", "xlsb", "xltx", "xltm"],
  powerpoint: ["pptx", "pptm", "potx", "ppsx", "ppsm"],
};
const AUDIO = ["mp3", "aac", "flac", "wav", "aif", "aiff", "ape", "tta"];

const TYPES = {
  png: { label: "PNG image", kind: "image", exts: ["png", "apng"], mime: "image/png", strict: true },
  jpeg: { label: "JPEG image", kind: "image", exts: ["jpg", "jpeg", "jpe", "jfif"], mime: "image/jpeg", strict: true },
  gif: { label: "GIF image", kind: "image", exts: ["gif"], mime: "image/gif", strict: true },
  webp: { label: "WebP image", kind: "image", exts: ["webp"], mime: "image/webp", strict: true },
  avif: { label: "AVIF image", kind: "image", exts: ["avif"], mime: "image/avif", strict: true },
  heic: { label: "HEIC image", kind: "image", exts: ["heic", "heif", "hif"], mime: "image/heic", strict: true },
  bmp: { label: "BMP image", kind: "image", exts: ["bmp", "dib"], mime: "image/bmp" },
  ico: { label: "ICO icon", kind: "image", exts: ["ico"], mime: "image/x-icon" },
  svg: { label: "SVG image", kind: "image", exts: ["svg"], alsoOk: ["xml", "txt", "html"], mime: "image/svg+xml", strict: true },
  tiff: { label: "TIFF image", kind: "image", exts: ["tif", "tiff"], mime: "image/tiff", strict: true, vague: true },
  psd: { label: "Photoshop file", kind: "image", exts: ["psd", "psb"], strict: true },

  mp4: { label: "MP4 video", kind: "video", exts: ["mp4", "m4v"], alsoOk: ["mov", "m4a", "m4b", "m4r", "3gp", "3g2", "f4v"], strict: true, vague: true },
  mov: { label: "QuickTime video", kind: "video", exts: ["mov", "qt"], alsoOk: ["mp4", "m4v", "m4a"], vague: true },
  matroska: { label: "Matroska video", kind: "video", exts: ["mkv", "webm"], alsoOk: ["mka", "mk3d"], strict: true },
  avi: { label: "AVI video", kind: "video", exts: ["avi"], strict: true },
  asf: { label: "Windows Media file", kind: "video", exts: ["wmv", "wma", "asf"], strict: true },

  m4a: { label: "M4A audio", kind: "audio", exts: ["m4a", "m4b", "m4r"], alsoOk: ["mp4", "aac"] },
  mp3: { label: "MP3 audio", kind: "audio", exts: ["mp3"], alsoOk: AUDIO, vague: true }, // an ID3 tag can start other audio files too
  aac: { label: "AAC audio", kind: "audio", exts: ["aac"], alsoOk: ["mp3"], vague: true },
  wav: { label: "WAV audio", kind: "audio", exts: ["wav", "wave"], strict: true },
  flac: { label: "FLAC audio", kind: "audio", exts: ["flac"], strict: true },
  ogg: { label: "Ogg media", kind: "audio", exts: ["ogg", "oga", "ogv", "opus", "spx"], strict: true },

  pdf: { label: "PDF document", kind: "document", exts: ["pdf"], alsoOk: ["ai"], strict: true },
  word: { label: "Word document", kind: "document", exts: OOXML.word, alsoOk: ["zip"], strict: true },
  excel: { label: "Excel workbook", kind: "document", exts: OOXML.excel, alsoOk: ["zip"], strict: true },
  powerpoint: { label: "PowerPoint presentation", kind: "document", exts: OOXML.powerpoint, alsoOk: ["zip"], strict: true },
  // The old binary formats share one container; their kind is taken from the extension.
  oldWord: { label: "Word document", kind: "document", exts: ["doc", "dot"], strict: true },
  oldExcel: { label: "Excel workbook", kind: "document", exts: ["xls", "xlt"], strict: true },
  oldPowerpoint: { label: "PowerPoint presentation", kind: "document", exts: ["ppt", "pps"], strict: true },
  // Password-protected .docx/.xlsx/.pptx files are stored in this container as well.
  ole: { label: "Microsoft Office file", kind: "document", exts: [], alsoOk: ["doc", "dot", "xls", "xlt", "ppt", "pps", "msi", "msg", ...OOXML.word, ...OOXML.excel, ...OOXML.powerpoint], vague: true },
  odf: { label: "OpenDocument file", kind: "document", exts: ["odt", "ods", "odp", "odg"], alsoOk: ["zip"], strict: true },
  epub: { label: "EPUB book", kind: "document", exts: ["epub"], alsoOk: ["zip"], strict: true },
  rtf: { label: "RTF document", kind: "document", exts: ["rtf"], alsoOk: ["doc"], strict: true },

  zip: { label: "ZIP archive", kind: "archive", exts: ["zip"], alsoOk: ["jar", "war"], strict: true, vague: true },
  gzip: { label: "GZIP archive", kind: "archive", exts: ["gz", "tgz"], alsoOk: ["svgz"], strict: true, vague: true },
  bzip2: { label: "BZIP2 archive", kind: "archive", exts: ["bz2", "tbz2"], strict: true, vague: true },
  xz: { label: "XZ archive", kind: "archive", exts: ["xz", "txz"], strict: true, vague: true },
  zstd: { label: "Zstandard archive", kind: "archive", exts: ["zst"], strict: true, vague: true },
  sevenZip: { label: "7-Zip archive", kind: "archive", exts: ["7z"], strict: true },
  rar: { label: "RAR archive", kind: "archive", exts: ["rar"], alsoOk: ["cbr"], strict: true },
  tar: { label: "TAR archive", kind: "archive", exts: ["tar"], vague: true },
  dmg: { label: "Mac disk image", kind: "archive", exts: ["dmg"], loose: true },
  iso: { label: "Disk image", kind: "archive", exts: ["iso", "img"], loose: true },

  exe: { label: "Windows program", kind: "program", exts: ["exe", "dll"], alsoOk: ["com"], strict: true },
  msi: { label: "Windows installer", kind: "program", exts: ["msi"], strict: true },
  elf: { label: "Linux program", kind: "program", exts: [] },
  macho: { label: "Mac program", kind: "program", exts: [] },
  apk: { label: "Android app", kind: "program", exts: ["apk"], alsoOk: ["zip", "jar", "aar"], strict: true },
  jar: { label: "Java archive", kind: "program", exts: ["jar", "war"], alsoOk: ["zip"] },

  font: { label: "Font", kind: "font", exts: ["ttf", "otf", "ttc", "woff", "woff2"], strict: true },
  sqlite: { label: "SQLite database", kind: "other", exts: ["sqlite", "sqlite3"], alsoOk: ["db"], strict: true, vague: true },

  html: { label: "HTML page", kind: "text", exts: ["html", "htm", "xhtml"] },
  xml: { label: "XML file", kind: "text", exts: ["xml"], alsoOk: ["svg", "xls", "doc"] }, // Office 2003 XML
  text: { label: "Text file", kind: "text", exts: ["txt", "text", "log"] },
  csv: { label: "CSV table", kind: "text", exts: ["csv", "tsv"] },
  json: { label: "JSON file", kind: "text", exts: ["json"] },
  markdown: { label: "Markdown file", kind: "text", exts: ["md", "markdown"] },
  code: { label: "Code", kind: "text", exts: ["js", "mjs", "cjs", "jsx", "tsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php", "sh", "sql", "css", "scss", "yml", "yaml", "toml", "ini", "vue"] },
} satisfies Record<string, Type>;

type TypeId = keyof typeof TYPES;
const type = (id: TypeId): Type => TYPES[id];
const BY_EXT = new Map((Object.keys(TYPES) as TypeId[]).flatMap((id) => type(id).exts.map((e) => [e, id] as const)));

export const extOf = (name: string) => /[^.]\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() ?? "";

const HEAD = 4096;
/** Biggest ZIP table of contents that is read to tell a .docx from a plain .zip. */
const MAX_DIRECTORY = 1024 * 1024;

const read = async (b: Blob, from: number, to: number) => new Uint8Array(await b.slice(from, to).arrayBuffer());
/** One character per byte. Not TextDecoder("latin1"): that is windows-1252, which changes bytes 0x80 to 0x9f. */
const chars = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join("");

/** Paths inside a ZIP, from its central directory; null if that can't be read. */
async function zipNames(blob: Blob): Promise<string[] | null> {
  const tailAt = Math.max(0, blob.size - 22 - 65_535); // the end record can be followed by a comment
  const tail = await read(blob, tailAt, blob.size);
  const view = new DataView(tail.buffer);
  let end = tail.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) return null;
  const size = view.getUint32(end + 12, true);
  const offset = view.getUint32(end + 16, true);
  if (size > MAX_DIRECTORY || offset + size > tailAt + end) return null; // huge, ZIP64 or damaged
  const dir = await read(blob, offset, offset + size);
  const dv = new DataView(dir.buffer);
  const names: string[] = [];
  for (let i = 0; i + 46 <= dir.length && dv.getUint32(i, true) === 0x02014b50; ) {
    const n = dv.getUint16(i + 28, true);
    names.push(chars(dir.subarray(i + 46, i + 46 + n)));
    i += 46 + n + dv.getUint16(i + 30, true) + dv.getUint16(i + 32, true);
  }
  return names;
}

function zipType(names: string[]): TypeId {
  const has = (n: string) => names.includes(n);
  const under = (dir: string) => names.some((n) => n.startsWith(dir));
  if (has("[Content_Types].xml")) {
    if (under("word/")) return "word";
    if (under("xl/")) return "excel";
    if (under("ppt/")) return "powerpoint";
  }
  if (has("META-INF/container.xml")) return "epub";
  if (has("META-INF/manifest.xml") && has("content.xml")) return "odf";
  if (has("AndroidManifest.xml")) return "apk";
  if (has("META-INF/MANIFEST.MF")) return "jar";
  return "zip";
}

/** Text in UTF-8 (or UTF-16 with a byte order mark), or null for binary data. */
function asText(b: Uint8Array): string | null {
  if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)) return new TextDecoder(b[0] === 0xff ? "utf-16le" : "utf-16be").decode(b);
  if (b.some((c) => c < 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13 && c !== 27)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b, { stream: true }); // stream: the last character may be cut
  } catch {
    return null;
  }
}

/** The type the contents show, or null. `sure: false`: a ZIP whose table of contents couldn't be read. */
async function sniff(blob: Blob, ext: string): Promise<{ id: TypeId; sure: boolean } | null> {
  const b = await read(blob, 0, HEAD);
  if (!b.length) return null;
  const s = chars(b);
  const at = (i: number, t: string) => s.startsWith(t, i);
  const u32 = (i: number) => (b.length >= i + 4 ? new DataView(b.buffer).getUint32(i) : -1);
  const is = (id: TypeId) => ({ id, sure: true });

  if (at(0, "\x89PNG\r\n\x1a\n")) return is("png");
  if (at(0, "\xff\xd8\xff")) return is("jpeg");
  if (at(0, "GIF87a") || at(0, "GIF89a")) return is("gif");
  if (at(0, "RIFF") || at(0, "RF64")) {
    if (at(8, "WEBP")) return is("webp");
    if (at(8, "WAVE")) return is("wav");
    if (at(8, "AVI ")) return is("avi");
  }
  if (at(4, "ftyp")) {
    const brands = s.slice(8, Math.min(Math.max(u32(0), 12), 256));
    if (/avif|avis/.test(brands)) return is("avif");
    if (/hei[cxms]|hev[cxms]|mif1|msf1/.test(brands)) return is("heic");
    if (/^qt {2}/.test(brands)) return is("mov");
    return is(/^M4[ABP]/.test(brands) ? "m4a" : "mp4");
  }
  if (/^(moov|mdat|wide|free|skip|pnot|styp)/.test(s.slice(4, 8)) && b[0] === 0) return is("mov"); // before "ftyp" existed
  if (at(0, "BM") && u32(6) === 0 && b.length > 26) return is("bmp");
  if (u32(0) === 0x00000100 && b[4]! > 0 && b[5] === 0 && b[9] === 0) return is("ico");
  if (at(0, "II*\0") || at(0, "MM\0*") || at(0, "II+\0") || at(0, "MM\0+")) return is("tiff");
  if (at(0, "8BPS")) return is("psd");
  if (u32(0) === 0x1a45dfa3) return is("matroska");
  if (u32(0) === 0x3026b275) return is("asf");
  if (at(0, "ID3")) return is("mp3");
  if (at(0, "fLaC")) return is("flac");
  if (at(0, "OggS")) return is("ogg");
  if (at(0, "%PDF-") || (ext === "pdf" && s.slice(0, 1024).includes("%PDF-"))) return is("pdf"); // readers accept junk before the header
  if (at(0, "{\\rtf")) return is("rtf");
  if (u32(0) === 0xd0cf11e0) return is("ole");
  if (at(0, "PK\x03\x04") || at(0, "PK\x05\x06") || at(0, "PK\x07\x08")) {
    const names = await zipNames(blob);
    return names ? is(zipType(names)) : { id: "zip", sure: false };
  }
  if (at(0, "\x1f\x8b")) return is("gzip");
  if (/^BZh[1-9]/.test(s)) return is("bzip2");
  if (at(0, "\xfd7zXZ\0")) return is("xz");
  if (u32(0) === 0x28b52ffd) return is("zstd");
  if (at(0, "7z\xbc\xaf\x27\x1c")) return is("sevenZip");
  if (at(0, "Rar!\x1a\x07")) return is("rar");
  if (at(257, "ustar")) return is("tar");
  if (at(0, "SQLite format 3\0")) return is("sqlite");
  if (at(0, "wOFF") || at(0, "wOF2") || at(0, "ttcf") || at(0, "true\0") || at(0, "OTTO\0") || (u32(0) === 0x00010000 && b[4] === 0 && b[5]! > 0)) return is("font");
  if (at(0, "\x7fELF")) return is("elf");
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(u32(0)) || (u32(0) === 0xcafebabe && u32(4) < 32)) return is("macho"); // a Java class has a version >= 45 there

  const text = asText(b);
  if (text !== null) {
    const t = text.replace(/^\ufeff/, "").trimStart();
    if (/^<!doctype html|^<html[\s>]/i.test(t)) return is("html");
    if (/^</.test(t) && /<svg[\s>]/i.test(t) && /^<(\?xml|!--|!doctype svg|svg[\s>])/i.test(t)) return is("svg");
    if (/^<\?xml/i.test(t)) return is(/<html[\s>]/i.test(t) ? "html" : "xml");
    return is("text");
  }
  if (at(0, "MZ")) return is("exe");
  // MPEG audio frames have no signature, only 11 set bits: checked last.
  if (b[0] === 0xff && (b[1]! & 0xf6) === 0xf0) return is("aac");
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x06) !== 0 && (b[2]! & 0xf0) !== 0xf0) return is("mp3");
  return null;
}

export type FileInfo = {
  /** Short name of the type: "PNG image", "PDF document". */
  label: string | null;
  kind: FileKind;
  /** Set for contents a browser may be able to show in an <img>. */
  imageMime?: string;
  /** The contents were looked at (otherwise only the name was). */
  checked?: boolean;
  /** The contents don't fit the extension: one sentence for the person. */
  warning?: string;
};

const withArticle = (label: string) => `${/^([AEIO]|M[4P]|HT|X|RTF|SVG)/.test(label) ? "an" : "a"} ${label}`;

/** What can be said from the name alone, while the bytes aren't on this device. */
export function infoFromName(name: string): FileInfo {
  const ext = extOf(name);
  const id = BY_EXT.get(ext);
  if (id) return { label: type(id).label, kind: type(id).kind };
  return { label: /[a-z]/.test(ext) ? `${ext.toUpperCase()} file` : null, kind: "other" };
}

/** Look at the contents, and compare them with the extension. */
export async function identify(blob: Blob, name: string): Promise<FileInfo> {
  return { ...(await compare(blob, name)), checked: true };
}

async function compare(blob: Blob, name: string): Promise<FileInfo> {
  const byName = infoFromName(name);
  const ext = extOf(name);
  const extId = BY_EXT.get(ext);
  const found = await sniff(blob, ext);

  if (!found) {
    if (!extId || !type(extId).strict) return byName;
    return { label: null, kind: "other", warning: blob.size ? `Named .${ext}, but it doesn't look like ${withArticle(type(extId).label)}` : `Named .${ext}, but the file is empty` };
  }

  const real = type(found.id);
  const info: FileInfo = { label: real.label, kind: real.kind, imageMime: real.mime };
  if (!extId) {
    // No extension, or one we don't know: describe it, unless the contents only show a generic container or text.
    if (ext && byName.label && !real.alsoOk?.includes(ext) && (real.vague || real.kind === "text")) return byName;
    return info;
  }
  const named = type(extId);
  const fits =
    named.loose ||
    found.id === extId ||
    real.alsoOk?.includes(ext) ||
    real.label === named.label || // .doc holding a .docx: Word opens both
    (real.kind === "text" && named.kind === "text") ||
    (!found.sure && !named.mime && ["document", "archive", "program"].includes(named.kind));
  // The extension is the more specific of the two when both fit (.csv is text, .webm is Matroska).
  if (fits) return found.id === extId ? info : { ...byName, imageMime: real.mime ?? (found.id === "xml" ? named.mime : undefined) };
  const what = found.id === "text" ? "plain text" : withArticle(real.label);
  const care = real.kind === "program" ? ". Don't open it unless you trust where it came from" : "";
  return { ...info, warning: `Named .${ext}, but it looks like ${what}${care}` };
}
