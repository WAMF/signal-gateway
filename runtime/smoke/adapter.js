// A smoke-test app adapter module: no imports, no backend. Every call answers "ok", the link check answers "accepted", and no
// watch ever pushes work. It proves that the image loads a module from the known path and that a cell reaches its heartbeat
// with the real signal-cli. With SMOKE_LINK_UNREACHABLE=true in the cell env, the link check answers "unreachable", so the
// cell stays in its start (the shutdown-during-start check uses this). Not for production.
const noop = () => () => {};
export function createAdapter(context) {
  const linkAccepted = context?.env?.SMOKE_LINK_UNREACHABLE === "true" ? "unreachable" : "accepted";
  return {
    state: { publishGroups: async () => "ok", heartbeat: async () => "ok" },
    ingest: { ingest: async () => "ok" },
    sendQueue: {
      watchQueued: noop,
      moveSendState: async () => "ok",
      recoverOnStart: async () => ({ state: "ok", moved: 0, more: false, held: [] }),
      readHold: async () => "clear",
      fetchSendFile: async () => ({ state: "unreachable" }),
      recordLateResult: async () => "recorded",
    },
    upload: { upload: async () => "failed" },
    linkQueue: {
      watchWork: noop,
      writeUri: async () => "ok",
      completeLink: async () => "ok",
      completeUnlink: async () => "ok",
      linkAccepted: async () => linkAccepted,
      recordAccountRemoved: async () => undefined,
      fail: async () => "ok",
    },
    watchRefresh: noop,
  };
}
