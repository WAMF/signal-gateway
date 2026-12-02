import { expect, test } from "bun:test";
import { cleanSenderName, SENDER_NAME_MAX_LENGTH } from "./senderName";

// Synthetic names only. No real name.

test("a plain name is kept as it is", () => {
  expect(cleanSenderName("Sample Person A")).toBe("Sample Person A");
});

test("no name, an empty name and a name of only spaces or removed characters give no name", () => {
  expect(cleanSenderName(undefined)).toBeUndefined();
  expect(cleanSenderName(null)).toBeUndefined();
  expect(cleanSenderName(42)).toBeUndefined();
  expect(cleanSenderName("")).toBeUndefined();
  expect(cleanSenderName("   ")).toBeUndefined();
  expect(cleanSenderName("‮‏\u0007")).toBeUndefined();
});

test("control characters are removed, and line breaks and tabs become one space", () => {
  expect(cleanSenderName("Sample\u0000 Per\u0007son")).toBe("Sample Person");
  expect(cleanSenderName("Sample\nPerson\r\n\tA")).toBe("Sample Person A");
  expect(cleanSenderName("Sample Person A")).toBe("Sample Person A");
  expect(cleanSenderName("Sample\u0085Person\u009bA")).toBe("Sample PersonA");
});

test("direction characters are removed (embedding, override, isolate and marks)", () => {
  const direction = ["‪", "‫", "‬", "‭", "‮", "⁦", "⁧", "⁨", "⁩"];
  const marks = ["‎", "‏", "؜"];
  for (const char of [...direction, ...marks]) {
    expect(cleanSenderName(`Sample${char}Person`)).toBe("SamplePerson");
  }
  // A right-to-left override cannot turn the name round to look like another name.
  expect(cleanSenderName("‮A nosreP elpmaS")).toBe("A nosreP elpmaS");
});

test("right-to-left letters and joined emoji are kept", () => {
  expect(cleanSenderName("שם לדוגמה")).toBe("שם לדוגמה");
  expect(cleanSenderName("اسم تجريبي")).toBe("اسم تجريبي");
  expect(cleanSenderName("Sample 👩‍✈️")).toBe("Sample 👩‍✈️");
});

test("spaces at the ends are removed and runs of spaces become one", () => {
  expect(cleanSenderName("  Sample   Person  ")).toBe("Sample Person");
});

test(`a name is cut to ${SENDER_NAME_MAX_LENGTH} characters`, () => {
  expect(SENDER_NAME_MAX_LENGTH).toBe(80);
  expect(cleanSenderName("a".repeat(80))).toBe("a".repeat(80));
  expect(cleanSenderName("a".repeat(81))).toBe("a".repeat(80));
  expect(cleanSenderName("a".repeat(5000))?.length).toBe(80);
});

test("the cut never splits a character in two, and is made after the cleaning", () => {
  const cut = cleanSenderName(`${"a".repeat(79)}😀b`);
  expect(cut).toBe("a".repeat(79));
  expect(cleanSenderName(`${"‮".repeat(100)}Sample`)).toBe("Sample");
  // A cut that ends on a space leaves no space at the end.
  expect(cleanSenderName(`${"a".repeat(79)} b`)).toBe("a".repeat(79));
});
