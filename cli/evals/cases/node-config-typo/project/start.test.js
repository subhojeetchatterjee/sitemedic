const test = require("node:test");
const assert = require("node:assert");
const { boot } = require("./start");

test("boots on the configured port", () => {
  assert.strictEqual(boot(), 8080);
});
