#!/usr/bin/env bun
/**
 * Live check: one synthetic text out and one in, through the local Signal bridge.
 * Needs a maintainer with a linked TEST account and a test device. See ../LIVE-CHECK.md.
 */
import { BridgeTransport } from "../src/bridge";
import { isLoopbackUrl, replyText, runLiveCheck, sendText } from "../src/liveCheck";

const fail = (message: string): never => {
  console.error(`live-check: ${message}`);
  process.exit(2);
};

// Gate 1: an explicit flag. Gate 2: an explicit environment value. Both say that the maintainer is present.
if (!process.argv.includes("--maintainer-is-present") || process.env.LIVE_CHECK_CONFIRM !== "maintainer-is-present") {
  fail("refused. This sends a real Signal message to the test group. Run it only when the maintainer is present. See LIVE-CHECK.md.");
}

const baseUrl = process.env.BRIDGE_URL ?? "http://127.0.0.1:8080";
const serviceToken = process.env.BRIDGE_SERVICE_TOKEN;
const groupId = process.env.LIVE_CHECK_GROUP_ID;
if (!serviceToken) fail("set BRIDGE_SERVICE_TOKEN.");
if (!groupId) fail("set LIVE_CHECK_GROUP_ID (the test group id).");
if (!isLoopbackUrl(baseUrl)) fail("BRIDGE_URL must be http on 127.0.0.1, localhost or [::1].");

const timeoutSeconds = Number(process.env.LIVE_CHECK_REPLY_TIMEOUT_SECONDS ?? "180");
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 600) {
  fail("LIVE_CHECK_REPLY_TIMEOUT_SECONDS must be from 10 to 600.");
}

const marker = `SYNTH-${Math.floor(Date.now() / 1000)}-${Math.floor(Math.random() * 10_000)}`;
const transport = new BridgeTransport({
  baseUrl,
  serviceToken: serviceToken as string,
  groupId: groupId as string,
});

console.log(`marker: ${marker}`);
console.log(`1. The script sends: "${sendText(marker)}"`);
console.log(`2. The maintainer must reply from the test device in the test group within ${timeoutSeconds} s with exactly: ${replyText(marker)}`);

const result = await runLiveCheck({
  transport,
  groupId: groupId as string,
  marker,
  replyTimeoutMs: timeoutSeconds * 1000,
});

// Print the outcome and the marker only. No token, group id, number or message from the group.
console.log(`sent: ${result.sent}  received: ${result.received}  outcome: ${result.outcome}`);
process.exit(result.outcome === "pass" ? 0 : 1);
