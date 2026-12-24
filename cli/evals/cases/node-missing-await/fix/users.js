const db = { 1: { id: 1, name: "Ada" }, 2: { id: 2, name: "Grace" } };

async function findUser(id) {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return db[id] ?? null;
}

async function displayName(id) {
  const user = await findUser(id);
  return user ? user.name.toUpperCase() : "UNKNOWN";
}

module.exports = { findUser, displayName };
