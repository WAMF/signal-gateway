import { describe, expect, test } from "bun:test";
import { createLogger, LOG_FIELDS, LogFieldError } from "./logger";

describe("logger", () => {
  const make = () => {
    const lines: string[] = [];
    return {
      lines,
      logger: createLogger(
        (line) => lines.push(line),
        () => 0,
      ),
    };
  };

  test("accepts each allowed field", () => {
    const { logger, lines } = make();
    logger.log({ event: "e", state: "connected", actionId: "a-1", count: 2, groupAlias: "g", errorCode: "x" });
    expect(Object.keys(JSON.parse(lines[0] as string)).sort()).toEqual([...LOG_FIELDS, "at"].sort());
  });

  test("rejects any field outside the allow-list", () => {
    const { logger } = make();
    for (const key of ["text", "sender", "number", "groupId", "message", "error", "credential"]) {
      expect(() => logger.log({ event: "e", [key]: "x" } as never)).toThrow(LogFieldError);
    }
  });

  test("replaces a value that is prose, not a code", () => {
    const { logger, lines } = make();
    logger.log({ event: "e", errorCode: "message text with spaces" });
    logger.log({ event: "e", errorCode: "+19999999999" });
    logger.log({ event: "e", errorCode: "x".repeat(65) });
    expect(lines.every((line) => JSON.parse(line).errorCode === "redacted")).toBe(true);
  });
});
