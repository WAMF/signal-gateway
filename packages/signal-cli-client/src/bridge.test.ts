import { expect, test } from "bun:test";
import { BridgeTransport, FILE_SEND_TIMEOUT_MS } from "./bridge";
import { RefusedError, SendRejectedError, SendUnknownError, UnlinkedError } from "./types";

const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", result }));
const rpcError = (message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -1, message } }));

function transport(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  extra: { healthCheckMs?: number; requestTimeoutMs?: number } = {},
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return {
    calls,
    bridge: new BridgeTransport({
      baseUrl: "https://bridge.test/",
      groupId: "group-1",
      serviceToken: "test-token",
      fetch: fetchFn,
      healthCheckMs: 0,
      ...extra,
    }),
  };
}

const events = { onMessage: () => {}, onDisconnect: () => {}, onUnlinked: () => {} };

test("send returns the Signal timestamp and sends the service credential", async () => {
  const { bridge, calls } = transport(() => rpc({ timestamp: 1234 }));
  expect(await bridge.send("group-1", "synthetic text")).toEqual({ sentAt: 1234 });
  const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
  expect(headers.Authorization).toBe("Bearer test-token");
});

test("an edit send names the edit timestamp, a plain send does not", async () => {
  const bodies: Record<string, unknown>[] = [];
  const { bridge } = transport((_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")).params);
    return rpc({ timestamp: 5 });
  });
  await bridge.send("group-1", "synthetic text", { editTimestamp: 4321 });
  await bridge.send("group-1", "synthetic text");
  expect(bodies[0]).toMatchObject({ groupId: "group-1", editTimestamp: 4321 });
  expect(bodies[1]).not.toHaveProperty("editTimestamp");
});

test("a bridge user error is a rejected send", async () => {
  const { bridge } = transport(() => rpcError("Invalid group")); // code -1
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(SendRejectedError);
});

test("a lost connection during send is an unknown send", async () => {
  const { bridge } = transport(() => {
    throw new TypeError("network");
  });
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(SendUnknownError);
});

test("a malformed send answer is an unknown send", async () => {
  const { bridge } = transport(() => rpc({ nope: true }));
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(SendUnknownError);
});

test("an unlink error is reported as unlinked", async () => {
  const { bridge } = transport(() => rpcError("User is not registered"));
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(UnlinkedError);
});

test("connect with no linked account is unlinked", async () => {
  const { bridge } = transport(() => rpc([]));
  await expect(bridge.connect(events)).rejects.toBeInstanceOf(UnlinkedError);
});

test("connect returns the account and parses group text events", async () => {
  const event = {
    envelope: {
      sourceNumber: "+10000000001",
      timestamp: 99,
      dataMessage: { message: "synthetic", groupInfo: { groupId: "group-1" } },
    },
  };
  const otherGroup = {
    envelope: {
      sourceNumber: "+10000000002",
      timestamp: 98,
      dataMessage: { message: "synthetic other group", groupInfo: { groupId: "group-2" } },
    },
  };
  const direct = { envelope: { sourceNumber: "+1", timestamp: 1, dataMessage: { message: "no group" } } };
  const stream = `data: ${JSON.stringify(event)}\n\ndata: ${JSON.stringify(otherGroup)}\n\ndata: ${JSON.stringify(direct)}\n\ndata: {broken\n\ndata: ${JSON.stringify({ params: event })}\n\n`;
  const { bridge } = transport((url) =>
    url.endsWith("/rpc") ? rpc([{ number: "+10000000000" }]) : new Response(stream),
  );
  const received: unknown[] = [];
  const done = new Promise<void>((resolve) => {
    bridge.connect({ ...events, onMessage: (m) => received.push(m), onDisconnect: resolve }).then((r) => {
      expect(r.account).toBe("+10000000000");
    });
  });
  await done;
  expect(received).toEqual([
    { conversation: { kind: "group", groupId: "group-1" }, sender: "+10000000001", sentAt: 99, text: "synthetic" },
    { conversation: { kind: "group", groupId: "group-1" }, sender: "+10000000001", sentAt: 99, text: "synthetic" },
  ]);
});

test("a send to another group is refused and never reaches the bridge", async () => {
  const { bridge, calls } = transport(() => rpc({ timestamp: 1 }));
  await expect(bridge.send("group-2", "synthetic text")).rejects.toBeInstanceOf(SendRejectedError);
  expect(calls).toHaveLength(0);
});

test("the bridge URL must be https, or http on loopback", () => {
  const make = (baseUrl: string) => new BridgeTransport({ baseUrl, groupId: "group-1", serviceToken: "test-token" });
  expect(() => make("http://bridge.example.com")).toThrow();
  expect(() => make("not a url")).toThrow();
  expect(() => make("https://bridge.example.com")).not.toThrow();
  expect(() => make("http://127.0.0.1:8080")).not.toThrow();
});

test("plain http is allowed only for the one named single-label private host", () => {
  const make = (baseUrl: string, privateHttpHost?: string) =>
    new BridgeTransport({ baseUrl, groupId: "group-1", serviceToken: "test-token", privateHttpHost });
  expect(() => make("http://proxy:8080", "proxy")).not.toThrow();
  expect(() => make("http://proxy:8080")).toThrow();
  expect(() => make("http://other:8080", "proxy")).toThrow();
  expect(() => make("http://bridge.example.com", "bridge.example.com")).toThrow();
  expect(() => make("http://10.0.0.5:8080", "10.0.0.5")).toThrow();
  expect(() => make("http://proxy.evil.test", "proxy")).toThrow();
});

test("rpc calls do not follow redirects", async () => {
  const { bridge, calls } = transport(() => rpc({ timestamp: 1 }));
  await bridge.send("group-1", "synthetic text");
  expect(calls[0]?.init?.redirect).toBe("error");
});

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const rpcCode = (code: number) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message: "synthetic error text" } }));
const openStream = () => new Response(new ReadableStream({ start() {} }));

test("an I/O error during send is unknown, not failed", async () => {
  const { bridge } = transport(() => rpcCode(-3));
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(SendUnknownError);
});

test("a definite refusal before the send is failed", async () => {
  for (const code of [-32700, -32600, -32601, -32602]) {
    const { bridge } = transport(() => rpcCode(code));
    await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(SendRejectedError);
  }
});

test("a refused service credential is a RefusedError on send and on connect", async () => {
  const { bridge } = transport(() => new Response("no", { status: 401 }));
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(RefusedError);
  await expect(bridge.connect(events)).rejects.toBeInstanceOf(RefusedError);
  const { bridge: second } = transport((url) =>
    url.endsWith("/rpc") ? rpc([{ number: "+10000000000" }]) : new Response("no", { status: 403 }),
  );
  await expect(second.connect(events)).rejects.toBeInstanceOf(RefusedError);
});

test("a group send that no recipient received is unknown", async () => {
  const { bridge } = transport(() =>
    rpc({ timestamp: 5, results: [{ type: "NETWORK_FAILURE" }, { type: "UNREGISTERED_FAILURE" }] }),
  );
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(SendUnknownError);
  const { bridge: ok } = transport(() =>
    rpc({ timestamp: 5, results: [{ type: "SUCCESS" }, { type: "NETWORK_FAILURE" }] }),
  );
  expect(await ok.send("group-1", "synthetic text")).toEqual({ sentAt: 5 });
});

test("the health check reports an unlink while the stream is open", async () => {
  let accounts: unknown[] = [{ number: "+10000000000" }];
  const { bridge, calls } = transport((url) => (url.endsWith("/rpc") ? rpc(accounts) : openStream()), {
    healthCheckMs: 10,
  });
  let unlinked = 0;
  let disconnected = 0;
  await bridge.connect({ ...events, onUnlinked: () => unlinked++, onDisconnect: () => disconnected++ });
  await wait(40);
  expect(unlinked).toBe(0);
  expect(calls.filter((c) => c.url.endsWith("/rpc")).length).toBeGreaterThan(1);
  accounts = [];
  await wait(40);
  expect(unlinked).toBe(1);
  expect(disconnected).toBe(0);
  const rpcCalls = calls.length;
  await wait(40);
  expect(calls.length).toBe(rpcCalls); // The check stops after the unlink.
});

test("the health check reports an unlink error answer, and ignores an unreachable bridge", async () => {
  let mode: "up" | "down" | "unregistered" = "up";
  const { bridge } = transport(
    (url) => {
      if (!url.endsWith("/rpc")) return openStream();
      if (mode === "down") throw new TypeError("network");
      if (mode === "unregistered") return rpcError("User is not registered");
      return rpc([{ number: "+10000000000" }]);
    },
    { healthCheckMs: 10 },
  );
  let unlinked = 0;
  await bridge.connect({ ...events, onUnlinked: () => unlinked++ });
  mode = "down";
  await wait(40);
  expect(unlinked).toBe(0);
  mode = "unregistered";
  await wait(40);
  expect(unlinked).toBe(1);
  await bridge.close();
});

test("close stops the health check", async () => {
  const { bridge, calls } = transport(
    (url) => (url.endsWith("/rpc") ? rpc([{ number: "+10000000000" }]) : openStream()),
    { healthCheckMs: 10 },
  );
  await bridge.connect(events);
  await bridge.close();
  const count = calls.length;
  await wait(40);
  expect(calls.length).toBe(count);
});

test("close during connect does not open the event stream", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { bridge, calls } = transport(async (url) => {
    if (url.endsWith("/rpc")) {
      await gate;
      return rpc([{ number: "+10000000000" }]);
    }
    return openStream();
  });
  const connecting = bridge.connect(events);
  const outcome = connecting.then(
    () => "connected",
    () => "closed",
  );
  await wait(5);
  await bridge.close();
  release();
  expect(await outcome).toBe("closed");
  expect(calls.some((c) => c.url.endsWith("/events"))).toBe(false);
});

test("the event stream handshake has a time limit", async () => {
  const { bridge } = transport(
    (url, init) =>
      url.endsWith("/rpc")
        ? rpc([{ number: "+10000000000" }])
        : new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
    { requestTimeoutMs: 20 },
  );
  await expect(bridge.connect(events)).rejects.toBeInstanceOf(Error);
});

test("events with CRLF line ends are dispatched, also when a chunk splits the line end", async () => {
  const event = JSON.stringify({
    envelope: {
      sourceNumber: "+10000000001",
      timestamp: 1,
      dataMessage: { message: "synthetic", groupInfo: { groupId: "group-1" } },
    },
  });
  const bytes = new TextEncoder().encode(`data: ${event}\r\n\r\ndata: ${event}\r\n\r\n`);
  const cut = bytes.length - 2; // Splits the final CRLF CRLF.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut));
      controller.close();
    },
  });
  const { bridge } = transport((url) =>
    url.endsWith("/rpc") ? rpc([{ number: "+10000000000" }]) : new Response(stream),
  );
  let count = 0;
  const done = new Promise<void>((resolve) => {
    void bridge.connect({ ...events, onMessage: () => count++, onDisconnect: resolve });
  });
  await done;
  expect(count).toBe(2);
});

test("a frame with no end that grows too large drops the stream", async () => {
  const chunk = new TextEncoder().encode(`data: ${"x".repeat(64 * 1024)}`);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < 6; i++) controller.enqueue(chunk);
    },
  });
  const { bridge } = transport((url) =>
    url.endsWith("/rpc") ? rpc([{ number: "+10000000000" }]) : new Response(stream),
  );
  const done = new Promise<void>((resolve) => {
    void bridge.connect({ ...events, onDisconnect: resolve });
  });
  await done;
});

// Attachments. The field names are signal-cli 0.14.8, read in signalCliAdapter.ts only.
async function receiveAll(dataMessages: unknown[]): Promise<unknown[]> {
  const stream = dataMessages
    .map(
      (dataMessage, i) =>
        `data: ${JSON.stringify({ envelope: { sourceNumber: "+10000000001", timestamp: 100 + i, dataMessage: { groupInfo: { groupId: "group-1" }, ...(dataMessage as object) } } })}\n\n`,
    )
    .join("");
  const { bridge } = transport((url) =>
    url.endsWith("/rpc") ? rpc([{ number: "+10000000000" }]) : new Response(stream),
  );
  const received: unknown[] = [];
  await new Promise<void>((resolve) => {
    void bridge.connect({ ...events, onMessage: (m) => received.push(m), onDisconnect: resolve });
  });
  return received;
}

test("a group message with files only is delivered with its attachment entries and an empty text", async () => {
  const received = await receiveAll([
    {
      attachments: [
        {
          id: "AbC123",
          contentType: "image/png",
          size: 1234,
          filename: "synthetic.png",
          isVoiceNote: false,
          width: 4,
          height: 3,
        },
        { id: "XyZ789", contentType: "audio/aac", size: 99, isVoiceNote: true, caption: "dropped", uploadTimestamp: 5 },
      ],
    },
  ]);
  expect(received).toEqual([
    {
      conversation: { kind: "group", groupId: "group-1" },
      sender: "+10000000001",
      sentAt: 100,
      text: "",
      viewOnce: false,
      attachments: [
        {
          id: "AbC123",
          contentType: "image/png",
          size: 1234,
          fileName: "synthetic.png",
          voiceNote: false,
          width: 4,
          height: 3,
        },
        { id: "XyZ789", contentType: "audio/aac", size: 99, voiceNote: true },
      ],
    },
  ]);
});

test("a message with text and a file keeps both", async () => {
  const received = (await receiveAll([
    {
      message: "synthetic caption",
      attachments: [{ id: "A1", contentType: "image/jpeg", size: 5, isVoiceNote: false }],
    },
  ])) as { text: string; viewOnce: boolean; attachments: unknown[] }[];
  expect(received[0]?.text).toBe("synthetic caption");
  expect(received[0]?.viewOnce).toBe(false);
  expect(received[0]?.attachments).toHaveLength(1);
});

test("a view-once message is a placeholder with no text and no file entry", async () => {
  const received = (await receiveAll([
    {
      message: "synthetic caption",
      viewOnce: true,
      attachments: [{ id: "A1", contentType: "image/jpeg", size: 5, isVoiceNote: false }],
    },
  ])) as { text: string; placeholder?: string; attachments?: unknown[] }[];
  expect(received[0]?.text).toBe("");
  expect(received[0]?.placeholder).toBe("view-once");
  expect(received[0]?.attachments).toBeUndefined();
});

test("an entry with no ID is kept without an ID, and an empty attachment list is a text message", async () => {
  const received = (await receiveAll([
    { attachments: [{ contentType: "image/png", size: 5 }] },
    { message: "only text", attachments: [] },
    { attachments: [] },
  ])) as { text: string; attachments?: { id?: string }[] }[];
  expect(received).toHaveLength(2);
  expect(received[0]?.attachments?.[0]?.id).toBeUndefined();
  expect(received[1]).toMatchObject({ sentAt: 101, text: "only text" });
  expect(received[1]?.attachments).toBeUndefined();
});

test("a send with a file gives the bridge data URIs in `attachments`, and no path", async () => {
  const { bridge, calls } = transport(() => rpc({ timestamp: 77 }));
  const uri = "data:application/pdf;filename=plan.pdf;base64,JVBERi0=";
  expect(await bridge.send("group-1", "synthetic caption", { attachments: [uri] })).toEqual({ sentAt: 77 });
  const body = JSON.parse(String(calls[0]?.init?.body));
  expect(body.params.attachments).toEqual([uri]);
  expect(body.params.message).toBe("synthetic caption");
});

test("a send without a file has no `attachments` key", async () => {
  const { bridge, calls } = transport(() => rpc({ timestamp: 78 }));
  await bridge.send("group-1", "synthetic text");
  expect("attachments" in JSON.parse(String(calls[0]?.init?.body)).params).toBe(false);
});

test("the bridge client refuses an attachment that is a path, before any call", async () => {
  const { bridge, calls } = transport(() => rpc({ timestamp: 79 }));
  await expect(bridge.send("group-1", "synthetic text", { attachments: ["/data/account.db"] })).rejects.toBeInstanceOf(
    SendRejectedError,
  );
  expect(calls).toHaveLength(0);
});

test("a send with a file waits longer than a text send before the outcome is unknown", async () => {
  // The bridge answers after 100 ms. The text limit here is 50 ms. The file limit is at least FILE_SEND_TIMEOUT_MS.
  const slow = (_url: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(rpc({ timestamp: 80 })), 100);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    });
  const { bridge } = transport(slow, { requestTimeoutMs: 50 });
  await expect(bridge.send("group-1", "synthetic text")).rejects.toBeInstanceOf(SendUnknownError);
  expect(await bridge.send("group-1", "synthetic text", { attachments: ["data:image/png;base64,AAAA"] })).toEqual({
    sentAt: 80,
  });
  expect(FILE_SEND_TIMEOUT_MS).toBeGreaterThan(50);
});
