import { test } from "node:test";
import assert from "node:assert/strict";
import { add, addNegative } from "../src/math.js";

test("adds numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("handles negative sum", () => {
  assert.equal(addNegative(-2, -3), -5);
});
