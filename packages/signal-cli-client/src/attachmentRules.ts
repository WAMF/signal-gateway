/**
 * The interim attachment rules. Pure code: no
 * network, no storage, no log. The gateway uses it to check a file before and after the fetch. The backend uses it to check
 * what the gateway reports. A later version can replace the limits.
 */

/** 20 MB for each file. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Files in one message that the gateway stores. A message with more shows the rest as `file-not-shown`. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 8;

/** The media group of an allowed content type. */
export type AttachmentMedia = "image" | "audio" | "document";

/** The file kind that a signature check finds. */
type Signature =
  | "jpeg"
  | "png"
  | "gif"
  | "webp"
  | "heic"
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "aac"
  | "mp4"
  | "mp3"
  | "ogg";

/**
 * The allowed types. SVG is not here (it can carry script). The macro types are not here (DOCM, XLSM, PPTM). Every other type
 * is refused. `signatures` lists the file kinds that may stand behind the declared type.
 */
const ALLOWED: Record<string, { media: AttachmentMedia; signatures: Signature[] }> = {
  "image/jpeg": { media: "image", signatures: ["jpeg"] },
  "image/png": { media: "image", signatures: ["png"] },
  "image/webp": { media: "image", signatures: ["webp"] },
  "image/gif": { media: "image", signatures: ["gif"] },
  "image/heic": { media: "image", signatures: ["heic"] },
  "application/pdf": { media: "document", signatures: ["pdf"] },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
    media: "document",
    signatures: ["docx"],
  },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { media: "document", signatures: ["xlsx"] },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": {
    media: "document",
    signatures: ["pptx"],
  },
  // A Signal voice note is AAC. It can be a raw AAC stream or an MPEG-4 container. A live capture decides.
  "audio/aac": { media: "audio", signatures: ["aac", "mp4"] },
  "audio/mp4": { media: "audio", signatures: ["mp4"] },
  "audio/m4a": { media: "audio", signatures: ["mp4"] },
  "audio/x-m4a": { media: "audio", signatures: ["mp4"] },
  "audio/mpeg": { media: "audio", signatures: ["mp3"] },
  "audio/ogg": { media: "audio", signatures: ["ogg"] },
};

/** The allowed content types, in plain form. An app can use them for its file picker and its first check. */
export const ALLOWED_CONTENT_TYPES: readonly string[] = Object.keys(ALLOWED);

/** The declared content type in its plain form: lower case, with no parameter. */
export function normalizeContentType(value: string): string {
  return (value.split(";")[0] ?? "").trim().toLowerCase();
}

/** The media group of an allowed content type, or `undefined` when the type is not allowed. */
export function mediaOf(contentType: string): AttachmentMedia | undefined {
  return ALLOWED[normalizeContentType(contentType)]?.media;
}

/** The result of the check before any fetch. */
export type DeclaredCheck =
  | {
      /** The file may be fetched. */
      ok: true;
      /** The content type in its plain form. */
      contentType: string;
      /** The media group of the type. */
      media: AttachmentMedia;
    }
  | {
      /** The file is refused before the fetch. */
      ok: false;
      /** The reason: the size is not valid, or the type is not allowed. */
      reason: "size" | "type";
};

/** The check before any fetch: the declared size and the declared type. A file that fails is not fetched. */
export function checkDeclared(declared: { contentType: string | undefined; size: number | undefined }): DeclaredCheck {
  const contentType = normalizeContentType(declared.contentType ?? "");
  const media = ALLOWED[contentType]?.media;
  if (media === undefined) return { ok: false, reason: "type" };
  const { size } = declared;
  if (size === undefined || !Number.isSafeInteger(size) || size < 1 || size > MAX_ATTACHMENT_BYTES) {
    return { ok: false, reason: "size" };
  }
  return { ok: true, contentType, media };
}

const startsWith = (bytes: Uint8Array, at: number, text: string) => {
  if (bytes.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

const HEIC_BRANDS = ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"];
const MP4_BRANDS = ["M4A ", "M4B ", "mp41", "mp42", "isom", "iso2", "dash"];

function ftypBrand(bytes: Uint8Array): string | undefined {
  if (!startsWith(bytes, 4, "ftyp") || bytes.length < 12) return undefined;
  return String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
}

/** The names in the central directory of a ZIP file. The data is not unpacked. `undefined` when the directory is not valid. */
function zipNames(bytes: Uint8Array): string[] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is at the end. A comment of up to 65535 bytes can follow it.
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let i = bytes.length - 22; i >= lowest; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;
  const entries = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const names: string[] = [];
  for (let n = 0; n < entries; n++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return undefined;
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    if (at + 46 + nameLength > bytes.length) return undefined;
    names.push(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

/** An Office file: the kind by its main part, and a macro project makes it a macro type, which is refused. */
function officeKind(bytes: Uint8Array): "docx" | "xlsx" | "pptx" | undefined {
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) return undefined;
  const names = zipNames(bytes);
  if (!names) return undefined;
  const lower = names.map((name) => name.toLowerCase());
  if (lower.some((name) => name.endsWith("vbaproject.bin"))) return undefined;
  if (!lower.includes("[content_types].xml")) return undefined;
  if (names.includes("word/document.xml")) return "docx";
  if (names.includes("xl/workbook.xml")) return "xlsx";
  if (names.includes("ppt/presentation.xml")) return "pptx";
  return undefined;
}

/** The file kind that the first bytes show, or `undefined`. */
export function sniffSignature(bytes: Uint8Array): Signature | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (startsWith(bytes, 0, "\x89PNG\r\n\x1a\n")) return "png";
  if (startsWith(bytes, 0, "GIF87a") || startsWith(bytes, 0, "GIF89a")) return "gif";
  if (startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WEBP")) return "webp";
  if (startsWith(bytes, 0, "%PDF-")) return "pdf";
  if (startsWith(bytes, 0, "OggS")) return "ogg";
  const brand = ftypBrand(bytes);
  if (brand !== undefined) {
    if (HEIC_BRANDS.includes(brand)) return "heic";
    if (MP4_BRANDS.includes(brand)) return "mp4";
    return undefined;
  }
  const office = officeKind(bytes);
  if (office) return office;
  // MP3: an ID3 tag, or an MPEG audio frame (11 sync bits, then a layer other than 0). AAC in ADTS: 12 sync bits, layer 0.
  if (startsWith(bytes, 0, "ID3")) return "mp3";
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) return "aac";
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0 && ((bytes[1] ?? 0) & 0x06) !== 0) return "mp3";
  return undefined;
}

/** The check after the fetch: the real size and the file signature must match the declared type. */
export function checkBytes(contentType: string, bytes: Uint8Array): "ok" | "size" | "signature" {
  if (bytes.length < 1 || bytes.length > MAX_ATTACHMENT_BYTES) return "size";
  const allowed = ALLOWED[normalizeContentType(contentType)];
  const kind = sniffSignature(bytes);
  return allowed !== undefined && kind !== undefined && allowed.signatures.includes(kind) ? "ok" : "signature";
}

/** The limit for a stored file name, in characters. */
export const MAX_FILE_NAME_LENGTH = 255;
/** Path separators are removed with what comes before them. Control and direction characters are removed. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the rule is to remove control characters
const NAME_REMOVE = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁦-⁩﻿]/g;

/** The extensions that are right for a validated type. The first one is added by `downloadName` when the name has none of them. */
const EXTENSIONS: Record<string, string[]> = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
  "image/heic": [".heic", ".heif"],
  "application/pdf": [".pdf"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": [".pptx"],
  "audio/aac": [".aac", ".m4a"],
  "audio/mp4": [".m4a", ".mp4"],
  "audio/m4a": [".m4a", ".mp4"],
  "audio/x-m4a": [".m4a", ".mp4"],
  "audio/mpeg": [".mp3"],
  "audio/ogg": [".ogg", ".oga"],
};

/**
 * The file name as it is stored: as given, cut to 255 characters, with path, control and direction characters
 * removed. `undefined` when nothing is left. It is shown as plain text and never logged. The name that a download uses is
 * another value: see `downloadName`.
 */
export function sanitizeFileName(name: string | null | undefined): string | undefined {
  if (typeof name !== "string") return undefined;
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = Array.from(base.replace(NAME_REMOVE, "").trim()).slice(0, MAX_FILE_NAME_LENGTH).join("").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return undefined;
  return cleaned;
}

/**
 * The name of a download. The file action builds it when it serves the file: the stored name
 * without its extension, plus the extension of the validated content type. So a PDF that arrives as `notes.html` downloads as
 * `notes.pdf`. A name that already ends in an extension of the validated type keeps it (`photo.jpeg` for a JPEG). A name with
 * no usable text becomes `file`. The stored name is never trusted for the extension.
 */
export function downloadName(stored: string | null | undefined, contentType: string): string {
  const extensions = EXTENSIONS[normalizeContentType(contentType)] ?? [];
  const name = sanitizeFileName(stored) ?? "";
  const lower = name.toLowerCase();
  const kept = extensions.find((ext) => lower.endsWith(ext) && name.length > ext.length);
  if (kept !== undefined) return name;
  const dot = name.lastIndexOf(".");
  const stem = (dot >= 0 && /^\.[A-Za-z0-9]{1,10}$/.test(name.slice(dot)) ? name.slice(0, dot) : name).trimEnd();
  const add = extensions[0] ?? "";
  const room = MAX_FILE_NAME_LENGTH - add.length;
  return `${Array.from(stem === "" ? "file" : stem)
    .slice(0, room)
    .join("")
    .trimEnd()}${add}`;
}
