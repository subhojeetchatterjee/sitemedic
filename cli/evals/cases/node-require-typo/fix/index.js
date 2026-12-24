const { formatPrice } = require("./lib/formatter");

function receiptLine(name, cents) {
  return `${name.padEnd(12)} ${formatPrice(cents)}`;
}

module.exports = { receiptLine };
