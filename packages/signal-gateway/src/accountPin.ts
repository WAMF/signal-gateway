import { createHmac } from "node:crypto";
import type { LinkQueueLink } from "./linkQueueLink";
import type { LinkBridge } from "./linkWorker";
import type { Logger } from "./logger";
import type { PeerMap } from "./peerMap";

/** Domain label of the pin hash. The same key makes other hashes in the gateway, so this label keeps them apart. */
const PIN_LABEL = "signal-gateway-account-pin\0";

/** The options of the account pin. */
export interface AccountPinOptions {
  /** `BRIDGE_ACCOUNT`. When set, it is the expected account and the backend holds no pin. */
  fixed?: string;
  /** The gateway key. Needed to make or check a pin ref. */
  key?: Buffer;
}

/**
 * The account that the gateway accepts. With `BRIDGE_ACCOUNT` it is fixed.
 * Without it the first successful link pins the account. The backend holds only `ref(account)`, a keyed hash.
 * The number lives in memory here and is found again at start by matching the bridge accounts against the ref.
 */
export class AccountPin {
  private account: string | undefined;
  /** True when the account is fixed by an option. It never changes. */
  readonly fixed: boolean;
  private readonly key: Buffer | undefined;
  private readonly listeners = new Set<(account: string | undefined) => void>();

  constructor(options: AccountPinOptions = {}) {
    this.account = options.fixed;
    this.fixed = options.fixed !== undefined;
    this.key = options.key;
  }

  /** The expected account, or `undefined` before the first link. */
  current(): string | undefined {
    return this.account;
  }

  /** Sets the account after a link, or clears it after an unlink. A fixed account never changes. */
  set(account: string | undefined): void {
    if (this.fixed || account === this.account) return;
    this.account = account;
    for (const listener of this.listeners) listener(account);
  }

  /** Calls `listener` each time the account changes: a link, an unlink, or the start match. Returns the unsubscribe. */
  onChange(listener: (account: string | undefined) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The keyed hash that the backend stores. Never the number. */
  ref(account: string): string {
    if (!this.key) throw new Error("pin-key-missing");
    return createHmac("sha256", this.key).update(PIN_LABEL).update(account).digest("hex");
  }
}

/** The options of the start pin match. */
export interface ResolvePinOptions {
  /** The account pin. The match sets its account at the end. */
  pin: AccountPin;
  /** The ref that the backend holds, or `undefined` when no account is pinned. */
  ref: string | undefined;
  /** The bridge calls that the match uses. */
  bridge: Pick<LinkBridge, "listAccounts" | "unlink">;
  /** The link queue that records a removed account. */
  link: Pick<LinkQueueLink, "recordAccountRemoved">;
  /** The logger. */
  logger: Logger;
}

/**
 * At start, with no fixed account: finds the bridge account that matches the pin and keeps its number in memory. Every other
 * account is unlinked: with no pin, no account may be on the bridge. Fails closed: a bridge error throws, and the gateway
 * does not start the client.
 */
export async function resolvePinAtStart(options: ResolvePinOptions): Promise<void> {
  if (options.pin.fixed) return;
  const accounts = await options.bridge.listAccounts();
  let matched: string | undefined;
  for (const account of accounts) {
    if (options.ref !== undefined && matched === undefined && options.pin.ref(account) === options.ref) {
      matched = account;
      continue;
    }
    await options.bridge.unlink(account);
    options.logger.log({ event: "link.cleaned" });
    await options.link.recordAccountRemoved("foreign");
  }
  options.pin.set(matched);
}

/**
 * Binds the peer map to the pinned account. Call it after the start check (`resolvePinAtStart`), so the account found at
 * start keeps the map of that account. From then on an unlink, or a link of another account, clears the map and its file.
 * Returns the unsubscribe.
 */
export function bindPeerMapToPin(peers: PeerMap, pin: AccountPin): () => void {
  const owner = (account: string | undefined) => (account === undefined ? undefined : pin.ref(account));
  peers.bindAccount(owner(pin.current()));
  return pin.onChange((account) => peers.bindAccount(owner(account)));
}
