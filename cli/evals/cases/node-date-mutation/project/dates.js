function addDays(date, days) {
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

function dueDates(issued, terms) {
  return terms.map((days) => addDays(issued, days).toISOString().slice(0, 10));
}

module.exports = { addDays, dueDates };
