const config = require("./config");

function boot() {
  const port = config.sever.port;
  console.log(`listening on ${config.server.host}:${port}`);
  return port;
}

module.exports = { boot };
if (require.main === module) boot();
