"use strict";

// A row is a destination index followed by sorted material indices.
// The learned weights are shared by all names and applied to whole requests.
const demandModel = (() => {
  function random(seed) {
    let x = seed >>> 0;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 4294967296;
    };
  }

  function features(baskets) {
    const locations = new Map();
    const kits = new Map();
    const codes = new Map();
    const increment = (counts, key) => counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const [w, ...items] of baskets) {
      increment(locations, w);
      increment(kits, [w, ...items].join());
      for (const code of items) increment(codes, w + "," + code);
    }
    // On large samples use less correction to the observed frequencies.
    const scale = 12 / (12 + baskets.length);
    return baskets.map(([w, ...items]) => [
      Math.log(locations.get(w)),
      Math.log(kits.get([w, ...items].join())),
      items.reduce((acc, code) => acc + Math.log(codes.get(w + "," + code)), 0) / items.length,
      Math.log(items.length),
    ].map(value => value * scale));
  }

  function probabilities(features, weights) {
    const scores = features.map(row => Math.exp(row.reduce((s, x, j) => s + weights[j] * x, 0)));
    const total = scores.reduce((a, b) => a + b, 0);
    return scores.map(score => score / total);
  }

  return { random, features, probabilities };
})();

if (typeof module !== "undefined") module.exports = demandModel;
