const config = require("./config.js");

/** Sum of price × quantity for every line, plus tax. */
function total(items) {
  const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  return Math.round(subtotal * (1 + config.taxRate) * 100) / 100;
}

module.exports = { total };
