import { describe, expect, test } from "bun:test";
import { type IncomingAttachment, MAX_ATTACHMENT_BYTES } from "@wamf/signal-cli-client";
import {
  AttachmentHandOff,
  FETCH_WINDOW_MS,
  type AttachmentHandOff as HandOffType,
  type PendingFiles,
} from "./attachmentHandOff";
import type { AttachmentUploadLink, UploadResult } from "./attachmentLink";
import { createLogger } from "./logger";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode("%PDF-1.7 synthetic");
const AAC = Uint8Array.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x00, 9]);
// A file-name marker, joined at run time so that no source file holds the joined text.
const PREFIX = ["TEST", "SYNTH", "FILENAME"].join("-");
const NAME = `${PREFIX}-hand-1.png`;
const T0 = 1_000_000;

class FakeSource {
  calls: { groupId: string; id: string }[] = [];
  answers = new Map<string, Uint8Array | Error>();
  active = 0;
  maxActive = 0;
  async getAttachment(groupId: string, id: string): Promise<Uint8Array> {
    this.calls.push({ groupId, id });
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    this.active--;
    const answer = this.answers.get(id);
    if (answer === undefined || answer instanceof Error) throw answer ?? new Error("no file");
    return answer;
  }
}
class FakeUpload implements AttachmentUploadLink {
  calls: { size: number; contentType: string }[] = [];
  next: UploadResult[] = [];
  n = 0;
  async upload(bytes: Uint8Array, contentType: string): Promise<UploadResult> {
    this.calls.push({ size: bytes.length, contentType });
    return this.next.shift() ?? { fileRef: `storage-${++this.n}` };
  }
}

function setup(now = T0) {
  const source = new FakeSource();
  const upload = new FakeUpload();
  const lines: string[] = [];
  const handOff: HandOffType = new AttachmentHandOff({
    source,
    upload,
    logger: createLogger((l) => lines.push(l)),
    now: () => now,
  });
  return { source, upload, lines, handOff };
}
const pending = (entries: IncomingAttachment[], extra: Partial<PendingFiles> = {}): PendingFiles => ({
  groupId: "synthetic-group-id",
  groupAlias: "test-group",
  entries,
  viewOnce: false,
  acceptedAt: T0,
  ...extra,
});
const png = (id: string, extra: Partial<IncomingAttachment> = {}): IncomingAttachment => ({
  id,
  contentType: "image/png",
  size: PNG.length,
  voiceNote: false,
  ...extra,
});

describe("attachment hand-off", () => {
  test("an allowed file is fetched, checked, uploaded, and becomes a stored entry with the real size", async () => {
    const { handOff, source, upload } = setup();
    source.answers.set("A1", PNG);
    const out = await handOff.run(pending([png("A1", { fileName: "../Plan A.png", size: 999 })]));
    expect(out).toEqual([
      {
        kind: "stored",
        fileRef: "storage-1",
        media: "image",
        contentType: "image/png",
        size: PNG.length,
        fileName: "Plan A.png",
        voiceNote: false,
      },
    ]);
    expect(source.calls).toEqual([{ groupId: "synthetic-group-id", id: "A1" }]);
    expect(upload.calls).toEqual([{ size: PNG.length, contentType: "image/png" }]);
  });

  test("the voice note flag is kept for audio, and an image cannot be a voice note", async () => {
    const { handOff, source } = setup();
    source.answers.set("V1", AAC);
    source.answers.set("P1", PNG);
    const out = await handOff.run(
      pending([
        { id: "V1", contentType: "audio/aac", size: AAC.length, voiceNote: true },
        png("P1", { voiceNote: true }),
      ]),
    );
    expect(out.map((e) => (e.kind === "stored" ? e.voiceNote : null))).toEqual([true, false]);
  });

  test("a view-once message is never fetched: every file is file-not-shown (view-once)", async () => {
    const { handOff, source, upload } = setup();
    source.answers.set("A1", PNG);
    const out = await handOff.run(pending([png("A1"), png("A2")], { viewOnce: true }));
    expect(out).toEqual([
      { kind: "file-not-shown", reason: "view-once" },
      { kind: "file-not-shown", reason: "view-once" },
    ]);
    expect(source.calls).toEqual([]);
    expect(upload.calls).toEqual([]);
  });

  test.each([
    ["a type that is not allowed", png("A1", { contentType: "image/svg+xml" }), "type"],
    ["a macro type", png("A1", { contentType: "application/vnd.ms-excel.sheet.macroEnabled.12" }), "type"],
    ["no type", png("A1", { contentType: undefined }), "type"],
    ["a declared size over 20 MB", png("A1", { size: MAX_ATTACHMENT_BYTES + 1 }), "size"],
    ["no declared size", png("A1", { size: undefined }), "size"],
  ])("%s is not fetched and is file-not-shown (%#)", async (_name, entry, reason) => {
    const { handOff, source, upload } = setup();
    source.answers.set("A1", PNG);
    expect(await handOff.run(pending([entry]))).toEqual([
      { kind: "file-not-shown", reason: reason as "type" | "size" },
    ]);
    expect(source.calls).toEqual([]);
    expect(upload.calls).toEqual([]);
  });

  test("a real size over 20 MB is not stored, whatever the declared size says", async () => {
    const { handOff, source, upload } = setup();
    source.answers.set("A1", new Uint8Array(MAX_ATTACHMENT_BYTES + 1));
    expect(await handOff.run(pending([png("A1", { size: 10 })]))).toEqual([{ kind: "file-not-shown", reason: "size" }]);
    expect(upload.calls).toEqual([]);
  });

  test("a signature that does not match the type is not stored", async () => {
    const { handOff, source, upload } = setup();
    source.answers.set("A1", PDF);
    source.answers.set("A2", new TextEncoder().encode("<svg><script>x</script></svg>"));
    const out = await handOff.run(pending([png("A1"), png("A2")]));
    expect(out).toEqual([
      { kind: "file-not-shown", reason: "signature" },
      { kind: "file-not-shown", reason: "signature" },
    ]);
    expect(upload.calls).toEqual([]);
  });

  test("a failed fetch, a missing ID and a failed upload are attachment-failed, and the others still go on", async () => {
    const { handOff, source, upload } = setup();
    source.answers.set("A1", new Error("boom"));
    source.answers.set("A3", PNG);
    source.answers.set("A4", PNG);
    upload.next = [{ fileRef: "ok-1" }, "failed"];
    const out = await handOff.run(pending([png("A1"), png("A2", { id: undefined }), png("A3"), png("A4")]));
    expect(out.map((e) => (e.kind === "stored" ? "stored" : e.reason))).toEqual([
      "attachment-failed",
      "attachment-failed",
      "stored",
      "attachment-failed",
    ]);
  });

  test("files are fetched one at a time, in order", async () => {
    const { handOff, source } = setup();
    for (const id of ["A1", "A2", "A3"]) source.answers.set(id, PNG);
    await handOff.run(pending([png("A1"), png("A2"), png("A3")]));
    expect(source.calls.map((c) => c.id)).toEqual(["A1", "A2", "A3"]);
    expect(source.maxActive).toBe(1);
  });

  test("a message that waited past the sweep window is not fetched", async () => {
    const { handOff, source } = setup(T0 + FETCH_WINDOW_MS + 1);
    source.answers.set("A1", PNG);
    expect(await handOff.run(pending([png("A1")]))).toEqual([{ kind: "file-not-shown", reason: "attachment-failed" }]);
    expect(source.calls).toEqual([]);
    const edge = setup(T0 + FETCH_WINDOW_MS);
    edge.source.answers.set("A1", PNG);
    expect((await edge.handOff.run(pending([png("A1")])))[0]?.kind).toBe("stored");
  });

  test("a message with more than 8 files stores the first 8 and marks the rest as limit", async () => {
    const { handOff, source } = setup();
    const entries = Array.from({ length: 10 }, (_, i) => png(`A${i}`));
    for (const e of entries) source.answers.set(e.id ?? "", PNG);
    const out = await handOff.run(pending(entries));
    expect(out.filter((e) => e.kind === "stored")).toHaveLength(8);
    expect(out.slice(8)).toEqual([
      { kind: "file-not-shown", reason: "limit" },
      { kind: "file-not-shown", reason: "limit" },
    ]);
    expect(source.calls).toHaveLength(8);
  });

  test("a file-not-shown entry has a reason and nothing else: no file name, type or size", async () => {
    const { handOff } = setup();
    const out = await handOff.run(pending([png("A1", { contentType: "image/svg+xml", fileName: NAME, size: 123 })]));
    expect(out).toEqual([{ kind: "file-not-shown", reason: "type" }]);
    expect(JSON.stringify(out)).not.toContain(PREFIX);
  });

  test("the log holds fixed codes and counts only", async () => {
    const { handOff, source, upload, lines } = setup();
    source.answers.set("A1", PNG);
    source.answers.set("A2", PDF);
    source.answers.set("A3", new Error("SECRET-ERROR-TEXT"));
    await handOff.run(
      pending([
        png("A1", { fileName: NAME }),
        png("A2", { fileName: NAME }),
        png("A3", { fileName: NAME }),
        png("A4", { contentType: "text/html", fileName: NAME }),
      ]),
    );
    expect(upload.calls).toHaveLength(1);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed.map((p) => `${p.event}${p.errorCode ? `:${p.errorCode}` : ""}`)).toEqual([
      "attachment.stored",
      "attachment.skipped:signature",
      "attachment.failed",
      "attachment.skipped:type",
    ]);
    const text = lines.join("\n");
    for (const secret of [PREFIX, "SECRET", "synthetic-group-id", "image/png", "A1", ".png"])
      expect(text).not.toContain(secret);
    for (const p of parsed) expect(Object.keys(p).sort()).toEqual(expect.arrayContaining(["at", "event"]));
  });
});
