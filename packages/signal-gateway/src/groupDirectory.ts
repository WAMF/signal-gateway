import { createHmac } from "node:crypto";
import type { Logger } from "./logger";

/** Maps a local group alias to the Signal group ID and back. The Signal group ID stays in the gateway. */
export interface GroupMap {
  /** The Signal group ID of an alias, when the map holds it. */
  idFor(alias: string): string | undefined;
  /** The alias of a group ID, when the map holds it. */
  aliasFor(groupId: string): string | undefined;
  /**
   * Whether one of these sender IDs is in the admin list of the group. Missing on a map that has
   * no list: the caller then treats the answer as `unknown`.
   */
  adminState?(groupId: string, senderIds: string[]): AdminState;
}

/** `unknown`: the bridge gave no admin list for the group, or the group is not in the map. */
export type AdminState = "admin" | "not-admin" | "unknown";

/** One group as the gateway publishes it. */
export type GroupSummary = {
  /** The alias of the group. */
  groupAlias: string;
  /** The name of the group. */
  name: string;
};

/** What the gateway publishes to the backend. `refresh` returns `null` when there is nothing to publish (no linked account, or no answer). */
export interface GroupSource {
  /** Read the group list again. */
  refresh(): Promise<GroupSummary[] | null>;
}

/** A fixed map, for tests and for a gateway that serves named groups. */
export function staticGroupMap(groups: Record<string, string>): GroupMap {
  const ids = new Map(Object.entries(groups));
  const aliases = new Map(Object.entries(groups).map(([alias, id]) => [id, alias]));
  return { idFor: (alias) => ids.get(alias), aliasFor: (id) => aliases.get(id) };
}

/** A `GroupMap`, from a map or from a plain alias to ID record. */
export function toGroupMap(groups: GroupMap | Record<string, string>): GroupMap {
  return typeof (groups as GroupMap).idFor === "function"
    ? (groups as GroupMap)
    : staticGroupMap(groups as Record<string, string>);
}

/** The bridge calls that the directory reads groups from. */
export interface GroupBridge {
  /** The numbers of the linked accounts. */
  listAccounts(): Promise<string[]>;
  /** The groups of the account. `admins` holds the admin numbers and UUIDs. It is absent when the bridge gave no list. */
  listGroups(account: string): Promise<{
    /** The group ID. */
    id: string;
    /** The group name. */
    name: string;
    /** The admin IDs, when the bridge gives a list. */
    admins?: string[];
  }[]>;
}

/** The options of the group directory. */
export interface GroupDirectoryOptions {
  /** The bridge that the directory asks for the groups. */
  bridge: GroupBridge;
  /** Key for the alias. The same key gives the same alias after a restart. It never leaves the gateway. */
  key: Buffer;
  /** The logger. */
  logger: Logger;
}

/** A group must be missing from this many answers in a row before it leaves the map. One bad answer changes nothing. */
const MISSING_ANSWERS = 2;
const MAX_NAME = 80;

/** The alias of one group: a keyed hash in base64url. A hash of the ID with a secret key does not give the ID back. */
export function aliasForGroup(key: Buffer, groupId: string): string {
  return createHmac("sha256", key).update("group-alias\0").update(groupId).digest("base64url").slice(0, 22);
}

/** Control and bidi characters become a space, runs of space become one. The backend cleans the name again. */
function cleanName(name: string): string {
  let out = "";
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    const hidden =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200e && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    out += hidden ? " " : char;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
}

/**
 * The groups of the linked account. It asks the bridge, gives each group a derived alias and
 * holds the alias to ID map in memory only. It logs a count and nothing else: never a name, an ID or a number.
 */
export class GroupDirectory implements GroupMap, GroupSource {
  private readonly bridge: GroupBridge;
  private readonly key: Buffer;
  private readonly logger: Logger;
  private readonly byAlias = new Map<string, { id: string; name: string; missing: number; admins?: Set<string> }>();
  private readonly byId = new Map<string, string>();

  constructor(options: GroupDirectoryOptions) {
    this.bridge = options.bridge;
    this.key = options.key;
    this.logger = options.logger;
  }

  /** The Signal group ID of an alias, when the alias is in the map. */
  idFor(alias: string): string | undefined {
    return this.byAlias.get(alias)?.id;
  }

  /** The alias of a group, when the group is in the map. */
  aliasFor(groupId: string): string | undefined {
    return this.byId.get(groupId);
  }

  /** True for a group in the current map. The bridge transport asks this for every message and send. */
  known(groupId: string): boolean {
    return this.byId.has(groupId);
  }

  /** The admin list lives in memory only. It is never published, logged or sent to the backend. */
  adminState(groupId: string, senderIds: string[]): AdminState {
    const alias = this.byId.get(groupId);
    const admins = alias === undefined ? undefined : this.byAlias.get(alias)?.admins;
    if (admins === undefined) return "unknown";
    return senderIds.some((id) => admins.has(id)) ? "admin" : "not-admin";
  }

  /** Read the groups from the bridge, update the map, and return the summaries for the publish, or `null`. */
  async refresh(): Promise<GroupSummary[] | null> {
    let groups: { id: string; name: string; admins?: string[] }[];
    try {
      const [account] = await this.bridge.listAccounts();
      // No account: nothing to read, and nothing to publish. Groups that the backend already holds stay (and keep their hidden flag).
      if (account === undefined) return null;
      groups = await this.bridge.listGroups(account);
    } catch {
      this.logger.log({ event: "groups.failed", errorCode: "bridge-unreachable" });
      return null;
    }
    const seen = new Set<string>();
    for (const { id, name, admins } of groups) {
      const alias = aliasForGroup(this.key, id);
      seen.add(alias);
      this.byAlias.set(alias, {
        id,
        name: cleanName(name),
        missing: 0,
        ...(admins === undefined || admins.length === 0 ? {} : { admins: new Set(admins) }),
      });
      this.byId.set(id, alias);
    }
    for (const [alias, entry] of this.byAlias) {
      if (seen.has(alias)) continue;
      entry.missing += 1;
      if (entry.missing >= MISSING_ANSWERS) {
        this.byAlias.delete(alias);
        this.byId.delete(entry.id);
      }
    }
    this.logger.log({ event: "groups.refreshed", count: this.byAlias.size });
    return [...this.byAlias].map(([groupAlias, { name }]) => ({ groupAlias, name }));
  }
}
