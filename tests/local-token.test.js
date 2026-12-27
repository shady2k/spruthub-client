const { once } = require('events');
const { WebSocketServer } = require('ws');
const { Sprut } = require('../src');

describe('local WebSocket token', () => {
  let server;
  let client;
  let requests;
  let handshakes;
  let hubs;
  let authError;

  beforeEach(async () => {
    requests = [];
    handshakes = [];
    hubs = [{ serial: 'SH-test' }];
    authError = null;
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    server.on('connection', (socket, request) => {
      handshakes.push({ protocol: socket.protocol, origin: request.headers.origin });
      socket.on('message', bytes => {
        const rpc = JSON.parse(bytes);
        requests.push(rpc);
        if (rpc.params.pending) return;
        const result = rpc.params.hub ? { hub: { list: { hubs } } } : { ok: true };
        socket.send(JSON.stringify(authError ? { id: rpc.id, error: authError } : { id: rpc.id, result }));
      });
    });
    await once(server, 'listening');
  });

  afterEach(async () => {
    if (client) await client.close();
    await new Promise(resolve => server.close(resolve));
    client = null;
  });

  function connect(options = {}) {
    client = new Sprut({
      wsUrl: `ws://127.0.0.1:${server.address().port}/spruthub`,
      token: 'fixture-token',
      reconnect: { baseMs: 10 },
      ...options
    });
    return client.connected();
  }

  test('negotiates json-rpc and discovers serial once for concurrent requests', async () => {
    await connect({ origin: 'http://spruthub.local' });
    expect(handshakes).toEqual([{ protocol: 'json-rpc', origin: 'http://spruthub.local' }]);
    await Promise.all([client.call({ first: {} }), client.call({ second: {} })]);
    expect(requests[0].params).toEqual({ hub: { list: {} } });
    expect(requests[0]).not.toHaveProperty('serial');
    expect(requests).toHaveLength(3);
    expect(requests.map(request => request.token)).toEqual(Array(3).fill('fixture-token'));
    expect(requests.slice(1).map(request => request.serial)).toEqual(['SH-test', 'SH-test']);
  });

  test('uses the configured serial and retains the token on reconnect without refreshing it', async () => {
    await connect({ serial: 'configured' });
    expect(handshakes[0].origin).toBeUndefined();
    await client.call({ first: {} });
    const reconnected = once(client, 'connected');
    for (const socket of server.clients) socket.terminate();
    await reconnected;
    authError = { code: -666003, message: 'Invalid token' };
    await expect(client.callMethod('hub.list')).resolves.toMatchObject({ isSuccess: false, ...authError });
    expect(requests.map(({ token, serial }) => [token, serial])).toEqual([
      ['fixture-token', 'configured'],
      ['fixture-token', 'configured']
    ]);
    expect(requests[1].params).toEqual({ hub: { list: {} } });
  });

  test('returns the original auth error during discovery and can retry discovery', async () => {
    await connect();
    authError = { code: -666003, message: 'Invalid token' };
    await expect(client.call({ first: {} })).resolves.toMatchObject({ error: authError });
    expect(requests.map(request => request.params)).toEqual([{ hub: { list: {} } }]);
    await expect(client.version()).resolves.toMatchObject({ isSuccess: false, ...authError });
    authError = null;
    hubs = [];
    await expect(client.call({ first: {} })).rejects.toThrow('hub.list returned no hub serial');
    hubs = [{ serial: 'SH-test' }];
    await expect(client.call({ first: {} })).resolves.toMatchObject({ result: { ok: true } });
  });

  test('close settles pending requests and releases socket listeners and timers', async () => {
    await connect({ serial: 'configured' });
    const socket = client.wsManager.wsClient;
    const pending = client.call({ pending: {} });
    const closing = client.close();
    expect(client.close()).toBe(closing);
    await expect(client.call({ pending: {} })).rejects.toThrow('Client closed');
    await expect(pending).resolves.toMatchObject({ error: { message: 'Connection closed' } });
    await closing;
    expect(socket.eventNames()).toEqual([]);
    expect(client.wsManager.wsClient).toBeNull();
    expect(client.wsManager.heartbeat).toBeNull();
    expect(client.wsManager.reconnectTimeout).toBeNull();
    expect(client.queue.timeouts.size).toBe(0);
  });

  test('close during reconnect cancels the timer and rejects waiters', async () => {
    await connect({ reconnect: { baseMs: 30000 } });
    const disconnected = once(client, 'disconnected');
    for (const socket of server.clients) socket.terminate();
    await disconnected;
    const waiting = expect(client.connected(30000)).rejects.toThrow('Client closed');
    expect(client.wsManager.reconnectTimeout).not.toBeNull();
    await client.close();
    await waiting;
    expect(client.wsManager.reconnectTimeout).toBeNull();
    expect(client.listenerCount('connected')).toBe(0);
    expect(client.listenerCount('closed')).toBe(0);
    expect(handshakes).toHaveLength(1);
  });
});
