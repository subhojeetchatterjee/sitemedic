function addDays(date, days) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function dueDates(issued, terms) {
  return terms.map((days) => addDays(issued, days).toISOString().slice(0, 10));
}

module.exports = { addDays, dueDates };
