const http = require("node:http");
const config = require("./config.js");
const { total } = require("./cart.js");

const port = config.sever.port;

http
  .createServer((req, res) => {
    const cart = [{ price: 10, qty: 2 }, { price: 5, qty: 1 }];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ total: total(cart) }));
  })
  .listen(port, () => console.log(`shop listening on http://localhost:${port}`));
