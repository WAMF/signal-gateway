import type { ConnectionState, StopReason } from "@wamf/signal-cli-client";

/**
 * `unreachable`: no answer in time, or any transport error. `refused`: The backend answered and refused the credential.
 * No error text crosses this boundary, because a failed call can carry its arguments.
 */
export type LinkResult = "ok" | "refused" | "unreachable";

/** The gateway's whole write surface. Both calls are outbound. The backend never calls the gateway. */
export interface StateLink {
  /** Publish the group list. */
  publishGroups(groups: { groupAlias: string; name: string }[]): Promise<LinkResult>;
  /**
   * `linked` is a boolean only: whether the bridge has an account. The number never leaves the gateway. `account` carries the
   * ACI ref of the linked account, when it is known.
   */
  heartbeat(
    state: ConnectionState,
    stopReason?: StopReason,
    linked?: boolean,
    accountGone?: boolean,
    account?: HeartbeatAccount,
  ): Promise<LinkResult>;
}

/**
 * Facts about the linked account that a heartbeat carries.
 * `accountAciRef`: the ACI ref of the gateway's own linked account, a keyed hash with `SENDER_REF_KEY` and the same use name as
 * `senderAciRef`. So an app can tell when a message comes from another account that it runs. It is absent
 * when no account is linked or the bridge does not give the account ACI. It changes when `SENDER_REF_KEY` is rotated.
 */
export type HeartbeatAccount = {
  /** The ACI ref of the gateway's linked account. Absent when no account is linked or the bridge gives no ACI. */
  accountAciRef?: string;
};
