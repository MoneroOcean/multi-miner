"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { X509Certificate } = require("crypto");
const { describe, it } = require("node:test");

const net = require("net");
const tls = require("tls");
const { createJsonLineParser, stringifyLine } = require("../src/json-lines");
const { connectPool, poolLoginParams } = require("../src/pool-client");

// Public, self-signed localhost fixture only; never use this key for a real service.
const TEST_CERT = fs.readFileSync(path.join(__dirname, "fixtures", "tls-test-cert.pem"));
const TEST_KEY = fs.readFileSync(path.join(__dirname, "fixtures", "tls-test-key.pem"));
const TEST_FINGERPRINT = new X509Certificate(TEST_CERT).fingerprint256;

describe("pool client", () => {
  it("advertises newly measured raw KawPow performance as kawpow1", () => {
    const params = poolLoginParams({
      user: "wallet",
      pass: "x",
      algo_min_time: 60,
      algos: { kawpow: "miner", "rx/0": "miner" },
      algo_perf: { kawpow1: 20882200, "rx/0": 1000 },
    }, "multi-miner/test");

    assert.deepEqual(params.algo, ["kawpow1", "rx/0"]);
    assert.equal(params["algo-perf"].kawpow1, 20882200);
    assert.equal("kawpow" in params["algo-perf"], false);
    assert.deepEqual(params.extensions, ["mo-native"]);
  });

  it("preserves legacy saved KawPow performance and capability names", () => {
    const params = poolLoginParams({
      user: "wallet",
      pass: "x",
      algo_min_time: 60,
      algos: { kawpow: "miner" },
      algo_perf: { kawpow: 0.01 },
    }, "multi-miner/test");

    assert.deepEqual(params.algo, ["kawpow"]);
    assert.equal(params["algo-perf"].kawpow, 0.01);
    assert.equal("kawpow1" in params["algo-perf"], false);
    assert.deepEqual(params.extensions, ["mo-native"]);
  });

  it("fails over exactly once when the pool gracefully closes after login", async () => {
    const server = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write(`${JSON.stringify({ id: 1, jsonrpc: "2.0", result: { status: "OK" }, error: null })  }\n`);
        socket.end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    let okCount = 0;
    let errCount = 0;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("onError was not called: no failover on graceful post-login FIN")), 3000);
        connectPool({
          agent: "multi-miner/test",
          config: { pools: [`127.0.0.1:${  port}`], user: "wallet", pass: "x", algo_min_time: 60, algos: { "rx/0": "miner" }, algo_perf: { "rx/0": 1000 } },
          debug: false,
          logger: null,
          poolNum: 0,
          verbose: false,
          onOk: () => { okCount += 1; },
          onMessage: () => {},
          onError: () => {
            errCount += 1;
            setTimeout(() => { clearTimeout(timer); resolve(); }, 50).unref();
          },
        });
      });
      assert.equal(okCount, 1, "login confirmed once");
      assert.equal(errCount, 1, "failover fired exactly once");
    } finally {
      server.close();
    }
  });

  it("accepts the historical self-signed TLS mode and sends login after handshake", async () => {
    const pool = await createTlsPool();
    try {
      const result = await connectTlsPool(pool, tlsConfig(pool.port));
      assert.equal(result.ok, true);
      assert.equal(pool.logins.length, 1);
      assert.equal(pool.logins[0].params.login, "wallet-secret");
      assert.equal(pool.logins[0].params.pass, "pass-secret");
    } finally {
      await pool.close();
    }
  });

  it("accepts a matching leaf-certificate pin for a self-signed certificate", async () => {
    const pool = await createTlsPool();
    try {
      const result = await connectTlsPool(pool, tlsConfig(pool.port, {
        tls_fingerprint: TEST_FINGERPRINT,
      }));
      assert.equal(result.ok, true);
      assert.equal(pool.logins.length, 1);
    } finally {
      await pool.close();
    }
  });

  it("rejects a wrong pin before sending login credentials and fails over once", async () => {
    const pool = await createTlsPool();
    try {
      const result = await connectTlsPool(pool, tlsConfig(pool.port, {
        tls_fingerprint: "00".repeat(32),
      }));
      assert.equal(result.ok, false);
      assert.equal(result.errors, 1);
      assert.equal(pool.logins.length, 0, "wallet credentials must not be sent for a pin mismatch");
    } finally {
      await pool.close();
    }
  });

  it("keeps explicit CA verification enabled even when the leaf pin matches", async () => {
    const pool = await createTlsPool();
    try {
      const result = await connectTlsPool(pool, tlsConfig(pool.port, {
        tls_fingerprint: TEST_FINGERPRINT,
        tls_reject_unauthorized: true,
      }));
      assert.equal(result.ok, false);
      assert.equal(result.errors, 1);
      assert.equal(pool.logins.length, 0);
    } finally {
      await pool.close();
    }
  });

  it("rejects a pin on a plaintext pool before opening a socket", async () => {
    let connections = 0;
    const server = net.createServer(() => { connections += 1; });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const result = await connectTlsPool({ port: server.address().port }, tlsConfig(server.address().port, {
        tls_fingerprint: TEST_FINGERPRINT,
      }, false));
      assert.equal(result.ok, false);
      assert.equal(result.errors, 1);
      assert.equal(connections, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("rejects malformed pins before creating a network connection", async () => {
    const result = await connectTlsPool({ port: 1 }, {
      ...tlsConfig(1),
      pools: ["127.0.0.1:ssl1"],
      tls_fingerprint: "AA:BB:not-a-fingerprint",
    });
    assert.equal(result.ok, false);
    assert.equal(result.errors, 1);
  });

  it("ignores TLS data until the handshake is admitted and after failover", (t) => {
    const socket = new MockTlsSocket();
    const events = connectMockTlsPool(t, socket);

    socket.emit("data", stringifyLine({ id: 1, result: { status: "early" }, error: null }));
    assert.deepEqual(events, { errors: 0, messages: 0, ok: 0 });
    assert.equal(socket.writes.length, 0);

    socket.emit("secureConnect");
    assert.equal(socket.writes.length, 1, "login is sent only after pin verification");
    socket.emit("data", stringifyLine({ id: 1, result: { status: "OK" }, error: null }));
    assert.deepEqual(events, { errors: 0, messages: 1, ok: 1 });

    socket.emit("end");
    socket.emit("data", stringifyLine({ id: 2, result: { status: "stale" }, error: null }));
    assert.deepEqual(events, { errors: 1, messages: 1, ok: 1 });
  });

  it("does not let a stale secureConnect event log in after a socket error", (t) => {
    const socket = new MockTlsSocket();
    const events = connectMockTlsPool(t, socket);

    socket.emit("error", new Error("fixture handshake error"));
    socket.emit("secureConnect");
    socket.emit("data", stringifyLine({ id: 1, result: { status: "stale" }, error: null }));
    assert.deepEqual(events, { errors: 1, messages: 0, ok: 0 });
    assert.equal(socket.writes.length, 0);
    assert.equal(socket.destroyed, true);
  });
});

function tlsConfig(port, overrides, useTls) {
  return {
    pools: [`127.0.0.1:${  useTls === false ? port : `ssl${  port}`}`],
    user: "wallet-secret",
    pass: "pass-secret",
    algo_min_time: 60,
    algos: { "rx/0": "miner" },
    algo_perf: { "rx/0": 1000 },
    tls_reject_unauthorized: false,
    tls_fingerprint: null,
    ...(overrides || {}),
  };
}

async function createTlsPool() {
  const logins = [];
  const sockets = new Set();
  const server = tls.createServer({ cert: TEST_CERT, key: TEST_KEY }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const parser = createJsonLineParser((json) => {
      logins.push(json);
      socket.write(stringifyLine({ id: json.id, jsonrpc: "2.0", result: { status: "OK" }, error: null }));
    });
    socket.on("data", (chunk) => parser.push(chunk));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    logins,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function connectTlsPool(pool, config) {
  return new Promise((resolve) => {
    let ok = false;
    let errors = 0;
    let settled = false;
    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setTimeout(() => resolve({ ok, errors, timedOut }), 50);
    };
    const timer = setTimeout(() => finish(true), 2000);
    connectPool({
      agent: "multi-miner/tls-test",
      config,
      debug: false,
      logger: null,
      onError: () => { errors += 1; finish(false); },
      onMessage: () => {},
      onOk: () => { ok = true; finish(false); },
      poolNum: 0,
      verbose: false,
    });
  });
}

function connectMockTlsPool(testContext, socket) {
  const events = { errors: 0, messages: 0, ok: 0 };
  testContext.mock.method(tls, "connect", () => socket);
  connectPool({
    agent: "multi-miner/tls-test",
    config: tlsConfig(443, { tls_fingerprint: TEST_FINGERPRINT }),
    debug: false,
    logger: null,
    onError: () => { events.errors += 1; },
    onMessage: () => { events.messages += 1; },
    onOk: () => { events.ok += 1; },
    poolNum: 0,
    verbose: false,
  });
  return events;
}

class MockTlsSocket extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.writes = [];
  }

  getPeerCertificate() { return { fingerprint256: TEST_FINGERPRINT }; }
  write(message) { this.writes.push(message); return true; }
  destroy() { this.destroyed = true; return this; }
}
