// Remove hop-by-hop fields before crossing the native boundary. Input is immutable.
function stripHopByHop(headers = {}) {
  const hop = new Set(["connection", "proxy-connection", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "te", "trailer", "trailers", "transfer-encoding", "upgrade", "host", "content-length"]);
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "connection") {
      for (const token of String(value).split(",")) hop.add(token.trim().toLowerCase());
    }
  }
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hop.has(name.toLowerCase())));
}
// Repeated fields such as Set-Cookie arrive as arrays and need one line per value.
function serializeHeaders(headers) {
  return Object.entries(headers)
    .flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map((item) => `${name}: ${item}`))
    .join("\r\n");
}
module.exports = { stripHopByHop, serializeHeaders };
