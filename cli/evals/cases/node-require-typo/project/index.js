const { formatPrice } = require("./lib/formater");

function receiptLine(name, cents) {
  return `${name.padEnd(12)} ${formatPrice(cents)}`;
}

module.exports = { receiptLine };
