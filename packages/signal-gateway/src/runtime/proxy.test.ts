import { describe, expect, test } from "bun:test";
import { BridgeAdmin, LINK_DEVICE_NAME } from "@wamf/signal-cli-client";
import { createProxyHandler } from "./proxy";

const TOKEN = "synthetic-bridge-token";
const ACI = "00000000-0000-4000-8000-000000000001";

function setup(directMessages = false) {
  const forwarded: { path: string; body: string }[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    forwarded.push({ path, body: typeof init?.body === "string" ? init.body : "" });
    if (path === "/api/v1/events") return new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream", "x-secret": "no" } });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result: [] }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const handle = createProxyHandler({ upstream: "http://127.0.0.1:1", token: TOKEN, directMessages, fetch: fakeFetch, maxBodyBytes: 1024 });
  const rpc = (body: unknown, token = TOKEN) =>
    handle(
      new Request("http://127.0.0.1/api/v1/rpc", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  return { handle, rpc, forwarded };
}

const call = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: "1", method, params });
const ACCOUNT = "+10000000000";
const LINK_URI = `sgnl://linkdevice?uuid=AAAAAAAAAAAAAAAAAAAAAA&pub_key=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
const refusedCode = async (answer: Response) => ((await answer.json()) as { error?: { code: number } }).error?.code;

describe("bridge proxy", () => {
  test("a call without the token, or with another token, is 401 and is not forwarded", async () => {
    const { handle, rpc, forwarded } = setup();
    expect((await rpc(call("listAccounts"), "wrong")).status).toBe(401);
    expect((await handle(new Request("http://127.0.0.1/api/v1/rpc", { method: "POST", body: "{}" }))).status).toBe(401);
    expect(forwarded).toEqual([]);
  });

  test("an allowed method is forwarded unchanged, and only the content type comes back", async () => {
    const { rpc, forwarded } = setup();
    const answer = await rpc(call("listAccounts"));
    expect(answer.status).toBe(200);
    expect(forwarded).toEqual([{ path: "/api/v1/rpc", body: JSON.stringify(call("listAccounts")) }]);
  });

  test("a method the gateway does not use is refused as a JSON-RPC error and never forwarded", async () => {
    const { rpc, forwarded } = setup();
    for (const method of ["updateGroup", "register", "addDevice", "sendReaction", "version"]) {
      const answer = await rpc(call(method));
      expect(((await answer.json()) as { error: { code: number } }).error.code).toBe(-32602);
    }
    expect(forwarded).toEqual([]);
  });

  test("the send rule: groups pass; a direct send passes only with directMessages on and one ACI", async () => {
    const off = setup(false);
    await off.rpc(call("send", { groupId: "g", message: "x" }));
    await off.rpc(call("send", { recipient: [ACI], message: "x" }));
    expect(off.forwarded.length).toBe(1);

    const on = setup(true);
    await on.rpc(call("send", { recipient: [ACI], message: "x" }));
    await on.rpc(call("send", { recipient: ["+10000000000"], message: "x" }));
    await on.rpc(call("send", { recipient: [ACI], groupId: "g", message: "x" }));
    expect(on.forwarded.length).toBe(1);
  });

  test("a send that attaches a file path, a URI or two files, or has a bad editTimestamp, never reaches the upstream", async () => {
    const dataUri = "data:text/plain;base64,eA==";
    const refused = [
      { attachments: ["/var/lib/signal-cli/data/accounts.json"] },
      { attachments: ["file:///var/lib/signal-cli/data/accounts.json"] },
      { attachments: ["http://169.254.169.254/latest/meta-data"] },
      { attachments: [dataUri, dataUri] },
      { editTimestamp: "1700000000000" },
    ];
    for (const directMessages of [false, true]) {
      const { rpc, forwarded } = setup(directMessages);
      for (const extra of refused) {
        for (const target of directMessages ? [{ groupId: "g" }, { recipient: [ACI] }] : [{ groupId: "g" }]) {
          const answer = await rpc(call("send", { ...target, message: "x", ...extra }));
          expect(((await answer.json()) as { error: { code: number } }).error.code).toBe(-32602);
        }
      }
      expect(forwarded).toEqual([]);
      await rpc(call("send", { groupId: "g", message: "x", attachments: [dataUri], editTimestamp: 1_700_000_000_000 }));
      expect(forwarded.length).toBe(1);
    }
  });

  test("getAttachment takes a plain file id only", async () => {
    const { rpc, forwarded } = setup();
    await rpc(call("getAttachment", { id: "../../data/accounts.json", groupId: "g" }));
    await rpc(call("getAttachment", { id: "/etc/passwd", groupId: "g" }));
    await rpc(call("getAttachment", { id: "abc.jpg", groupId: "g" }));
    expect(forwarded.length).toBe(1);
  });

  // The parameter rules of the proxy. Each case must be refused, and must
  // never reach signal-cli, with `directMessages` false and true.
  test.each([
    ["unregister with deleteAccount (deletes the whole Signal account)", "unregister", { account: ACCOUNT, deleteAccount: true }],
    ["deleteLocalAccountData with ignoreRegistered", "deleteLocalAccountData", { account: ACCOUNT, ignoreRegistered: true }],
    ["unregister with no account", "unregister", {}],
    ["unregister with an empty account", "unregister", { account: "" }],
    ["unregister with a non-string account", "unregister", { account: 1 }],
    ["deleteLocalAccountData with no account", "deleteLocalAccountData", {}],
    ["startLink with a param", "startLink", { name: "x" }],
    ["listAccounts with a param", "listAccounts", { account: ACCOUNT }],
    ["listGroups with no account", "listGroups", {}],
    ["listGroups with another key", "listGroups", { account: ACCOUNT, detailed: true }],
    ["finishLink with another device name", "finishLink", { deviceLinkUri: LINK_URI, deviceName: "Other" }],
    ["finishLink with no device name", "finishLink", { deviceLinkUri: LINK_URI }],
    ["finishLink with a URI that is not a link URI", "finishLink", { deviceLinkUri: "https://example.com/?uuid=a&pub_key=b", deviceName: LINK_DEVICE_NAME }],
    ["finishLink with a link URI with no pub_key", "finishLink", { deviceLinkUri: "sgnl://linkdevice?uuid=AAAAAAAAAAAAAAAAAAAAAA", deviceName: LINK_DEVICE_NAME }],
    ["finishLink with another key", "finishLink", { deviceLinkUri: LINK_URI, deviceName: LINK_DEVICE_NAME, account: ACCOUNT }],
    ["getAttachment with another key", "getAttachment", { id: "abc.jpg", groupId: "g", account: ACCOUNT }],
    ["getAttachment with no group", "getAttachment", { id: "abc.jpg" }],
  ])("%s is refused and never forwarded, in both directMessages modes", async (_name, method, params) => {
    for (const directMessages of [false, true]) {
      const { rpc, forwarded } = setup(directMessages);
      expect(await refusedCode(await rpc(call(method, params)))).toBe(-32602);
      expect(forwarded).toEqual([]);
    }
  });

  test("params that are not an object are refused for every method", async () => {
    const { rpc, forwarded } = setup();
    for (const method of ["listAccounts", "startLink", "unregister", "send", "getAttachment"]) {
      for (const params of [null, [], "x", 1]) {
        expect(await refusedCode(await rpc({ jsonrpc: "2.0", id: "1", method, params }))).toBe(-32602);
      }
    }
    // A method name from the object prototype has no rule.
    expect(await refusedCode(await rpc(call("toString")))).toBe(-32602);
    expect(await refusedCode(await rpc(call("constructor")))).toBe(-32602);
    expect(forwarded).toEqual([]);
  });

  test("every call that BridgeAdmin makes passes the proxy, in both directMessages modes", async () => {
    for (const directMessages of [false, true]) {
      const { handle, forwarded } = setup(directMessages);
      const methods: string[] = [];
      const viaProxy = (async (url: string | URL | Request, init?: RequestInit) => {
        const answer = await handle(new Request(String(url), init));
        const { method } = JSON.parse(String(init?.body)) as { method: string };
        const body = (await answer.json()) as { error?: unknown };
        if (body.error !== undefined) throw new Error(`${method} was refused by the proxy`);
        methods.push(method);
        const result =
          method === "listAccounts" ? [{ number: ACCOUNT }]
          : method === "startLink" ? { deviceLinkUri: LINK_URI }
          : method === "getAttachment" ? { data: "eA==" }
          : [];
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result }), { headers: { "content-type": "application/json" } });
      }) as typeof fetch;
      const admin = new BridgeAdmin({ baseUrl: "http://127.0.0.1:1", serviceToken: TOKEN, fetch: viaProxy });
      await admin.listAccounts();
      await admin.listGroups(ACCOUNT);
      expect(await admin.startLink()).toBe(LINK_URI);
      await admin.finishLink(LINK_URI, 1000);
      await admin.unlink(ACCOUNT);
      await admin.getAttachment("g", "abc.jpg").catch(() => undefined);
      expect(methods).toEqual(["listAccounts", "listGroups", "startLink", "finishLink", "unregister", "deleteLocalAccountData", "getAttachment"]);
      expect(forwarded.length).toBe(7);
    }
  });

  test("the calls of BridgeTransport pass: listAccounts with no params, and a group send in both modes", async () => {
    for (const directMessages of [false, true]) {
      const { rpc, forwarded } = setup(directMessages);
      await rpc(call("listAccounts", {}));
      await rpc({ jsonrpc: "2.0", id: "1", method: "listAccounts" });
      await rpc(call("send", { groupId: "g", message: "x", account: ACCOUNT }));
      expect(forwarded.length).toBe(3);
    }
  });

  test("a body over the limit is 413; bad JSON is 400; another path is 404", async () => {
    const { handle, rpc, forwarded } = setup();
    expect((await rpc(call("send", { groupId: "g", message: "x".repeat(2048) }))).status).toBe(413);
    expect((await rpc("{not json")).status).toBe(400);
    const other = await handle(new Request("http://127.0.0.1/api/v1/check", { headers: { Authorization: `Bearer ${TOKEN}` } }));
    expect(other.status).toBe(404);
    expect(forwarded).toEqual([]);
  });

  test("the event stream is passed through with its content type only", async () => {
    const { handle } = setup();
    const answer = await handle(new Request("http://127.0.0.1/api/v1/events", { headers: { Authorization: `Bearer ${TOKEN}` } }));
    expect(answer.headers.get("content-type")).toBe("text/event-stream");
    expect(answer.headers.get("x-secret")).toBeNull();
    expect(await answer.text()).toBe("data: {}\n\n");
  });
});
