// Hidden demand profiles used to draw independent samples of past and future
// requests. Model inputs never contain the profile itself.
function sampleNetwork(random) {
  const int = n => Math.floor(random() * n);
  const warehouses = 1 + int(4);
  const codes = 3 + int(7);
  const kits = Array.from({length: 3 + int(10)}, () => {
    const items = {};
    for (let i = 1 + int(4); i > 0; i--) items["M" + int(codes)] = 1 + int(4);
    return { items, warehouse: "W" + int(warehouses), priority: 1 + int(3) };
  });
  const skew = 1 + 2 * random();
  const draw = n => Array.from({length: n}, (_, i) => {
    const kit = kits[Math.floor(kits.length * random() ** skew)];
    return { ...kit, id: "R" + (i + 1) };
  });
  const history = draw(6 + int(35));
  const future = draw(10);
  const stocks = Object.fromEntries(Array.from({length: warehouses}, (_, w) => [
    "W" + w, Object.fromEntries(Array.from({length: codes}, (_, i) => ["M" + i, int(4)]))
  ]));
  return {history, future, stocks};
}

function baskets(requests) {
  return requests.map(r => [Number(r.warehouse.slice(1)),
    ...Object.keys(r.items).map(code => Number(code.slice(1))).sort((a,b) => a - b)]);
}

module.exports = {sampleNetwork, baskets};
