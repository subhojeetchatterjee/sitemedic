const test = require("node:test");
const assert = require("node:assert");
const { receiptLine } = require("./index");

test("formats a receipt line", () => {
  assert.strictEqual(receiptLine("Coffee", 450), "Coffee       $4.50");
});
