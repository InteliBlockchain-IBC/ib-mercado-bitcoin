import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';

// Intentionally load the SDK only after removing Node's native implementation.
// An isolated process prevents a test runner's earlier isows cache from bypassing ws.
globalThis.WebSocket = undefined;
const { createPublicClient, webSocket } = await import('viem');
const { sepolia } = await import('viem/chains');

async function server(context) {
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  context.after(async () => {
    for (const socket of ws.clients) socket.terminate();
    const closed = Promise.withResolvers();
    ws.close(() => http.close(() => closed.resolve()));
    await closed.promise;
  });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  return { ws, url: `ws://127.0.0.1:${address.port}` };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'synthetic websocket condition timed out');
    await setTimeout(10);
  }
}

test('actual viem ws 8.23.1 fallback performs a loopback handshake and RPC', async context => {
  const requireFromViem = createRequire(import.meta.resolve('viem'));
  assert.equal(JSON.parse(await readFile(requireFromViem.resolve('ws/package.json'), 'utf8')).version, '8.23.1');
  const { ws, url } = await server(context);
  const upgrades = [];
  ws.on('connection', (socket, request) => {
    upgrades.push(request.headers.upgrade);
    socket.on('message', raw => {
      const body = JSON.parse(raw.toString());
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0xaa36a7' }));
    });
  });
  const client = createPublicClient({ chain: sepolia, transport: webSocket(url, { retryCount: 0, keepAlive: false, reconnect: false }) });
  const rpc = await client.transport.getRpcClient();
  context.after(() => rpc.close());
  assert.ok(rpc.socket instanceof WebSocket);
  assert.equal(await client.getChainId(), 11155111);
  assert.deepEqual(upgrades, ['websocket']);
});

test('actual viem ws fallback reports RPC errors and malformed frames', async context => {
  const { ws, url } = await server(context);
  const receivedMethods = [];
  ws.on('connection', socket => socket.on('message', raw => {
    const body = JSON.parse(raw.toString());
    receivedMethods.push(body.method);
    if (body.method === 'eth_chainId') socket.send('synthetic invalid JSON');
    else socket.send(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'synthetic unsupported method' } }));
  }));
  const client = createPublicClient({ transport: webSocket(url, { retryCount: 0, timeout: 300, keepAlive: false, reconnect: false }) });
  const rpc = await client.transport.getRpcClient();
  context.after(() => rpc.close());
  assert.ok(rpc.socket instanceof WebSocket);
  await assert.rejects(client.request({ method: 'eth_blockNumber' }), error => {
    assert.equal(error.name, 'MethodNotFoundRpcError');
    assert.equal(error.code, -32601);
    assert.match(error.message, /synthetic unsupported method/);
    assert.equal(error.cause.name, 'RpcRequestError');
    assert.equal(error.cause.code, -32601);
    assert.deepEqual(error.cause.cause, { code: -32601, message: 'synthetic unsupported method' });
    return true;
  });
  assert.deepEqual(receivedMethods, ['eth_blockNumber']);
  // Pinned viem forwards JSON.parse failures as UnknownRpcError(cause: SyntaxError).
  // A missing/misrouted response that merely times out must not satisfy this assertion.
  await assert.rejects(client.getChainId(), error => {
    assert.equal(error.name, 'UnknownRpcError');
    assert.equal(error.code, -1);
    assert.ok(error.cause instanceof SyntaxError);
    assert.match(error.cause.message, /Unexpected token/);
    return true;
  });
  assert.deepEqual(receivedMethods, ['eth_blockNumber', 'eth_chainId']);
});

test('actual viem ws fallback reconnects and restores a subscription', async context => {
  const { ws, url } = await server(context);
  let connections = 0;
  ws.on('connection', socket => {
    const connection = ++connections;
    socket.on('message', raw => {
      const body = JSON.parse(raw.toString());
      if (body.method === 'eth_subscribe') {
        const subscription = `synthetic-${connection}`;
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: subscription }));
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription, result: { number: `0x${connection}` } } }));
      } else socket.send(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: true }));
    });
  });
  const client = createPublicClient({ transport: webSocket(url, { retryCount: 0, timeout: 1_000, keepAlive: false, reconnect: { delay: 10, attempts: 2 } }) });
  const rpc = await client.transport.getRpcClient();
  context.after(() => rpc.close());
  assert.ok(rpc.socket instanceof WebSocket);
  const notifications = [];
  const errors = [];
  const subscription = await client.transport.subscribe({ params: ['newHeads'], onData: data => notifications.push(data), onError: error => errors.push(error) });
  await waitFor(() => notifications.length === 1);
  for (const socket of ws.clients) socket.close(1012, 'synthetic reconnect');
  await waitFor(() => notifications.length === 2);
  assert.equal(connections, 2);
  assert.equal(subscription.subscriptionId, 'synthetic-2');
  assert.ok(errors.length > 0);
  await subscription.unsubscribe();
  assert.equal(rpc.subscriptions.size, 0);
});
