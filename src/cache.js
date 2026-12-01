// Kleiner TTL-Cache mit Single-Flight: parallele Anfragen auf denselben Schlüssel
// teilen sich eine laufende Berechnung, und frische Ergebnisse werden kurz wiederverwendet.
const entries = new Map();

async function cached(key, ttlMs, producer) {
  const now = Date.now();
  const entry = entries.get(key);
  if (entry) {
    if (entry.promise) return entry.promise;
    if (now - entry.at < ttlMs) return entry.value;
  }
  const promise = Promise.resolve()
    .then(producer)
    .then(
      (value) => {
        entries.set(key, { value, at: Date.now() });
        return value;
      },
      (err) => {
        // Fehler werden nicht gecacht
        entries.delete(key);
        throw err;
      }
    );
  entries.set(key, { promise, at: now });
  return promise;
}

function invalidate(key) {
  if (key === undefined) entries.clear();
  else entries.delete(key);
}

module.exports = { cached, invalidate };
