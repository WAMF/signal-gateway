import { expect, test } from "bun:test";
import { toDataUri } from "./signalCliAdapter";

const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

test("a data URI holds the type, a safe file name and the base64 bytes", () => {
  expect(toDataUri("application/pdf", bytes, "flight summary.pdf")).toBe(
    "data:application/pdf;filename=flight_summary.pdf;base64,JVBERi0=",
  );
});

test("a file name cannot break out of the data URI", () => {
  const uri = toDataUri("application/pdf", bytes, 'a;b,c"d\n.pdf');
  expect(uri.startsWith("data:application/pdf;filename=a_b_c_d_.pdf;base64,")).toBe(true);
  expect(uri.split(",")).toHaveLength(2);
});

test("a missing or empty name leaves the filename part out", () => {
  expect(toDataUri("image/png", bytes, undefined)).toBe("data:image/png;base64,JVBERi0=");
  expect(toDataUri("image/png", bytes, "")).toBe("data:image/png;base64,JVBERi0=");
});
