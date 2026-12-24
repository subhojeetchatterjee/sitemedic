function lineTotal(item) {
  return item.price * item.quantity;
}

function total(items, taxRate = 0) {
  const subtotal = items.reduce((sum, item) => sum + lineTotal(item), 0);
  return Math.round(subtotal * (1 + taxRate) * 100) / 100;
}

module.exports = { total, lineTotal };
