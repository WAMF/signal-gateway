/**
 * Content-free logs. The allow-list is the only way a field reaches a log line.
 * No message text, sender ID, phone number, Signal group ID or error message can pass.
 */
export const LOG_FIELDS = ["event", "state", "actionId", "count", "groupAlias", "errorCode"] as const;
/** One allowed log field name. */
export type LogField = (typeof LOG_FIELDS)[number];
/** A log line: the allowed fields. */
export type LogFields = Partial<Record<LogField, string | number>>;

/** A string value is a short code, not prose. Anything else is replaced, never written. */
const SAFE_VALUE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A log field is not in the allow-list. */
export class LogFieldError extends Error {
  /** The error name. */
  override readonly name = "LogFieldError";
}

/** The function that takes one log line as a string. */
export type LogSink = (line: string) => void;

/** A logger that takes only the allowed fields. */
export interface Logger {
  /** Write one log line. Throws `LogFieldError` when a field is not allowed. */
  log(fields: LogFields & { event: string }): void;
}

/** A logger with the allow-list. */
export function createLogger(sink: LogSink = (line) => console.log(line), now: () => number = Date.now): Logger {
  return {
    log(fields) {
      const out: Record<string, string | number> = { at: new Date(now()).toISOString() };
      for (const [key, value] of Object.entries(fields)) {
        if (!(LOG_FIELDS as readonly string[]).includes(key)) {
          throw new LogFieldError(`Log field not allowed: ${key}`);
        }
        const ok =
          typeof value === "number" ? Number.isFinite(value) : typeof value === "string" && SAFE_VALUE.test(value);
        out[key] = ok ? (value as string | number) : "redacted";
      }
      sink(JSON.stringify(out));
    },
  };
}
