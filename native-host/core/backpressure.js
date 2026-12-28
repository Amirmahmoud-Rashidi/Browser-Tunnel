// core/backpressure.js — pauses a response while its client sink is full.

// Adds a drain listener only on the transition to paused, so each pause adds one.
function applyBackpressure(sink, flow, accepted) {
  if (accepted || !flow) return;
  if (flow.pause()) sink.once("drain", flow.resume);
}

module.exports = { applyBackpressure };
