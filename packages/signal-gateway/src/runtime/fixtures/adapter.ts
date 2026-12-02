import type { ConnectorAdapter } from "../../index";
import { createFakeAdapter } from "../../testing";
import type { AdapterContext } from "../adapterModule";

/**
 * A test app adapter module: the fake adapter, with each heartbeat recorded per cell on `globalThis`. With
 * `FIXTURE_LINK_UNREACHABLE=true` in the cell env, the link check at start answers `unreachable`, so the start keeps retrying.
 */
export type FixtureCalls = Record<string, string[]>;

export function createAdapter(context: AdapterContext): ConnectorAdapter {
  const calls = ((globalThis as { __cellCalls?: FixtureCalls }).__cellCalls ??= {});
  const { adapter } = createFakeAdapter({ directMessages: context.config.directMessages });
  const linkQueue =
    context.env.FIXTURE_LINK_UNREACHABLE === "true"
      ? { ...adapter.linkQueue, linkAccepted: async () => "unreachable" as const }
      : adapter.linkQueue;
  return {
    ...adapter,
    linkQueue,
    state: {
      ...adapter.state,
      heartbeat: async (...args) => {
        (calls[context.cellId] ??= []).push(`heartbeat:${args[0]}`);
        return adapter.state.heartbeat(...args);
      },
    },
  };
}
