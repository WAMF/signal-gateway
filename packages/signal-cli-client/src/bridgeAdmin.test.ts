import { expect, test } from "bun:test";
import { BridgeAdmin, BridgeAdminError, type BridgeAdminErrorCode, LINK_DEVICE_NAME } from "./bridgeAdmin";

const TOKEN = "synthetic-token-0001";
const URI = "sgnl://linkdevice?uuid=Zyxel-Marker-URI&pub_key=BQabc";

type Call = { method: string; params: Record<string, unknown>; auth: string | null };
function admin(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const call = {
      method: body.method,
      params: body.params,
      auth: new Headers(init.headers).get("Authorization"),
    };
    calls.push(call);
    return await answer(call);
  }) as unknown as typeof fetch;
  return { calls, bridge: new BridgeAdmin({ baseUrl: "http://127.0.0.1:8080", serviceToken: TOKEN, fetch: fetchFn }) };
}
const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result }));
const failure = async (promise: Promise<unknown>) => (await promise.catch((e: unknown) => e)) as BridgeAdminError;

test("listAccounts returns the numbers and sends the bearer token", async () => {
  const { bridge, calls } = admin(() => ok([{ number: "+10000000001" }]));
  expect(await bridge.listAccounts()).toEqual(["+10000000001"]);
  expect(calls[0]).toEqual({ method: "listAccounts", params: {}, auth: `Bearer ${TOKEN}` });
});

test("listGroups returns ID, name and the admin IDs, and drops every other member field", async () => {
  const { bridge, calls } = admin(() =>
    ok([
      {
        id: "g1",
        name: "Alpha",
        members: [{ number: "+10000000001", uuid: "member-uuid" }],
        pendingMembers: [{ number: "+10000000002" }],
        admins: [
          { number: "+10000000003", uuid: "admin-uuid" },
          { uuid: "admin-uuid-2" },
          { number: null, uuid: null },
        ],
      },
      { id: "g2", name: "Bravo", members: [{ number: "+10000000001" }] },
      { id: "g3", name: "Charlie", admins: [] },
    ]),
  );
  const groups = await bridge.listGroups("+10000000001");
  expect(calls[0]).toMatchObject({ method: "listGroups", params: { account: "+10000000001" } });
  expect(groups).toEqual([
    { id: "g1", name: "Alpha", admins: ["+10000000003", "admin-uuid", "admin-uuid-2"] },
    { id: "g2", name: "Bravo" },
    { id: "g3", name: "Charlie" },
  ]);
  expect(JSON.stringify(groups)).not.toContain("member-uuid");
  expect(JSON.stringify(groups)).not.toContain("+10000000002");
});

test("a bad admin list gives no list and does not fail the answer", async () => {
  const { bridge } = admin(() => ok([{ id: "g1", name: "Alpha", admins: "nope" }]));
  expect(await bridge.listGroups("+10000000001")).toEqual([{ id: "g1", name: "Alpha" }]);
});

test("startLink returns the URI and finishLink sends it back with the device name", async () => {
  const { bridge, calls } = admin((call) => (call.method === "startLink" ? ok({ deviceLinkUri: URI }) : ok({})));
  const uri = await bridge.startLink();
  expect(uri).toBe(URI);
  await bridge.finishLink(uri, 5_000);
  expect(calls[1]).toMatchObject({
    method: "finishLink",
    params: { deviceLinkUri: URI, deviceName: LINK_DEVICE_NAME },
  });
});

test("unlink removes the device and then the local data, and never deletes the account", async () => {
  const { bridge, calls } = admin(() => ok({}));
  await bridge.unlink("+10000000001");
  expect(calls.map((c) => c.method)).toEqual(["unregister", "deleteLocalAccountData"]);
  expect(calls.every((c) => c.params.account === "+10000000001" && !("deleteAccount" in c.params))).toBe(true);
});

test("unlink stops after a failed unregister", async () => {
  const { bridge, calls } = admin(() => new Response(JSON.stringify({ error: { code: -1, message: "x" } })));
  expect((await failure(bridge.unlink("+10000000001"))).code).toBe("rejected");
  expect(calls).toHaveLength(1);
});

test("errors carry one fixed code and never the URI, the token or the bridge text", async () => {
  const cases: [Response, BridgeAdminErrorCode][] = [
    [new Response("{}", { status: 401 }), "refused"],
    [new Response("{}", { status: 403 }), "refused"],
    [new Response("{}", { status: 500 }), "unreachable"],
    [new Response("not json"), "bad-answer"],
    [new Response(JSON.stringify({ error: { code: -1, message: `leak ${URI} ${TOKEN}` } })), "rejected"],
  ];
  for (const [answer, code] of cases) {
    const { bridge } = admin(() => answer);
    const error = await failure(bridge.finishLink(URI, 1_000));
    expect(error).toBeInstanceOf(BridgeAdminError);
    expect(error.code).toBe(code);
    expect(`${error.message} ${JSON.stringify(error)} ${error.stack}`).not.toContain("Zyxel-Marker-URI");
    expect(error.message).not.toContain(TOKEN);
  }
});

test("a network failure is `unreachable` and a timeout is `timeout`", async () => {
  const net = new BridgeAdmin({
    baseUrl: "http://127.0.0.1:8080",
    serviceToken: TOKEN,
    fetch: (async () => {
      throw new TypeError(`connect failed ${URI}`);
    }) as unknown as typeof fetch,
  });
  expect((await failure(net.startLink())).code).toBe("unreachable");
  const slow = new BridgeAdmin({
    baseUrl: "http://127.0.0.1:8080",
    serviceToken: TOKEN,
    fetch: (async () => {
      const e = new Error("t");
      e.name = "TimeoutError";
      throw e;
    }) as unknown as typeof fetch,
  });
  expect((await failure(slow.finishLink(URI, 1))).code).toBe("timeout");
});

test("a bad answer shape is `bad-answer`", async () => {
  const { bridge } = admin(() => ok({ nothing: true }));
  expect((await failure(bridge.startLink())).code).toBe("bad-answer");
  expect((await failure(bridge.listAccounts())).code).toBe("bad-answer");
});

test("a plain http URL on a public host is refused", () => {
  expect(() => new BridgeAdmin({ baseUrl: "http://bridge.example.com", serviceToken: TOKEN })).toThrow();
});

// getAttachment
const b64 = (text: string) => Buffer.from(text).toString("base64");

test("getAttachment sends the id and the group only, and returns the decoded bytes", async () => {
  const { bridge, calls } = admin(() => ok({ data: b64("synthetic bytes") }));
  const bytes = await bridge.getAttachment("c2FtcGxl", "AbC123.png");
  expect(new TextDecoder().decode(bytes)).toBe("synthetic bytes");
  expect(calls[0]).toEqual({
    method: "getAttachment",
    params: { id: "AbC123.png", groupId: "c2FtcGxl" },
    auth: `Bearer ${TOKEN}`,
  });
});

test.each(["../account.db", "a/../b", "..", ".", "/data/account.db", "a\\b", "a..b", "", "a b", "x".repeat(129)])(
  "getAttachment refuses the id %j before any call",
  async (id) => {
    const { bridge, calls } = admin(() => ok({ data: b64("x") }));
    expect((await failure(bridge.getAttachment("c2FtcGxl", id))).code).toBe("rejected");
    expect(calls).toHaveLength(0);
  },
);

test("getAttachment refuses an empty group, a bad answer and a bridge error with fixed codes only", async () => {
  expect((await failure(admin(() => ok({})).bridge.getAttachment("", "A1"))).code).toBe("rejected");
  expect((await failure(admin(() => ok({})).bridge.getAttachment("g", "A1"))).code).toBe("bad-answer");
  expect((await failure(admin(() => ok({ data: "not base64!!" })).bridge.getAttachment("g", "A1"))).code).toBe(
    "bad-answer",
  );
  expect((await failure(admin(() => ok({ data: "abc" })).bridge.getAttachment("g", "A1"))).code).toBe("bad-answer");
  const rejected = admin(
    () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: "1", error: { code: -1, message: "SECRET-ID-TEXT not found" } }),
      ),
  );
  const error = await failure(rejected.bridge.getAttachment("g", "A1"));
  expect(error.code).toBe("rejected");
  expect(error.message).not.toContain("SECRET");
  expect((await failure(admin(() => new Response("no", { status: 401 })).bridge.getAttachment("g", "A1"))).code).toBe(
    "refused",
  );
});

test("getAttachment cuts off an answer that is larger than a 20 MB file allows", async () => {
  const huge = JSON.stringify({ jsonrpc: "2.0", id: "1", result: { data: "A".repeat(34 * 1024 * 1024 + 8192) } });
  const { bridge } = admin(() => new Response(huge));
  expect((await failure(bridge.getAttachment("g", "A1"))).code).toBe("too-large");
  const declared = admin(() => new Response("{}", { headers: { "content-length": String(40 * 1024 * 1024) } }));
  expect((await failure(declared.bridge.getAttachment("g", "A1"))).code).toBe("too-large");
});

test("getAttachment passes an answer for a file at the 20 MB limit", async () => {
  const bytes = new Uint8Array(20 * 1024 * 1024).fill(7);
  const { bridge } = admin(() => ok({ data: Buffer.from(bytes).toString("base64") }));
  expect((await bridge.getAttachment("g", "A1")).length).toBe(bytes.length);
});
