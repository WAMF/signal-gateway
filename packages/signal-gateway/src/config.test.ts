import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "./config";

const files: Record<string, string> = {
  "/s/cred": "SECRET-CREDENTIAL\n",
  "/s/bridge": "SECRET-BRIDGE\n",
  "/s/key": "SECRET-KEY-SECRET-KEY-SECRET-KEY-SECRET-KEY\n",
  "/s/shortkey": "short\n",
};
const read = (path: string) => {
  const value = files[path];
  if (value === undefined) throw new Error(`ENOENT ${path}`);
  return value;
};
const env = {
  BACKEND_URL: "https://backend.invalid",
  GATEWAY_CREDENTIAL_FILE: "/s/cred",
  BRIDGE_TOKEN_FILE: "/s/bridge",
  SENDER_REF_KEY_FILE: "/s/key",
  BRIDGE_URL: "http://bridge:8080",
  BRIDGE_ACCOUNT: "+10000000000",
};

describe("loadConfig", () => {
  test("reads secrets from files and trims them", () => {
    const config = loadConfig(env, read);
    expect(config.credential).toBe("SECRET-CREDENTIAL");
    expect(config.senderRefKey).toBe("SECRET-KEY-SECRET-KEY-SECRET-KEY-SECRET-KEY");
  });

  test("the private http host is optional and passed through", () => {
    expect(loadConfig(env, read).bridgePrivateHttpHost).toBeUndefined();
    expect(loadConfig({ ...env, BRIDGE_PRIVATE_HTTP_HOST: "proxy" }, read).bridgePrivateHttpHost).toBe("proxy");
  });

  test("a missing or bad input fails with a fixed code that holds no secret", () => {
    const cases: Record<string, string>[] = [
      { ...env, BACKEND_URL: "" },
      { ...env, GATEWAY_CREDENTIAL_FILE: "/s/none" },
      { ...env, SENDER_REF_KEY_FILE: "/s/none" },
      { ...env, SENDER_REF_KEY_FILE: "" },
      { ...env, SENDER_REF_KEY_FILE: "/s/shortkey" },
    ];
    for (const bad of cases) {
      try {
        loadConfig(bad, read);
        throw new Error("should fail");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as Error).message).not.toMatch(/SECRET|ENOENT|\/s\//);
      }
    }
  });

  test("no group map is read: the groups come from the bridge", () => {
    expect(loadConfig(env, read)).not.toHaveProperty("groups");
    expect(() => loadConfig(env, (p) => (p === "/s/groups" ? "x" : read(p)))).not.toThrow();
  });

  test("the expected account is optional: without it the first link pins the account", () => {
    expect(loadConfig(env, read).expectedAccount).toBe("+10000000000");
    const { BRIDGE_ACCOUNT: _drop, ...without } = env;
    expect(loadConfig(without, read)).not.toHaveProperty("expectedAccount");
    expect(loadConfig({ ...env, BRIDGE_ACCOUNT: "" }, read)).not.toHaveProperty("expectedAccount");
  });
});
