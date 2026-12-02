import type { ConnectorAdapter } from "./adapter";
import type { IngestRequest } from "./ingestLink";
import type { LinkWork } from "./linkQueueLink";
import type { QueuedSend } from "./sendQueueLink";

/** How the project backend behaves in one contract run. */
export type BackendMode = "up" | "down" | "refusing";

/** What a contract run needs from one adapter: the adapter, a switch for the backend behind it, and a way to make the backend push. */
export interface ContractHarness {
  /** The adapter under test. */
  adapter: ConnectorAdapter;
  /** Set how the backend behind the adapter behaves. */
  setBackend(mode: BackendMode): void;
  /**
   * The backend pushes a change to every live watch of that kind. `refresh` is one new refresh request (the harness sends any
   * state-at-start value first, as the real backend does). `queued` is the list of queued sends. `work` is the link work.
   */
  emit: {
    /** Push one new refresh request to the live watches. */
    refresh(): void;
    /** Push the list of queued sends to the live watches. */
    queued(sends: QueuedSend[]): void;
    /** Push the link work to the live watches. */
    work(work: LinkWork | null): void;
    /** The backend refuses every live watch (a bad credential). A refused push must reach no handler. */
    refuse(): void;
  };
}

/** The matchers the contract suite uses. Bun's, Vitest's and Jest's `expect` all fit this shape. */
export interface ContractMatchers {
  /** Pass when the value equals the expected one by identity. */
  toBe(expected: unknown): void;
  /** Pass when the value equals the expected one deeply. */
  toEqual(expected: unknown): void;
  /** Pass when the value holds the expected one. */
  toContain(expected: unknown): void;
  /** Pass when the value is `undefined`. */
  toBeUndefined(): void;
  /** The matchers with the expectation negated. */
  readonly not: ContractMatchers;
  /** The matchers for a promise that resolves. */
  readonly resolves: {
    /** Pass when the promise resolves with `undefined`. */
    toBeUndefined(): PromiseLike<void> | void;
  };
}

/**
 * The test runner functions the contract suite needs. The caller passes them in, so this module imports no test runner and a
 * consumer can run the suite under Bun, Vitest or Jest: `runAdapterContract(name, makeHarness, { describe, test, expect })`.
 */
export interface ContractRunner {
  /** Group tests under a name. */
  describe(name: string, fn: () => void): void;
  /** Register one test. */
  test(name: string, fn: () => void | Promise<void>): void;
  /** The matchers for one value. */
  expect(actual: unknown): ContractMatchers;
}

const REQUEST: IngestRequest = {
  conversation: { kind: "group", ref: "test-group" },
  eventKey: "contract-k1",
  epoch: 1,
  groupSeq: 1,
  signalTimestamp: 1234,
  text: "synthetic",
};

const MOVE_RESULTS = ["ok", "unreachable", "refused", "conflict", "held", "forbidden", "edit-expired", "invalid"];
const LINK_RESULTS = ["ok", "refused", "conflict", "unreachable"];
const LATE_RESULTS = ["recorded", "unreachable", "refused"];
const FILE_STATES = ["ok", "unreachable", "refused", "invalid"];
const RECOVERY_STATES = ["ok", "unreachable", "refused"];
const CANARY_GROUP = "canary-group-name-4f1c";
const CANARY_TEXT = "canary-message-text-9b7e";

const STATE_RESULTS = ["ok", "refused", "unreachable"];
const INGEST_RESULTS = [
  "ok",
  "duplicate",
  "unreachable",
  "refused",
  "invalid",
  "unknown-group",
  "hidden",
  "stopped",
  "stale-epoch",
  "conflict",
  "overflow",
];

/** How the app runs the gateway. It must match the gateway's `DIRECT_MESSAGES`. */
export interface ContractOptions {
  /** Default `false`. With `true`, the adapter must take a direct conversation and a direct send. */
  directMessages?: boolean;
}

/**
 * The contract of a `ConnectorAdapter`. Every project runs this suite against its
 * own adapter, in the `directMessages` mode it runs the gateway in. It checks the fixed-code rule: no call throws, and no result
 * is free text, whatever the backend does.
 */
export function runAdapterContract(
  name: string,
  makeHarness: () => ContractHarness,
  runner: ContractRunner,
  options: ContractOptions = {},
): void {
  const { describe, test, expect } = runner;
  const directMessages = options.directMessages === true;
  describe(`ConnectorAdapter contract: ${name} (directMessages ${directMessages})`, () => {
    test("backend up: state and ingest answer `ok`, and the same message again is `duplicate`", async () => {
      const { adapter, setBackend } = makeHarness();
      setBackend("up");
      expect(await adapter.state.publishGroups([{ groupAlias: "test-group", name: "Test" }])).toBe("ok");
      expect(await adapter.state.heartbeat("connected")).toBe("ok");
      expect(await adapter.ingest.ingest(REQUEST)).toBe("ok");
      expect(await adapter.ingest.ingest(REQUEST)).toBe("duplicate");
      expect(await adapter.sendQueue.readHold("test-group")).toBe("clear");
    });

    test("backend down: every call ends with a fixed code and never throws", async () => {
      const { adapter, setBackend } = makeHarness();
      setBackend("down");
      expect(await adapter.state.publishGroups([])).toBe("unreachable");
      expect(await adapter.state.heartbeat("connected")).toBe("unreachable");
      expect(await adapter.ingest.ingest(REQUEST)).toBe("unreachable");
      expect(await adapter.sendQueue.readHold("test-group")).toBe("unreachable");
      expect(await adapter.upload.upload(new Uint8Array([1]), "image/png")).toBe("failed");
      expect(await adapter.linkQueue.linkAccepted()).toBe("unreachable");
    });

    test("credential refused: results are fixed codes, never text", async () => {
      const { adapter, setBackend } = makeHarness();
      setBackend("refusing");
      expect(STATE_RESULTS).toContain(await adapter.state.publishGroups([]));
      expect(STATE_RESULTS).toContain(await adapter.state.heartbeat("connected"));
      expect(await adapter.state.heartbeat("connected")).not.toBe("ok");
      expect(INGEST_RESULTS).toContain(await adapter.ingest.ingest(REQUEST));
      expect(await adapter.ingest.ingest(REQUEST)).not.toBe("ok");
      expect(["held", "clear", "unreachable"]).toContain(await adapter.sendQueue.readHold("test-group"));
      expect(await adapter.upload.upload(new Uint8Array([1]), "image/png")).toBe("failed");
    });

    // The 1.0.0 ingest contract: a conversation is `{ kind, ref }`, a sender can carry an ACI ref beside the
    // unchanged `senderRef`, a message from the account's own phone is `fromOwnAccount`, and a stored file is a `fileRef`.
    test("backend up: upload gives a `fileRef`, and each 1.0.0 group ingest form answers `ok`", async () => {
      const { adapter, setBackend } = makeHarness();
      setBackend("up");
      await adapter.state.publishGroups([{ groupAlias: "test-group", name: "Test" }]);
      const uploaded = await adapter.upload.upload(new Uint8Array([1]), "image/png");
      if (uploaded === "failed") throw new Error("upload failed with the backend up");
      expect(Object.keys(uploaded)).toEqual(["fileRef"]);
      expect(typeof uploaded.fileRef).toBe("string");
      for (const request of contractForms(uploaded.fileRef).filter(
        (r) => directMessages || r.conversation.kind === "group",
      )) {
        expect(await adapter.ingest.ingest(request)).toBe("ok");
      }
    });

    for (const mode of ["up", "down", "refusing"] as const) {
      // A direct conversation is in the contract for every app. An app that keeps one-to-one chats off may refuse it, but only
      // with a fixed code.
      test(`${mode}: every 1.0.0 ingest form, a direct conversation too, answers a fixed code and never throws`, async () => {
        const { adapter, setBackend } = makeHarness();
        setBackend(mode);
        for (const request of contractForms("contract-file-ref")) {
          const result = await adapter.ingest.ingest(request);
          expect(INGEST_RESULTS).toContain(result);
          if (mode !== "up") expect(result).not.toBe("ok");
        }
      });
    }

    if (directMessages) {
      // An app that runs one-to-one chats takes the direct form with the peer's ACI ref, and reads a hold per thread.
      test("directMessages on, backend up: a direct conversation answers `ok`, and the direct hold read answers a hold state", async () => {
        const { adapter, setBackend } = makeHarness();
        setBackend("up");
        const request = contractForms("contract-file-ref").find((r) => r.conversation.kind === "direct");
        if (!request) throw new Error("no direct contract form");
        expect(await adapter.ingest.ingest(request)).toBe("ok");
        const conversation = { kind: "direct" as const, ref: "contract-peer-ref" };
        expect(["held", "clear"]).toContain(await adapter.sendQueue.readHold(conversation.ref, conversation));
      });
    }

    // Each heartbeat of a linked account carries the ACI ref of that account.
    for (const mode of ["up", "down", "refusing"] as const) {
      test(`${mode}: a heartbeat with the own-account ACI ref answers a fixed code, \`ok\` only with the backend up`, async () => {
        const { adapter, setBackend } = makeHarness();
        setBackend(mode);
        const result = await adapter.state.heartbeat("connected", undefined, true, false, {
          accountAciRef: "contract-account-aci-ref",
        });
        expect(STATE_RESULTS).toContain(result);
        if (mode === "up") expect(result).toBe("ok");
        else expect(result).not.toBe("ok");
      });
    }

    for (const mode of ["up", "down", "refusing"] as const) {
      test(`${mode}: send-queue and link-queue calls answer from the fixed code lists and never throw`, async () => {
        const { adapter, setBackend } = makeHarness();
        setBackend(mode);
        const move = await adapter.sendQueue.moveSendState({
          actionId: "a1",
          from: "queued",
          to: "sending",
        });
        expect(MOVE_RESULTS).toContain(move);
        expect(RECOVERY_STATES).toContain((await adapter.sendQueue.recoverOnStart()).state);
        expect(FILE_STATES).toContain((await adapter.sendQueue.fetchSendFile("a1")).state);
        expect(LATE_RESULTS).toContain(await adapter.sendQueue.recordLateResult("a1", "sent"));
        expect(LINK_RESULTS).toContain(await adapter.linkQueue.writeUri("r1", "synthetic-uri"));
        expect(LINK_RESULTS).toContain(await adapter.linkQueue.completeLink("r1"));
        expect(LINK_RESULTS).toContain(await adapter.linkQueue.completeUnlink("r1"));
        expect(LINK_RESULTS).toContain(await adapter.linkQueue.fail("r1", "start-failed"));
        // Not in `down`: this call retries with a back-off by design, so it would outlast a test.
        if (mode !== "down") await adapter.linkQueue.recordAccountRemoved("foreign");
        if (mode !== "up") {
          expect(move).not.toBe("ok");
          expect(await adapter.linkQueue.completeLink("r1")).not.toBe("ok");
        }
      });
    }

    // `accountRef` and `flushAudit` are optional.
    // Absent `accountRef`: the core reads no pin ref and treats the account as not pinned (`accountRef?.()` is `undefined`).
    // Absent `flushAudit`: the core has no unsent audit events and goes on (`flushAudit?.()` is `undefined`).
    // Present: `accountRef` answers a string or `undefined`, and `flushAudit` resolves and never throws, even when the backend is down.
    test("optional link calls: absent means no pin ref and nothing to flush; present never throws", async () => {
      const { adapter, setBackend } = makeHarness();
      const { accountRef, flushAudit } = adapter.linkQueue;
      for (const mode of ["up", "down", "refusing"] as const) {
        setBackend(mode);
        if (accountRef) {
          const ref = adapter.linkQueue.accountRef?.();
          expect(ref === undefined || typeof ref === "string").toBe(true);
        } else {
          expect(adapter.linkQueue.accountRef?.()).toBeUndefined();
        }
        if (flushAudit) await expect(adapter.linkQueue.flushAudit?.()).resolves.toBeUndefined();
        else expect(adapter.linkQueue.flushAudit?.()).toBeUndefined();
      }
    });

    // No log line holds a group name or message text.
    test("no call writes a group name or message text to console, whatever the backend does", async () => {
      const { adapter, setBackend } = makeHarness();
      const seen: string[] = [];
      const methods = ["log", "info", "warn", "error", "debug"] as const;
      const originals = methods.map((m) => console[m]);
      for (const m of methods) console[m] = (...args: unknown[]) => void seen.push(args.map(String).join(" "));
      try {
        for (const mode of ["up", "down", "refusing"] as const) {
          setBackend(mode);
          await adapter.state.publishGroups([{ groupAlias: CANARY_GROUP, name: CANARY_GROUP }]);
          await adapter.ingest.ingest({
            ...REQUEST,
            conversation: { kind: "group", ref: CANARY_GROUP },
            text: CANARY_TEXT,
          });
          await adapter.sendQueue.readHold(CANARY_GROUP);
          await adapter.upload.upload(new TextEncoder().encode(CANARY_TEXT), "text/plain");
        }
      } finally {
        methods.forEach((m, i) => {
          console[m] = originals[i] as never;
        });
      }
      expect(seen.join("\n")).not.toContain("canary-");
    });

    // The three watches are the only inbound path of the gateway (no inbound route). A watch that returns a stop function but
    // never delivers, or keeps delivering after stop, breaks sends, link work or the group refresh without any other test failing.
    test("the watches deliver what the backend pushes, and deliver nothing after stop", () => {
      const { adapter, emit } = makeHarness();
      const send: QueuedSend = {
        actionId: "a1",
        groupAlias: "test-group",
        acceptedAt: "2026-01-01T00:00:00.000Z",
        text: "synthetic",
      };
      const work: LinkWork = {
        requestId: "r1",
        kind: "link",
        expiresAt: "2026-01-01T00:05:00.000Z",
      };

      const refreshes: number[] = [];
      const stopRefresh = adapter.watchRefresh(() => void refreshes.push(1));
      emit.refresh();
      expect(refreshes.length).toBe(1);
      stopRefresh();
      emit.refresh();
      expect(refreshes.length).toBe(1);

      const queued: QueuedSend[][] = [];
      const stopQueued = adapter.sendQueue.watchQueued((sends) => void queued.push(sends));
      // A direct send names the peer ref, and a reply carries its quote. The watch passes both through as they are.
      const direct: QueuedSend = {
        actionId: "a3",
        peerRef: "contract-peer-ref",
        acceptedAt: "2026-01-01T00:00:00.000Z",
        text: "synthetic",
        quote: { signalTimestamp: 1000, authorAciRef: "contract-peer-ref" },
      };
      emit.queued(directMessages ? [send, direct] : [send]);
      expect(queued.length).toBe(1);
      expect(queued[0]?.[0]?.actionId).toBe("a1");
      if (directMessages) expect(queued[0]?.[1]).toEqual(direct);
      stopQueued();
      emit.queued([send]);
      expect(queued.length).toBe(1);

      const works: (LinkWork | null)[] = [];
      const stopWork = adapter.linkQueue.watchWork((w) => void works.push(w));
      emit.work(work);
      expect(works.length).toBe(1);
      expect(works[0]?.requestId).toBe("r1");
      stopWork();
      emit.work(work);
      expect(works.length).toBe(1);
    });

    // A refused watch result is not a value. It must reach no handler, and a later good push must still arrive.
    test("a refusal pushed to the watches reaches no handler, and the next good push still arrives", () => {
      const { adapter, emit } = makeHarness();
      const send: QueuedSend = {
        actionId: "a2",
        groupAlias: "test-group",
        acceptedAt: "2026-01-01T00:00:00.000Z",
        text: "synthetic",
      };
      const work: LinkWork = { requestId: "r2", kind: "link", expiresAt: "2026-01-01T00:05:00.000Z" };
      // One watch at a time: the backend harness shares one stub between the three kinds.
      const refreshes: number[] = [];
      const stopRefresh = adapter.watchRefresh(() => void refreshes.push(1));
      emit.refuse();
      expect(refreshes.length).toBe(0);
      emit.refresh();
      expect(refreshes.length).toBe(1);
      stopRefresh();

      const queued: QueuedSend[][] = [];
      const stopQueued = adapter.sendQueue.watchQueued((sends) => void queued.push(sends));
      emit.refuse();
      expect(queued.length).toBe(0);
      emit.queued([send]);
      expect(queued.length).toBe(1);
      stopQueued();

      const works: (LinkWork | null)[] = [];
      const stopWork = adapter.linkQueue.watchWork((w) => void works.push(w));
      emit.refuse();
      expect(works.length).toBe(0);
      emit.work(work);
      expect(works.length).toBe(1);
      stopWork();
    });
  });
}

/** One request of each 1.0.0 ingest form. Each has its own event key, so none is a `duplicate` of another. */
function contractForms(fileRef: string): IngestRequest[] {
  return [
    { ...REQUEST, eventKey: "contract-aci", senderRef: "contract-sender", senderAciRef: "contract-aci-ref" },
    { ...REQUEST, eventKey: "contract-own", fromOwnAccount: true },
    {
      ...REQUEST,
      eventKey: "contract-file",
      text: "",
      attachments: [
        { kind: "stored", fileRef, media: "image", contentType: "image/png", size: 1, voiceNote: false },
        { kind: "file-not-shown", reason: "size" },
      ],
    },
    {
      ...REQUEST,
      conversation: { kind: "direct", ref: "contract-peer-ref" },
      eventKey: "contract-direct",
      senderRef: "contract-sender",
      senderAciRef: "contract-peer-ref",
      quote: { signalTimestamp: 1000, authorAciRef: "contract-account-aci-ref" },
    },
    { ...REQUEST, eventKey: "contract-quote", senderRef: "contract-sender", quote: { signalTimestamp: 1000 } },
  ];
}

/**
 * An in-memory adapter for the core tests and for a second project to start from. With `directMessages` off it refuses a direct
 * conversation with `invalid`, as an app that keeps one-to-one chats off may.
 */
export function createFakeAdapter(options: ContractOptions = {}): ContractHarness {
  const directMessages = options.directMessages === true;
  let mode: BackendMode = "up";
  const seen = new Set<string>();
  const result = <T>(ok: T, refused: T, down: T): T => (mode === "up" ? ok : mode === "refusing" ? refused : down);
  const watchers = {
    refresh: new Set<() => void>(),
    queued: new Set<(sends: QueuedSend[]) => void>(),
    work: new Set<(work: LinkWork | null) => void>(),
  };
  const watch = <T>(set: Set<T>, handler: T) => {
    set.add(handler);
    return () => void set.delete(handler);
  };
  const adapter: ConnectorAdapter = {
    state: {
      publishGroups: async () => result("ok", "refused", "unreachable"),
      heartbeat: async () => result("ok", "refused", "unreachable"),
    },
    ingest: {
      ingest: async (request) => {
        if (mode !== "up") return result("ok", "refused", "unreachable");
        if (request.conversation.kind === "direct" && !directMessages) return "invalid";
        if (seen.has(request.eventKey)) return "duplicate";
        seen.add(request.eventKey);
        return "ok";
      },
    },
    sendQueue: {
      watchQueued: (onSends) => watch(watchers.queued, onSends),
      moveSendState: async () => result("ok" as const, "refused", "unreachable"),
      recoverOnStart: async () =>
        result({ state: "ok", moved: 0, more: false, held: [] }, { state: "refused" }, { state: "unreachable" }),
      readHold: async () => result("clear", "unreachable", "unreachable"),
      fetchSendFile: async () => ({
        state: result("unreachable", "refused", "unreachable"),
      }),
      recordLateResult: async () => result("recorded", "refused", "unreachable"),
    },
    upload: {
      upload: async () => (mode === "up" ? { fileRef: "fake" } : "failed"),
    },
    linkQueue: {
      watchWork: (onWork) => watch(watchers.work, onWork),
      writeUri: async () => result("ok", "refused", "unreachable"),
      completeLink: async () => result("ok", "refused", "unreachable"),
      completeUnlink: async () => result("ok", "refused", "unreachable"),
      linkAccepted: async () => result("accepted", "unreachable", "unreachable"),
      recordAccountRemoved: async () => undefined,
      fail: async () => result("ok", "refused", "unreachable"),
    },
    watchRefresh: (onRequest) => watch(watchers.refresh, onRequest),
  };
  return {
    adapter,
    setBackend: (m) => {
      mode = m;
    },
    emit: {
      refresh: () => {
        for (const f of watchers.refresh) f();
      },
      queued: (sends) => {
        for (const f of watchers.queued) f(sends);
      },
      work: (work) => {
        for (const f of watchers.work) f(work);
      },
      // The fake adapter has no credential: a refusal is a push that delivers nothing.
      refuse: () => undefined,
    },
  };
}
