import { createServer } from 'node:http';
import net from 'node:net';

const close = net.Server.prototype.close;
let taken = false;

net.Server.prototype.close = function (callback) {
  const address = this.address();
  if (taken || this.constructor !== net.Server || address?.address !== '127.0.0.1') return close.call(this, callback);
  taken = true;
  return close.call(this, (...args) => {
    const squatter = createServer((request, response) => response.writeHead(404).end());
    squatter.listen(address.port, '127.0.0.1', () => {
      squatter.unref();
      callback?.(...args);
    });
  });
};
