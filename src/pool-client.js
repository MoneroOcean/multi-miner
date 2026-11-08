"use strict";

const net = require("net");
const tls = require("tls");
const { createJsonLineParser, formatProtocolLog, stringifyLine } = require("./json-lines");
const { normalizeTlsFingerprint, parsePoolAddress } = require("./config");

function poolAlgoName(config, algo) {
  if (algo !== "kawpow") return algo;
  return config.algo_perf.kawpow1 ? "kawpow1" : "kawpow";
}

function poolLoginParams(config, agent) {
  const algos = Array.from(new Set(Object.keys(config.algos).map((algo) => poolAlgoName(config, algo))));
  const algoPerf = {};
  for (const [algo, perf] of Object.entries(config.algo_perf)) {
    if (algo === "kawpow" && config.algo_perf.kawpow1) continue;
    algoPerf[algo] = perf;
  }
  return {
    login: config.user,
    pass: config.pass,
    agent,
    algo: algos,
    "algo-perf": algoPerf,
    "algo-min-time": config.algo_min_time,
    // MoneroOcean's object job dialect is negotiated independently of the legacy
    // login fields.  Multi-Miner cannot promise a final hash because its child
    // miner may only return the legacy share fields.
    extensions: ["mo-native"],
  };
}

function connectPool(options) {
  const config = options.config;
  const logger = options.logger;
  const poolNum = options.poolNum;
  const poolLabel = config.pools[poolNum];
  const parsed = parsePoolAddress(poolLabel);
  if (!parsed) {
    process.nextTick(() => options.onError(poolNum));
    return null;
  }

  let socket = null;
  let notified = false;
  let isPoolOk = false;
  let admitted = false;
  const failover = (reason) => {
    if (notified) return;
    notified = true;
    if (logger) logger.err(`Pool (${  poolLabel  }) ${  reason}`);
    if (socket) socket.destroy();
    options.onError(poolNum);
  };

  const configuredFingerprint = config.tls_fingerprint;
  const fingerprint = normalizeTlsFingerprint(configuredFingerprint);
  if (configuredFingerprint !== null && typeof configuredFingerprint !== "undefined" && !fingerprint) {
    process.nextTick(() => failover("has an invalid TLS certificate fingerprint"));
    return null;
  }
  if (fingerprint && !parsed.tls) {
    process.nextTick(() => failover("requires TLS when a certificate fingerprint is configured"));
    return null;
  }

  socket = parsed.tls
    ? tls.connect(parsed.port, parsed.host, { rejectUnauthorized: Boolean(config.tls_reject_unauthorized) })
    : net.connect(parsed.port, parsed.host);

  const parser = createJsonLineParser((json) => {
    if (options.debug && logger) logger.log(`Pool message: ${  formatProtocolLog(json)}`);
    if (!isPoolOk && (json.error === null || typeof json.error === "undefined")) {
      options.onOk(poolNum, socket);
      isPoolOk = true;
    }
    if (isPoolOk) {
      if (isKeepaliveReply(json)) {
        if (options.verbose && logger) logger.log("Keepalive reply received from the pool");
      } else {
        options.onMessage(json, socket);
      }
    } else if (logger) {
      logger.err(`Ignoring pool (${  poolLabel  }) message since pool has not confirmed login yet: ${  formatProtocolLog(json)}`);
    }
  }, (message, error) => {
    if (logger) logger.err(`Can't parse message from the pool (${  poolLabel  }, ${  Buffer.byteLength(message)  } bytes): ${  error.message}`);
  });

  socket.on("data", (msg) => {
    if (admitted && !notified) parser.push(msg);
  });
  // Drive failover/reconnect exactly once when the pool connection ends. The "end" path previously
  // only acted before login; a graceful post-login FIN (pool restart/maintenance/idle) merely logged,
  // so mm.js was never told, the dead socket stayed as currPoolSocket, and the miner was silently
  // orphaned (no jobs, no reconnect). Route "end" and "error" through one guard so they cannot
  // double-fire. Deliberately NOT "close": it also fires on mm.js's own destroy during a pool switch,
  // which must not trigger failover.
  socket.on("end", () => failover(isPoolOk ? "socket closed" : "socket closed before sending first job"));
  socket.on("error", () => failover("socket error"));
  socket.once(parsed.tls ? "secureConnect" : "connect", () => {
    if (notified || socket.destroyed) return;
    if (fingerprint && !matchesTlsFingerprint(socket, fingerprint)) {
      failover("TLS certificate fingerprint mismatch");
      return;
    }
    admitted = true;
    writePoolSocket(socket, {
      id: 1,
      jsonrpc: "2.0",
      method: "login",
      params: poolLoginParams(config, options.agent),
    }, logger, options.debug);
  });
  return socket;
}

function matchesTlsFingerprint(socket, expected) {
  const certificate = socket.getPeerCertificate();
  return Boolean(certificate && normalizeTlsFingerprint(certificate.fingerprint256) === expected);
}

function writePoolSocket(socket, message, logger, debug) {
  const line = typeof message === "string" ? message : stringifyLine(message);
  if (debug && logger) logger.log(`Multi-Miner message to pool: ${  formatProtocolLog(message)}`);
  socket.write(line);
}

function isKeepaliveReply(json) {
  return json.id === "mm" && json.error === null && json.result instanceof Object && json.result.status === "KEEPALIVED";
}

module.exports = {
  connectPool,
  poolLoginParams,
  writePoolSocket,
};
