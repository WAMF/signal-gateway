import { beforeEach, describe, expect, test } from "bun:test";
import { SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import { AttachmentHandOff } from "./attachmentHandOff";
import type { AttachmentUploadLink } from "./attachmentLink";
import type { IngestLink, IngestRequest, IngestResult } from "./ingestLink";
import { createLogger } from "./logger";
import { Receiver } from "./receiver";

const ACCOUNT = "+10000000000";
const GROUP_ID = "synthetic-group-id";
const ALIAS = "test-group";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

class FakeIngest implements IngestLink {
  calls: IngestRequest[] = [];
  answers: IngestResult[] = [];
  async ingest(request: IngestRequest): Promise<IngestResult> {
    this.calls.push(request);
    return this.answers.shift() ?? "ok";
  }
}

let transport: FakeTransport;
let client: SignalClient;
let link: FakeIngest;
let open: boolean;
let fetched: { groupId: string; id: string }[];
let uploads: number;
let lines: string[];
let receiver: Receiver;

beforeEach(async () => {
  transport = new FakeTransport(ACCOUNT);
  client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock: new ManualClock() });
  link = new FakeIngest();
  open = true;
  fetched = [];
  uploads = 0;
  lines = [];
  const logger = createLogger((line) => lines.push(line));
  const upload: AttachmentUploadLink = {
    upload: async () => ({ fileRef: `storage-${++uploads}` }),
  };
  const handOff = new AttachmentHandOff({
    source: {
      getAttachment: async (groupId, id) => {
        fetched.push({ groupId, id });
        return PNG;
      },
    },
    upload,
    logger,
  });
  receiver = new Receiver({
    client,
    link,
    gateway: { isOpen: () => open },
    groups: { [ALIAS]: GROUP_ID },
    logger,
    epoch: 1,
    eventKeySecret: Buffer.from("synthetic-sender-ref-key"),
    handOff,
  });
  receiver.start();
  await client.start();
});

const settle = async () => {
  for (let i = 0; i < 8; i++) await flush();
};
const file = (id: string) => ({ id, contentType: "image/png", size: PNG.length, voiceNote: false });
const push = (extra: Record<string, unknown>, sentAt = 1000) =>
  transport.pushMessage({
    conversation: { kind: "group", groupId: GROUP_ID },
    sender: "+19999999999",
    sentAt,
    text: "",
    ...extra,
  });

describe("receiver with files", () => {
  test("a message with a file goes to ingest with a stored entry, and the Signal group ID stays in the gateway", async () => {
    push({ attachments: [file("A1")] });
    await settle();
    expect(fetched).toEqual([{ groupId: GROUP_ID, id: "A1" }]);
    expect(link.calls).toHaveLength(1);
    expect(link.calls[0]?.text).toBe("");
    expect(link.calls[0]?.attachments).toEqual([
      {
        kind: "stored",
        fileRef: "storage-1",
        media: "image",
        contentType: "image/png",
        size: PNG.length,
        voiceNote: false,
      },
    ]);
    expect(JSON.stringify(link.calls)).not.toContain(GROUP_ID);
  });

  test("a message with no file has no attachments field and no fetch", async () => {
    push({ text: "hello" });
    await settle();
    expect(fetched).toEqual([]);
    expect(link.calls[0] && "attachments" in link.calls[0]).toBe(false);
  });

  test("a view-once message is never fetched and is written with a view-once entry", async () => {
    push({ text: "x", viewOnce: true, attachments: [file("A1")] });
    await settle();
    expect(fetched).toEqual([]);
    expect(link.calls[0]?.attachments).toEqual([{ kind: "file-not-shown", reason: "view-once" }]);
  });

  test("messages are handled in order, one at a time, and each file is fetched once even when ingest is retried", async () => {
    link.answers = ["unreachable", "unreachable", "ok", "ok"];
    push({ attachments: [file("A1")] }, 1);
    push({ attachments: [file("B1")] }, 2);
    await settle();
    expect(fetched.map((f) => f.id)).toEqual(["A1", "B1"]);
    expect(link.calls.map((c) => c.signalTimestamp)).toEqual([1, 1, 1, 2]);
    expect(uploads).toBe(2);
  });

  test("a closed gateway fetches nothing: the message is dropped and leaves a sequence gap", async () => {
    open = false;
    push({ attachments: [file("A1")] });
    await settle();
    expect(fetched).toEqual([]);
    expect(link.calls).toEqual([]);
    expect(lines.some((l) => l.includes('"errorCode":"blocked"'))).toBe(true);
  });

  test("a gateway that closes while messages wait drops them without a fetch", async () => {
    push({ attachments: [file("A1")] }, 1);
    open = false;
    push({ attachments: [file("B1")] }, 2);
    await settle();
    expect(fetched.map((f) => f.id)).not.toContain("B1");
  });

  test("without a hand-off, a file is never fetched and every entry is attachment-failed", async () => {
    receiver.stop();
    const bare = new Receiver({
      client,
      link,
      gateway: { isOpen: () => open },
      groups: { [ALIAS]: GROUP_ID },
      logger: createLogger((line) => lines.push(line)),
      epoch: 2,
      eventKeySecret: Buffer.from("synthetic-sender-ref-key"),
    });
    bare.start();
    push({ attachments: [file("A1"), file("A2")] });
    await settle();
    expect(fetched).toEqual([]);
    expect(link.calls[0]?.attachments).toEqual([
      { kind: "file-not-shown", reason: "attachment-failed" },
      { kind: "file-not-shown", reason: "attachment-failed" },
    ]);
  });
});
