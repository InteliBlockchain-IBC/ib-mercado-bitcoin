import * as http from 'node:http';
import * as https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';

export async function networkIsAvailable() {
  const server = http.createServer((request, response) => response.end('available'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await fetch(`http://127.0.0.1:${server.address().port}`, { headers: { connection: 'close' } });
    if (await result.text() !== 'available') throw new Error('test network unavailable');
  } finally { await new Promise(resolve => server.close(resolve)); }
}

export async function withoutNetwork(t, action) {
  const attempts = [];
  const trap = name => (...args) => { attempts.push(name); throw new Error(`Network attempted: ${name}`); };
  const mocks = [
    t.mock.method(globalThis, 'fetch', trap('fetch')),
    t.mock.method(http.default, 'request', trap('http.request')),
    t.mock.method(http.default, 'get', trap('http.get')),
    t.mock.method(https.default, 'request', trap('https.request')),
    t.mock.method(https.default, 'get', trap('https.get')),
    t.mock.method(net, 'connect', trap('net.connect')),
    t.mock.method(net, 'createConnection', trap('net.createConnection')),
    t.mock.method(net.Socket.prototype, 'connect', trap('Socket.connect')),
    t.mock.method(tls, 'connect', trap('tls.connect')),
  ];
  syncBuiltinESMExports();
  try { return { value: await action(), attempts }; }
  finally { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); }
}
