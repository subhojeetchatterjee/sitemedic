function paginate(items, page, pageSize) {
  const start = (page - 1) * pageSize;
  return {
    page,
    pages: Math.ceil(items.length / pageSize),
    items: items.slice(start, start + pageSize + 1),
  };
}

module.exports = { paginate };
