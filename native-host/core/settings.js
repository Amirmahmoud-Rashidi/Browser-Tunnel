"use strict";

const DEFAULT_TIMEOUTS = Object.freeze({
  queue: 45000,
  normalHeaders: 45000,
  normalFirst: 45000,
  normalIdle: 45000,
  streamHeaders: 180000,
  streamFirst: 180000,
  streamIdle: 90000,
  directIdle: 60000,
  relayFallback: 60000,
  relayGrace: 15000,
  wsHandshake: 45000,
  wsIdle: 120000,
  backpressure: 120000,
  cookieCapture: 500,
  hostControl: 5000,
  reconnect: 2000,
  listenRetry: 500,
  sniff: 10000,
  keepAlive: 60000,
  alarm: 60000,
});

function validTimeouts(value) {
  return value && typeof value === "object" &&
    Object.keys(value).length === Object.keys(DEFAULT_TIMEOUTS).length &&
    Object.keys(DEFAULT_TIMEOUTS).every((key) =>
      Number.isInteger(value[key]) && value[key] >= (key === "alarm" ? 30000 : 100) &&
      value[key] <= 3600000);
}

module.exports = { DEFAULT_TIMEOUTS, validTimeouts };
