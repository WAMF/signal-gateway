import { describe, expect, test } from "bun:test";
import { aliasForGroup, GroupDirectory, staticGroupMap, toGroupMap } from "./groupDirectory";
import { createLogger } from "./logger";

const KEY = Buffer.from("synthetic-group-key-synthetic-group-key");
// The IDs and names are markers. None may reach a log line.
const ID_A = "SECRET-GROUP-ID-A";
const ID_B = "SECRET-GROUP-ID-B";

function setup() {
  const state = {
    accounts: ["+10000000001"] as string[],
    groups: [
      { id: ID_A, name: "Alpha ‮ group" },
      { id: ID_B, name: "Bravo" },
    ] as { id: string; name: string; admins?: string[] }[],
    fail: false,
  };
  const lines: string[] = [];
  const directory = new GroupDirectory({
    key: KEY,
    logger: createLogger((l) => lines.push(l)),
    bridge: {
      listAccounts: async () => {
        if (state.fail) throw new Error(`boom ${ID_A}`);
        return state.accounts;
      },
      listGroups: async () => state.groups,
    },
  });
  return { state, lines, directory };
}

describe("alias", () => {
  test("is stable, keyed, and not the group ID", () => {
    const a = aliasForGroup(KEY, ID_A);
    expect(aliasForGroup(KEY, ID_A)).toBe(a);
    expect(aliasForGroup(Buffer.from("another-key-another-key-another-key"), ID_A)).not.toBe(a);
    expect(aliasForGroup(KEY, ID_B)).not.toBe(a);
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a).not.toContain("SECRET");
  });
});

describe("GroupDirectory", () => {
  test("publishes alias and cleaned name, and maps both ways", async () => {
    const { directory } = setup();
    const list = await directory.refresh();
    expect(list).toEqual([
      { groupAlias: aliasForGroup(KEY, ID_A), name: "Alpha group" },
      { groupAlias: aliasForGroup(KEY, ID_B), name: "Bravo" },
    ]);
    expect(JSON.stringify(list)).not.toContain("SECRET");
    expect(directory.idFor(aliasForGroup(KEY, ID_A))).toBe(ID_A);
    expect(directory.aliasFor(ID_B)).toBe(aliasForGroup(KEY, ID_B));
    expect(directory.known(ID_A)).toBe(true);
    expect(directory.known("other")).toBe(false);
    expect(directory.idFor("unknown")).toBeUndefined();
  });

  test("no linked account: nothing to publish and nothing known", async () => {
    const { directory, state } = setup();
    state.accounts = [];
    expect(await directory.refresh()).toBeNull();
    expect(directory.known(ID_A)).toBe(false);
  });

  test("a bridge failure keeps the map and logs a fixed code only", async () => {
    const { directory, state, lines } = setup();
    await directory.refresh();
    state.fail = true;
    expect(await directory.refresh()).toBeNull();
    expect(directory.known(ID_A)).toBe(true);
    expect(lines.join("\n")).toContain("bridge-unreachable");
    expect(lines.join("\n")).not.toContain("SECRET");
  });

  test("a group leaves the map only after two answers without it", async () => {
    const { directory, state } = setup();
    await directory.refresh();
    state.groups = [{ id: ID_A, name: "Alpha" }];
    expect((await directory.refresh())?.length).toBe(2);
    expect(directory.known(ID_B)).toBe(true);
    expect((await directory.refresh())?.length).toBe(1);
    expect(directory.known(ID_B)).toBe(false);
    expect(directory.aliasFor(ID_B)).toBeUndefined();
  });

  test("a group that comes back after one miss stays", async () => {
    const { directory, state } = setup();
    await directory.refresh();
    const both = state.groups;
    state.groups = [both[0] as (typeof both)[number]];
    await directory.refresh();
    state.groups = both;
    await directory.refresh();
    state.groups = [both[0] as (typeof both)[number]];
    expect((await directory.refresh())?.length).toBe(2);
  });

  test("more than 20 groups: every group is published, none is dropped", async () => {
    const { directory, state, lines } = setup();
    state.groups = Array.from({ length: 45 }, (_, i) => ({ id: `SECRET-EXTRA-${i}`, name: `Extra ${i}` }));
    const list = await directory.refresh();
    expect(list).toHaveLength(45);
    expect(directory.known("SECRET-EXTRA-44")).toBe(true);
    expect(lines.join("\n")).not.toContain("SECRET");
    state.groups = [...state.groups, { id: "SECRET-NEW", name: "New trip" }];
    expect(await directory.refresh()).toHaveLength(46);
    expect(directory.known("SECRET-NEW")).toBe(true);
  });

  test("a log line holds a count and no name, ID or alias", async () => {
    const { directory, lines } = setup();
    await directory.refresh();
    const text = lines.join("\n");
    expect(text).toContain("groups.refreshed");
    for (const secret of ["SECRET", "Alpha", "Bravo", aliasForGroup(KEY, ID_A)]) expect(text).not.toContain(secret);
  });
});

describe("admin check", () => {
  const ADMIN = "+10000000042";
  const ADMIN_UUID = "synthetic-admin-uuid";
  test("a sender in the admin list is `admin`, by either ID; another sender is `not-admin`", async () => {
    const { directory, state } = setup();
    state.groups = [{ id: ID_A, name: "Alpha", admins: [ADMIN, ADMIN_UUID] }, ...state.groups.slice(1)];
    await directory.refresh();
    expect(directory.adminState(ID_A, [ADMIN])).toBe("admin");
    expect(directory.adminState(ID_A, ["+10000000099", ADMIN_UUID])).toBe("admin");
    expect(directory.adminState(ID_A, ["+10000000099"])).toBe("not-admin");
    expect(directory.adminState(ID_A, ["+10000000099", "other-uuid"])).toBe("not-admin");
  });

  test("a group with no admin list, an empty list or an unknown group is `unknown`", async () => {
    const { directory, state } = setup();
    state.groups = [
      { id: ID_A, name: "Alpha", admins: [] },
      { id: ID_B, name: "Bravo" },
    ];
    await directory.refresh();
    expect(directory.adminState(ID_A, [ADMIN])).toBe("unknown");
    expect(directory.adminState(ID_B, [ADMIN])).toBe("unknown");
    expect(directory.adminState("not-in-map", [ADMIN])).toBe("unknown");
  });

  test("a new answer replaces the list, and an answer with no list makes it `unknown` again", async () => {
    const { directory, state } = setup();
    state.groups = [{ id: ID_A, name: "Alpha", admins: [ADMIN] }];
    await directory.refresh();
    state.groups = [{ id: ID_A, name: "Alpha", admins: ["+10000000077"] }];
    await directory.refresh();
    expect(directory.adminState(ID_A, [ADMIN])).toBe("not-admin");
    state.groups = [{ id: ID_A, name: "Alpha" }];
    await directory.refresh();
    expect(directory.adminState(ID_A, [ADMIN])).toBe("unknown");
  });

  test("a failed answer keeps the last list", async () => {
    const { directory, state } = setup();
    state.groups = [{ id: ID_A, name: "Alpha", admins: [ADMIN] }];
    await directory.refresh();
    state.fail = true;
    await directory.refresh();
    expect(directory.adminState(ID_A, [ADMIN])).toBe("admin");
  });

  test("the admin IDs are never published or logged", async () => {
    const { directory, state, lines } = setup();
    state.groups = [{ id: ID_A, name: "Alpha", admins: [ADMIN, ADMIN_UUID] }];
    const list = await directory.refresh();
    const text = JSON.stringify(list) + lines.join("\n");
    for (const secret of [ADMIN, ADMIN_UUID]) expect(text).not.toContain(secret);
  });
});

describe("group maps", () => {
  test("a record becomes a map, and a map stays one", () => {
    const map = toGroupMap({ "alias-1": "id-1" });
    expect(map.idFor("alias-1")).toBe("id-1");
    expect(map.aliasFor("id-1")).toBe("alias-1");
    expect(toGroupMap(map)).toBe(map);
    expect(staticGroupMap({}).idFor("x")).toBeUndefined();
  });
});
