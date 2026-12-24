const test = require("node:test");
const assert = require("node:assert");
const { total } = require("./cart.js");

test("total adds tax to price × qty", () => {
  assert.strictEqual(total([{ price: 10, qty: 2 }, { price: 5, qty: 1 }]), 27.5);
});
