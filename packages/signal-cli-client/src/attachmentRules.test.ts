import { describe, expect, test } from "bun:test";
import {
  checkBytes,
  checkDeclared,
  downloadName,
  MAX_ATTACHMENT_BYTES,
  mediaOf,
  normalizeContentType,
  sanitizeFileName,
  sniffSignature,
} from "./attachmentRules";

// All bytes are synthetic. A file here is the shortest byte string with the right signature.
const ascii = (text: string) => Uint8Array.from(Array.from(text, (c) => c.charCodeAt(0)));
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const le = (value: number, bytes: number) => Uint8Array.from({ length: bytes }, (_, i) => (value >>> (8 * i)) & 0xff);

/** A ZIP file with stored (empty) entries: local headers, a central directory and the end record. */
function zip(names: string[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const name of names) {
    const n = ascii(name);
    const local = cat(
      ascii("PK\x03\x04"),
      le(20, 2),
      le(0, 2),
      le(0, 2),
      le(0, 4),
      le(0, 4),
      le(0, 4),
      le(0, 4),
      le(n.length, 2),
      le(0, 2),
      n,
    );
    centrals.push(
      cat(
        ascii("PK\x01\x02"),
        le(20, 2),
        le(20, 2),
        le(0, 2),
        le(0, 2),
        le(0, 4),
        le(0, 4),
        le(0, 4),
        le(0, 4),
        le(n.length, 2),
        le(0, 2),
        le(0, 2),
        le(0, 2),
        le(0, 2),
        le(0, 4),
        le(offset, 4),
        n,
      ),
    );
    locals.push(local);
    offset += local.length;
  }
  const directory = cat(...centrals);
  const end = cat(
    ascii("PK\x05\x06"),
    le(0, 2),
    le(0, 2),
    le(names.length, 2),
    le(names.length, 2),
    le(directory.length, 4),
    le(offset, 4),
    le(0, 2),
  );
  return cat(...locals, directory, end);
}

const SAMPLES = {
  jpeg: cat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), ascii("synthetic")),
  png: cat(ascii("\x89PNG\r\n\x1a\n"), ascii("synthetic")),
  gif: ascii("GIF89a synthetic"),
  webp: cat(ascii("RIFF"), le(8, 4), ascii("WEBPVP8 ")),
  heic: cat(le(24, 4), ascii("ftypheic"), le(0, 4), ascii("mif1heic")),
  pdf: ascii("%PDF-1.7 synthetic"),
  docx: zip(["[Content_Types].xml", "word/document.xml"]),
  xlsx: zip(["[Content_Types].xml", "xl/workbook.xml"]),
  pptx: zip(["[Content_Types].xml", "ppt/presentation.xml"]),
  aac: Uint8Array.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x00]),
  mp4: cat(le(24, 4), ascii("ftypM4A "), le(0, 4), ascii("M4A mp42")),
  mp3: cat(ascii("ID3"), Uint8Array.from([3, 0, 0, 0, 0, 0, 0])),
  ogg: ascii("OggS synthetic"),
};

const TYPES = {
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  aac: "audio/aac",
  mp4: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
} as const;

describe("declared check (before the fetch)", () => {
  test.each(Object.entries(TYPES))("%s is allowed", (_kind, type) => {
    const result = checkDeclared({ contentType: type, size: 1000 });
    expect(result.ok).toBe(true);
  });

  test("the media group of each type", () => {
    expect(mediaOf("image/png")).toBe("image");
    expect(mediaOf("application/pdf")).toBe("document");
    expect(mediaOf("audio/aac")).toBe("audio");
    expect(mediaOf("audio/x-m4a")).toBe("audio");
    expect(mediaOf("image/svg+xml")).toBeUndefined();
  });

  test("the type is read in lower case and without a parameter", () => {
    expect(normalizeContentType(" Image/PNG; charset=binary")).toBe("image/png");
    expect(checkDeclared({ contentType: "IMAGE/JPEG; q=1", size: 5 })).toEqual({
      ok: true,
      contentType: "image/jpeg",
      media: "image",
    });
  });

  test.each([
    "image/svg+xml",
    "application/vnd.ms-word.document.macroEnabled.12",
    "application/vnd.ms-excel.sheet.macroEnabled.12",
    "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
    "application/zip",
    "application/x-msdownload",
    "text/html",
    "application/javascript",
    "video/mp4",
    "application/octet-stream",
    "",
  ])("%j is refused by type", (type) => {
    expect(checkDeclared({ contentType: type, size: 1000 })).toEqual({ ok: false, reason: "type" });
  });

  test("a missing type is refused by type", () => {
    expect(checkDeclared({ contentType: undefined, size: 1000 })).toEqual({ ok: false, reason: "type" });
  });

  test("20 MB passes and one byte more is refused by size", () => {
    expect(checkDeclared({ contentType: "image/png", size: MAX_ATTACHMENT_BYTES }).ok).toBe(true);
    expect(checkDeclared({ contentType: "image/png", size: MAX_ATTACHMENT_BYTES + 1 })).toEqual({
      ok: false,
      reason: "size",
    });
  });

  test.each([undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "a size of %p is refused by size",
    (size) => {
      expect(checkDeclared({ contentType: "image/png", size: size as number })).toEqual({ ok: false, reason: "size" });
    },
  );

  test("a type that is not allowed wins over a size that is too large", () => {
    expect(checkDeclared({ contentType: "image/svg+xml", size: MAX_ATTACHMENT_BYTES + 1 })).toEqual({
      ok: false,
      reason: "type",
    });
  });
});

describe("file signature (after the fetch)", () => {
  test.each(Object.entries(TYPES))("a real %s matches its type", (kind, type) => {
    expect(sniffSignature(SAMPLES[kind as keyof typeof SAMPLES]) as string).toBe(kind);
    expect(checkBytes(type, SAMPLES[kind as keyof typeof SAMPLES])).toBe("ok");
  });

  test("a voice note as a raw AAC stream or as an MPEG-4 container both match audio/aac", () => {
    expect(checkBytes("audio/aac", SAMPLES.aac)).toBe("ok");
    expect(checkBytes("audio/aac", SAMPLES.mp4)).toBe("ok");
  });

  test("a PNG declared as a JPEG, and a PDF declared as an image, do not match", () => {
    expect(checkBytes("image/jpeg", SAMPLES.png)).toBe("signature");
    expect(checkBytes("image/png", SAMPLES.pdf)).toBe("signature");
    expect(checkBytes("application/pdf", SAMPLES.docx)).toBe("signature");
    expect(checkBytes("audio/mpeg", SAMPLES.ogg)).toBe("signature");
  });

  test("an Office file must match its own kind", () => {
    expect(checkBytes(TYPES.docx, SAMPLES.xlsx)).toBe("signature");
    expect(checkBytes(TYPES.pptx, SAMPLES.docx)).toBe("signature");
  });

  test("a macro file declared as a plain Office type is refused", () => {
    const macro = zip(["[Content_Types].xml", "word/document.xml", "word/vbaProject.bin"]);
    expect(sniffSignature(macro)).toBeUndefined();
    expect(checkBytes(TYPES.docx, macro)).toBe("signature");
  });

  test("a plain ZIP, a broken ZIP and an executable declared as a document are refused", () => {
    expect(checkBytes(TYPES.docx, zip(["a.txt"]))).toBe("signature");
    expect(checkBytes(TYPES.docx, ascii("PK\x03\x04 not a real directory"))).toBe("signature");
    expect(checkBytes("application/pdf", ascii("MZ\x90\x00 synthetic"))).toBe("signature");
  });

  test("an SVG in a PNG type, and script text in an image type, are refused", () => {
    expect(checkBytes("image/png", ascii("<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>"))).toBe(
      "signature",
    );
    expect(checkBytes("image/jpeg", ascii("<html><script>x</script></html>"))).toBe("signature");
  });

  test("an empty file and a file over 20 MB are refused by size", () => {
    expect(checkBytes("image/png", new Uint8Array(0))).toBe("size");
    expect(checkBytes("image/png", new Uint8Array(MAX_ATTACHMENT_BYTES + 1))).toBe("size");
  });

  test("an ftyp file with an unknown brand is refused", () => {
    expect(sniffSignature(cat(le(24, 4), ascii("ftypqt  "), le(0, 4)))).toBeUndefined();
  });

  test("a type that is not allowed never matches", () => {
    expect(checkBytes("image/svg+xml", SAMPLES.png)).toBe("signature");
  });
});

describe("file name", () => {
  test("a plain name stays as given", () => {
    expect(sanitizeFileName("Report 2026 (final).pdf")).toBe("Report 2026 (final).pdf");
  });

  test("a path is removed, with both separators", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("C:\\Users\\x\\doc.docx")).toBe("doc.docx");
    expect(sanitizeFileName("/data/account.db")).toBe("account.db");
  });

  test("control and direction characters are removed", () => {
    expect(sanitizeFileName("a\u0000b\u001fc\u007f.png")).toBe("abc.png");
    expect(sanitizeFileName("photo\u202egpj.exe")).toBe("photogpj.exe");
    expect(sanitizeFileName("\u2066x\u2069.png")).toBe("x.png");
  });

  test("it is cut to 255 characters", () => {
    expect(sanitizeFileName("a".repeat(400))?.length).toBe(255);
  });

  test.each([undefined, null, "", "   ", ".", "..", "/", "\u202e"])("%p gives no name", (name) => {
    expect(sanitizeFileName(name as string | undefined)).toBeUndefined();
  });

  const PDF_TYPE = "application/pdf";
  const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

  test.each([
    ["notes.html", PDF_TYPE, "notes.pdf"],
    ["report.jar", DOCX_TYPE, "report.docx"],
    ["report.docm", DOCX_TYPE, "report.docx"],
    ["photo", "image/jpeg", "photo.jpg"],
    ["Plan.PDF", PDF_TYPE, "Plan.PDF"],
    ["a.jpeg", "image/jpeg", "a.jpeg"],
    ["voice.exe", "audio/aac", "voice.aac"],
    ["archive.tar.html", PDF_TYPE, "archive.tar.pdf"],
    [".html", PDF_TYPE, "file.pdf"],
    ["a b.html", "audio/mp4", "a b.m4a"],
    [undefined, PDF_TYPE, "file.pdf"],
    ["", "image/png", "file.png"],
  ])("the download name of %j with the validated type %s is %j", (name, type, expected) => {
    expect(downloadName(name, type)).toBe(expected);
  });

  test("the download name keeps the name within 255 characters", () => {
    const out = downloadName("a".repeat(400), "application/pdf");
    expect(out.length).toBe(255);
    expect(out.endsWith(".pdf")).toBe(true);
  });

  test("the stored name is kept as given: the type does not change it", () => {
    expect(sanitizeFileName("notes.html")).toBe("notes.html");
  });
});
