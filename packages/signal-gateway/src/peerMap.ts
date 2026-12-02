import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The ACI ref: a keyed hash of an ACI with the use name `sender-aci`. The sender ACI ref, the
 * peer ref of a direct thread and the own-account ACI ref are all this one function with `SENDER_REF_KEY`, so an app can compare them.
 */
export function aciRef(key: Buffer, aci: string): string {
  return createHmac("sha256", key).update(["sender-aci", aci].join("\0")).digest("hex");
}

/**
 * Most entries the map keeps. Past this, the author-only entry seen longest ago goes first. A direct entry goes only when every
 * entry is direct, so a busy group cannot push out a peer who wrote first in a one-to-one chat.
 */
export const PEER_MAP_MAX_ENTRIES = 10_000;

/** One entry: the ACI behind a ref, and whether that person wrote first in a one-to-one chat. */
type Entry = { aci: string; direct: boolean };

/**
 * What the store keeps: the entries, and the account they belong to (`owner`, the keyed pin ref of the account, never the
 * number). A map learned by one account is never used by another.
 */
export interface PeerMapSnapshot {
  /** The account the map belongs to: the keyed pin ref. Absent for a map with no account. */
  owner?: string;
  /** The entries, keyed by the ACI ref. */
  entries: Record<string, Entry>;
}

/** Where the map is kept. The default is a JSON file in the cell folder. Tests use memory. */
export interface PeerMapStore {
  /** Read the snapshot, or an empty map. */
  load(): PeerMapSnapshot;
  /** Write the snapshot. */
  save(snapshot: PeerMapSnapshot): void;
}

/** A JSON file, written to a temp file and renamed, so a crash leaves the old map or the new one, never half of one. */
export function filePeerMapStore(path: string): PeerMapStore {
  return {
    load() {
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        return { entries: {} }; // No file yet: an empty map.
      }
      try {
        return toSnapshot(JSON.parse(text));
      } catch {
        return { entries: {} }; // A damaged file is an empty map. Each peer writes first again.
      }
    },
    save(snapshot) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.tmp`;
      writeFileSync(temp, JSON.stringify(snapshot), { mode: 0o600 });
      renameSync(temp, path);
    },
  };
}

/** An in-memory store for tests. */
/** An in-memory store for tests. */
export function memoryPeerMapStore(): PeerMapStore & {
  /** The number of saves. */
  saved: number;
} {
  let kept: PeerMapSnapshot = { entries: {} };
  return {
    saved: 0,
    load: () => ({ ...kept, entries: { ...kept.entries } }),
    save(snapshot) {
      kept = { ...snapshot, entries: { ...snapshot.entries } };
      this.saved++;
    },
  };
}

/**
 * The file content as a snapshot. A bare entries object has no owner, so the first
 * bound account clears it. Anything else is an empty map.
 */
function toSnapshot(value: unknown): PeerMapSnapshot {
  if (typeof value === "object" && value !== null && "entries" in value) {
    const { owner, entries } = value as { owner?: unknown; entries: unknown };
    if (!isEntries(entries)) return { entries: {} };
    return typeof owner === "string" ? { owner, entries } : { entries };
  }
  return isEntries(value) ? { entries: value } : { entries: {} };
}

function isEntries(value: unknown): value is Record<string, Entry> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(
    (e) => typeof e === "object" && e !== null && typeof e.aci === "string" && typeof e.direct === "boolean",
  );
}

/**
 * The ref-to-recipient map of one cell. A hash cannot be reversed, so the gateway keeps the ACI
 * behind each ACI ref it has seen. It is filled ONLY from inbound messages:
 * - `direct`: the person wrote to the account in a one-to-one chat. Only such a ref may get a direct send, so the gateway never
 *   starts a direct chat.
 * - otherwise the ref is known as an author only (a group member, or the account itself), so an outbound quote can name the
 *   author of the quoted message. It never allows a direct send.
 * The map is a file in the cell folder. It holds ACIs, so it never leaves the gateway and is never logged.
 */
export class PeerMap {
  private readonly entries: Map<string, Entry>;
  private owner: string | undefined;

  constructor(
    private readonly store: PeerMapStore,
    private readonly maxEntries = PEER_MAP_MAX_ENTRIES,
  ) {
    const snapshot = store.load();
    this.owner = snapshot.owner;
    this.entries = new Map(Object.entries(snapshot.entries));
  }

  /** An inbound message from `aci`. `direct` when it came in a one-to-one chat. Writes the file only when something changed. */
  learn(ref: string, aci: string, direct: boolean): void {
    const old = this.entries.get(ref);
    const next: Entry = { aci, direct: direct || old?.direct === true };
    // Keep the most recent at the end, so the oldest goes first when the map is full.
    this.entries.delete(ref);
    this.entries.set(ref, next);
    const changed = old === undefined || old.aci !== aci || old.direct !== next.direct;
    while (this.entries.size > this.maxEntries) this.entries.delete(this.evictionRef());
    if (changed) this.save();
  }

  /**
   * Binds the map to the linked account: `owner` is the keyed pin ref of the account, or `undefined` when no account is
   * linked. A different owner clears the map and writes the file, so a peer who wrote to one account is never a direct
   * target or a quote author for the next one, also after a restart. The same owner keeps the map.
   */
  bindAccount(owner: string | undefined): void {
    if (owner === this.owner) return;
    this.owner = owner;
    this.entries.clear();
    this.save();
  }

  private save(): void {
    const entries = Object.fromEntries(this.entries);
    this.store.save(this.owner === undefined ? { entries } : { owner: this.owner, entries });
  }

  /** The oldest author-only ref. When every entry is direct, the oldest ref. */
  private evictionRef(): string {
    for (const [ref, entry] of this.entries) if (!entry.direct) return ref;
    return this.entries.keys().next().value as string;
  }

  /** The ACI of a peer who wrote first in a one-to-one chat. `undefined` for any other ref: no direct send. */
  directPeer(ref: string): string | undefined {
    const entry = this.entries.get(ref);
    return entry?.direct === true ? entry.aci : undefined;
  }

  /** The ACI of the author of a quoted message, from any inbound message. */
  author(ref: string): string | undefined {
    return this.entries.get(ref)?.aci;
  }

  /** Clears the map: after a `SENDER_REF_KEY` rotation every ref is new. The owner stays. */
  clear(): void {
    this.entries.clear();
    this.save();
  }

  /** The number of entries in the map. */
  get size(): number {
    return this.entries.size;
  }
}
