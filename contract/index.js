const Web3 = require("web3");

// One-off reads (receipts, balances, view calls) go over HTTP. A new
// websocket provider is not connected yet when the first call is sent, which
// fails with "connection not open on send()" — that left stakes, registrations
// and withdrawals unconfirmed. Event listeners open their own websocket.
const getWeb3 = () => {
  const url = process.env.CHAIN_STACK_HTTP_URL || process.env.CHAIN_STACK_SOCKET_URL;
  return new Web3(url);
};

module.exports = {
  getWeb3,
};
