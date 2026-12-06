"use strict";

const purchaseAdvisor = (() => {
  const samples = 128;
  const drafts = 32;
  const sum = a => a.reduce((s,x) => s + x, 0);

  // Apply the exact *network* plan to a private copy. Stock reserved by
  // existing transfers has already been deducted in free_stock.
  function prepare(snapshot) {
    const active = snapshot.requests.filter(r => r.status !== "cancelled");
    const codes = [...new Set(active.flatMap(r => Object.keys(r.items)))].sort();
    const index = new Map(codes.map((code, i) => [code, i]));
    const warehouses = snapshot.warehouses ?? { "": snapshot };
    const names = Object.keys(warehouses).sort();
    const pairs = new Map(names.map((name, w) => [name, {w, materials: new Map()}]));
    const rows = [];
    function get(name, code) {
      const {w, materials} = pairs.get(name);
      if (!materials.has(code)) {
        const free = warehouses[name].free_stock;
        const row = {warehouse: name, material: code, w, m: index.get(code),
          local: Object.hasOwn(free, code) ? free[code] : 0, waiting: 0, now: 0n,
          demand: 0n, extra: 0, uses: 0};
        rows.push(row);
        materials.set(code, row);
      }
      return materials.get(code);
    }
    const kits = active.map(r => ({
      priority: r.priority,
      items: Object.keys(r.items).sort().map(code => {
        const row = get(r.warehouse ?? "", code);
        if (r.status === "waiting") row.waiting++;
        return {row, m: row.m, qty: r.items[code]};
      }),
    }));
    const free = codes.map(code => Object.hasOwn(snapshot.free_stock,code) ? snapshot.free_stock[code] : 0);
    let now = 0n, transfers = 0n;
    for (const p of planDelivery(snapshot, true)) {
      const row = get(p.warehouse, p.material);
      const own = Number(p.free < p.demand ? p.free : p.demand);
      row.local -= own;
      free[row.m] -= own + Number(p.incoming);
      for (const [src, qty] of p.sources) {
        const donor = pairs.get(src).materials.get(p.material);
        // Donors without active demand still contribute to the network free pool.
        if (donor) donor.local -= Number(qty);
      }
      row.now = p.order;
      now += p.order;
      transfers += p.incoming;
    }
    return {rows, kits, now, transfers, free, waiting: active.filter(r => r.status === "waiting").length};
  }

  function scenarios(kits, weights, count, horizon, seed) {
    const rng = demandModel.random(seed);
    const cdf = [];
    let prob = 0;
    for (const weight of weights) cdf.push(prob += weight);
    function draw() {
      const u = rng();
      let left = 0, right = cdf.length - 1;
      while (left < right) {
        const middle = (left + right) >>> 1;
        if (cdf[middle] > u) right = middle;
        else left = middle + 1;
      }
      return kits[left];
    }
    // Draw order acts as the future request number within the same priority.
    return Array.from({length: count}, () =>
      Array.from({length: horizon}, draw).sort((a,b) => a.priority - b.priority));
  }

  // Candidate generation only. Admission is always re-evaluated in priority
  // order, since a small purchase can also enable a large earlier request.
  function propose(batch, free, limit, cheapFirst) {
    const bought = free.map(() => 0);
    const left = free.slice();
    const pending = batch.slice();
    while (pending.length && limit > 0) {
      let index = -1, best = limit + 1;
      for (let i = 0; i < pending.length; i++) {
        let cost = 0;
        for (const {m, qty} of pending[i].items) {
          const short = Math.max(0, qty - left[m]);
          // Do not add integers beyond the precision of the stock schema.
          if (short >= best - cost || short > Number.MAX_SAFE_INTEGER - free[m] - bought[m]) {
            cost = best;
            break;
          }
          cost += short;
        }
        if (cost >= best) continue;
        index = i;
        best = cost;
        if (!cheapFirst || cost === 0) break;
      }
      if (index < 0) break;
      for (const {m, qty} of pending[index].items) {
        bought[m] += Math.max(0, qty - left[m]);
        left[m] = Math.max(0, left[m] - qty);
      }
      pending.splice(index, 1);
      limit -= best;
    }
    return bought;
  }

  // A single draft may never contain two mutually exclusive kits (horizon 1).
  // Also try stocks covering different quantiles of the pooled demand.
  function pooledOffers(batches, free, limit, candidates) {
    const missing = free.map(() => []);
    for (const batch of batches) {
      const left = free.slice();
      for (const kit of batch) {
        for (const {m, qty} of kit.items) {
          left[m] = Math.max(-limit - 1, left[m] - qty);
        }
      }
      left.forEach((q, m) => missing[m].push(Math.max(0, -q)));
    }
    for (const values of missing) values.sort((a,b) => a-b);
    for (let rank = 7; rank < batches.length; rank += 8) {
      const offer = missing.map(values => values[rank]);
      if (sum(offer) > limit || offer.some((q,m) => q > Number.MAX_SAFE_INTEGER - free[m])) break;
      candidates.set(offer.join(), offer);
    }
  }

  // As in reserve.allocate, a request fits only if every line fits globally.
  function simulate(batch, available, accepted) {
    let waiting = 0;
    for (const kit of batch) {
      if (kit.items.some(item => item.qty > available[item.m])) {
        waiting++;
        continue;
      }
      for (const {m, qty, row} of kit.items) {
        available[m] -= qty;
        if (accepted) accepted.set(row, (accepted.get(row) ?? 0) + qty);
      }
    }
    return waiting;
  }

  function choose(batches, candidates, free) {
    let best, before;
    for (const purchase of candidates) {
      const stock = free.map((value, i) => value + purchase[i]);
      const unused = purchase.slice();
      let waiting = 0;
      for (const batch of batches) {
        const left = stock.slice();
        waiting += simulate(batch, left);
        for (let i = 0; i < unused.length; i++) unused[i] = Math.min(unused[i], left[i]);
      }
      if (!best) before = waiting; // The first candidate buys nothing.
      // Units never consumed in any scenario cannot affect admission.
      const used = purchase.map((q, i) => q - unused[i]);
      const total = sum(used);
      if (!best || waiting < best.waiting || (waiting === best.waiting && total < best.total)) {
        best = {waiting, total, used};
      }
    }
    return {before, after: best.waiting, extra: best.total, bought: best.used};
  }

  // To minimize simulated transport, put unit k where it replaces a
  // transfer in the largest number of batches. Run in blocks of equal gain.
  function place(rows, batches, free, bought) {
    const stock = free.map((q,i) => q + bought[i]);
    const deficits = new Map();
    const waiting = [];
    for (const batch of batches) {
      for (const kit of batch) {
        for (const {row, qty} of kit.items) row.demand += BigInt(qty);
      }
      const accepted = new Map();
      waiting.push(simulate(batch, stock.slice(), accepted));
      for (const [row, units] of accepted) {
        const needed = Math.min(bought[row.m], units - row.local);
        if (needed <= 0) continue;
        if (!deficits.has(row)) deficits.set(row, []);
        deficits.get(row).push(needed);
      }
    }
    const blocks = [];
    for (const [row, sizes] of deficits) {
      sizes.sort((a,b) => a-b);
      row.uses = sizes.length;
      let previous = 0;
      for (let i = 0; i < sizes.length; i++) {
        if (sizes[i] > previous) {
          blocks.push({row, uses: sizes.length-i, qty: sizes[i]-previous});
          previous = sizes[i];
        }
      }
    }
    const pool = bought.slice();
    blocks.sort((a,b) => b.uses-a.uses || a.row.w-b.row.w);
    for (const {row, qty} of blocks) {
      const give = Math.min(pool[row.m], qty);
      row.extra += give;
      pool[row.m] -= give;
    }
    for (const row of rows) row.total = row.now + BigInt(row.extra);
    waiting.sort((a,b) => a - b);
    const tail = Math.floor(waiting.length * .1);
    const low = waiting[tail], high = waiting[waiting.length - 1 - tail];
    return {low, high, count: waiting.filter(v => v >= low && v <= high).length};
  }

  function plan(snapshot, horizon, limit, weights = demandFit.weights) {
    if (!Number.isInteger(horizon) || horizon < 1 || horizon > 50 ||
        !Number.isInteger(limit) || limit < 0 || limit > 1000) {
      throw new RangeError("Проверьте число заявок и лимит закупки.");
    }
    const {rows, kits, now, transfers, free, waiting} = prepare(snapshot);
    const result = {rows, now, transfers, waiting, active: kits.length, horizon, limit,
      extra: 0, before: null, after: null, candidates: 0};
    if (kits.length < 2) {
      for (const row of rows) row.total = row.now;
    } else {
      const baskets = kits.map(kit => [kit.items[0].row.w, ...kit.items.map(item => item.m)]);
      const p = demandModel.probabilities(demandModel.features(baskets), weights);
      const batches = scenarios(kits, p, samples, horizon, 817247);
      const empty = free.map(() => 0);
      const candidates = new Map([[empty.join(), empty]]);
      if (limit > 0) {
        pooledOffers(batches, free, limit, candidates);
        for (const draft of scenarios(kits, p, drafts, horizon, 393417)) {
          for (const cheapFirst of [false, true]) {
            const offer = propose(draft, free, limit, cheapFirst);
            candidates.set(offer.join(), offer);
          }
        }
      }
      const {bought, extra, before, after} = choose(batches, candidates.values(), free);
      const range = place(rows, batches, free, bought);
      Object.assign(result, {extra, before, after, range, candidates: candidates.size});
    }
    const descending = (a,b) => a < b ? 1 : a > b ? -1 : 0;
    rows.sort((a,b) => descending(a.total,b.total) || descending(a.demand,b.demand) || a.w-b.w || a.m-b.m);
    return result;
  }

  return {plan, samples};
})();
