const test = require("node:test");
const assert = require("node:assert");
const { total } = require("./cart");

test("total multiplies price by qty and adds tax", () => {
  const items = [
    { name: "pen", price: 2.5, qty: 4 },
    { name: "pad", price: 5, qty: 1 },
  ];
  assert.strictEqual(total(items, 0.1), 16.5);
});
