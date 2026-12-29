import { test } from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "fflate";
import { identify, infoFromName } from "../src/lib/filetype";

const bin = (...parts: (string | number[] | Uint8Array)[]) => new Blob(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : new Uint8Array(p))));
const pad = new Uint8Array(600).fill(0x81); // not text
const zip = (...names: string[]) => bin(zipSync(Object.fromEntries(names.map((n) => [n, new Uint8Array([1, 2, 3])]))));

const PNG = bin("\x89PNG\r\n\x1a\n", pad);
const JPEG = bin("\xff\xd8\xff\xe0", pad);
const PDF = bin("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", pad);
const EXE = bin("MZ\x90\0\x03\0\0\0", pad);
const OLE = bin("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", pad);
const DOCX = zip("[Content_Types].xml", "_rels/.rels", "word/document.xml");
const XLSX = zip("[Content_Types].xml", "xl/workbook.xml");
const ZIP = zip("a.txt", "b/c.txt");
const HTML = bin("<!DOCTYPE html><html><body>404</body></html>");
const TEXT = bin("just some words\n");
const ftyp = (brands: string) => bin([0, 0, 0, 8 + brands.length], "ftyp", brands, pad);
const HEIC = ftyp("heic\0\0\0\0mif1heic");
const MP4 = ftyp("isom\0\0\x02\0isomiso2mp41");

const right: [string, Blob, string][] = [
  ["a.png", PNG, "PNG image"],
  ["a.JPG", JPEG, "JPEG image"],
  ["a.webp", bin("RIFF\0\0\0\0WEBPVP8 ", pad), "WebP image"],
  ["a.heic", HEIC, "HEIC image"],
  ["a.avif", ftyp("avif\0\0\0\0avifmif1"), "AVIF image"],
  ["a.svg", bin('<?xml version="1.0"?>\n<!-- x -->\n<svg xmlns="http://www.w3.org/2000/svg"/>'), "SVG image"],
  ["a.svg", bin('<?xml version="1.0"?>\n<!--', "x".repeat(5000), "-->\n<svg/>"), "SVG image"],
  ["a.pdf", PDF, "PDF document"],
  ["a.pdf", bin("\r\n\r\n%PDF-1.4\n", pad), "PDF document"],
  ["a.docx", DOCX, "Word document"],
  ["a.xlsx", XLSX, "Excel workbook"],
  ["locked.docx", OLE, "Word document"],
  ["a.doc", OLE, "Word document"],
  ["a.doc", DOCX, "Word document"],
  ["a.xls", OLE, "Excel workbook"],
  ["a.msi", OLE, "Windows installer"],
  ["a.zip", ZIP, "ZIP archive"],
  ["a.zip", DOCX, "ZIP archive"],
  ["a.jar", ZIP, "Java archive"],
  ["damaged.docx", bin("PK\x03\x04", pad), "Word document"], // can't be read well enough to say
  ["a.tar.gz", bin("\x1f\x8b\x08", pad), "GZIP archive"],
  ["a.mp4", MP4, "MP4 video"],
  ["a.mov", ftyp("qt  \0\0\0\0qt  "), "QuickTime video"],
  ["a.m4a", MP4, "M4A audio"],
  ["a.webm", bin("\x1a\x45\xdf\xa3", pad), "Matroska video"],
  ["a.mp3", bin("ID3\x04", pad), "MP3 audio"],
  ["a.mp3", bin("\xff\xfb\x90\x64", pad), "MP3 audio"],
  ["a.mp3", bin(pad), "MP3 audio"], // junk before the first frame
  ["a.flac", bin("ID3\x04", pad), "FLAC audio"],
  ["a.exe", EXE, "Windows program"],
  ["a.dmg", bin("BZh9", pad), "Mac disk image"],
  ["a.txt", TEXT, "Text file"],
  ["empty.txt", bin(), "Text file"],
  ["old.txt", bin("caf\xe9\n"), "Text file"], // Windows-1252
  ["a.txt", bin("BM or MZ, plain words"), "Text file"],
  ["a.txt", HTML, "Text file"],
  ["a.csv", TEXT, "CSV table"],
  ["a.py", TEXT, "Code"],
];
for (const [name, blob, label] of right) {
  test(`${name} (${label}) fits its name`, async () => {
    const info = await identify(blob, name);
    assert.equal(info.warning, undefined);
    assert.equal(info.label, label);
  });
}

const wrong: [string, Blob, string][] = [
  ["a.pdf", PNG, "Named .pdf, but it looks like a PNG image"],
  ["a.png", JPEG, "Named .png, but it looks like a JPEG image"],
  ["IMG_1.HEIC", JPEG, "Named .heic, but it looks like a JPEG image"],
  ["a.jpg", HEIC, "Named .jpg, but it looks like a HEIC image"],
  ["a.png", MP4, "Named .png, but it looks like an MP4 video"],
  ["report.pdf", HTML, "Named .pdf, but it looks like an HTML page"],
  ["a.zip", TEXT, "Named .zip, but it looks like plain text"],
  ["a.docx", ZIP, "Named .docx, but it looks like a ZIP archive"],
  ["a.docx", XLSX, "Named .docx, but it looks like an Excel workbook"],
  ["a.csv", XLSX, "Named .csv, but it looks like an Excel workbook"],
  ["a.txt", PNG, "Named .txt, but it looks like a PNG image"],
  ["invoice.pdf", EXE, "Named .pdf, but it looks like a Windows program. Don't open it unless you trust where it came from"],
  ["a.png", bin(pad), "Named .png, but it doesn't look like a PNG image"],
  ["a.png", bin(), "Named .png, but the file is empty"],
];
for (const [name, blob, warning] of wrong) {
  test(`${name}: ${warning}`, async () => assert.equal((await identify(blob, name)).warning, warning));
}

test("a picture with the wrong name still counts as a picture", async () => {
  const info = await identify(PNG, "a.pdf");
  assert.equal(info.imageMime, "image/png");
  assert.equal((await identify(PDF, "a.png")).imageMime, undefined);
});

test("unknown and missing extensions are described, never reported as wrong", async () => {
  const cases: [string, Blob, string | null][] = [
    ["design.sketch", ZIP, "SKETCH file"],
    ["photo.dng", bin("II*\0", pad), "DNG file"],
    ["raw.cr3", ftyp("crx \0\0\0\x01crx isom"), "CR3 file"],
    ["main.zig", TEXT, "ZIG file"],
    ["data.bin", bin(pad), "BIN file"],
    ["download", PDF, "PDF document"],
    ["README", TEXT, "Text file"],
    ["mystery", bin(pad), null],
    ["release v1.2", ZIP, "ZIP archive"],
  ];
  for (const [name, blob, label] of cases) {
    const info = await identify(blob, name);
    assert.deepEqual([info.label, info.warning], [label, undefined], name);
  }
});

test("without the bytes, the name decides", () => {
  assert.equal(infoFromName("a.pdf").label, "PDF document");
  assert.equal(infoFromName("a.pdf").checked, undefined);
  assert.equal(infoFromName(".gitignore").label, null);
});

test("only a small part of a big file is read", async () => {
  let bytes = 0;
  const big = new Blob([Buffer.from("PK\x03\x04", "latin1"), new Uint8Array(20 * 1024 * 1024)]);
  const slice = big.slice.bind(big);
  big.slice = (from = 0, to = big.size, t) => ((bytes += to - from), slice(from, to, t));
  await identify(big, "a.zip");
  assert.ok(bytes < 100_000, `${bytes} bytes`);
});
