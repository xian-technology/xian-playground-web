// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it } from "vitest";

import { typeCommasAsPoints } from "@/lib/decimal-input";

beforeAll(() => typeCommasAsPoints(document));
beforeEach(() => {
  document.body.innerHTML = '<input inputmode="decimal"><input>';
});

/** Puts text at the caret like a browser does, which reports it afterwards. */
function enter(field: number, text: string, inputType?: string) {
  const input = document.querySelectorAll("input")[field]!;
  input.setRangeText(text, input.selectionStart!, input.selectionEnd!, "end");
  input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
  return input.value;
}

it("turns a typed comma into a point", () => {
  enter(0, "1", "insertText");
  expect(enter(0, ",", "insertText")).toBe("1.");
  expect(enter(0, "5", "insertText")).toBe("1.5");
});

it.each(["insertFromPaste", "deleteContentBackward", undefined])("leaves a comma after %s", (inputType) => {
  expect(enter(0, "1,", inputType)).toBe("1,");
});

it("leaves earlier commas and other fields alone", () => {
  enter(0, "1,", "insertFromPaste");
  expect(enter(0, "0", "insertText")).toBe("1,0");
  expect(enter(1, "a,", "insertText")).toBe("a,");
});
