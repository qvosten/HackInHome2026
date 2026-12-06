// Independent synthetic holdout. All comparisons use the same stock, priority
// policy, purchase cap and unseen requests. Scenario evaluation is not a KPI
// measured in production.
"use strict";
const {sampleNetwork, baskets} = require("./synthetic.cjs");
const {task, loss} = require("./train.cjs");
const {demandFit, demandModel, purchaseAdvisor} = require("./load.cjs");
const rng = demandModel.random(637229);
const count = 400;
const horizon = 10;
const limit = 20;

// Start right after serving history, as assumed in the UI.
function snapshot(history, stocks) {
  const free_stock = {};
  const warehouses = {};
  for (const [w, stock] of Object.entries(stocks)) {
    warehouses[w] = {free_stock: stock};
    for (const [m, v] of Object.entries(stock)) free_stock[m] = (free_stock[m] ?? 0) + v;
  }
  const requests = history.map(r => ({ ...r, status:"reserved" })).sort((a,b) => a.priority-b.priority);
  return {requests, warehouses, free_stock};
}

function remaining(free, future, rows = []) {
  const stock = {...free};
  for (const r of rows) stock[r.material] += r.extra;
  let waiting = 0;
  for (const r of [...future].sort((a,b) => a.priority - b.priority)) {
    const entries = Object.entries(r.items);
    if (entries.every(([m,q]) => stock[m] >= q)) {
      for (const [m,q] of entries) stock[m] -= q;
    } else waiting++;
  }
  return waiting;
}

let before = 0;
const scores = [
  {name:"Observed frequency", weights:[0,0,0,0], mse:0, waiting:0, units:0, predicted:0},
  {name:"Learned frequency", weights:demandFit.weights, mse:0, waiting:0, units:0, predicted:0}
];
for (let i = 0; i < count; i++) {
  const {history, future, stocks} = sampleNetwork(rng);
  const current = snapshot(history, stocks);
  const example = task(baskets(history), baskets(future));
  before += remaining(current.free_stock, future);
  for (const score of scores) {
    score.mse += loss(example, score.weights);
    const plan = purchaseAdvisor.plan(current, horizon, limit, score.weights);
    score.units += plan.extra;
    score.predicted += plan.after / purchaseAdvisor.samples;
    score.waiting += remaining(current.free_stock, future, plan.rows);
  }
}
console.log({count, horizon, limit, withoutPurchase: before/count});
for (const s of scores) {
  console.log({model:s.name, rmse:Math.sqrt(s.mse/count),
    meanUnits:s.units/count, predictedWaiting:s.predicted/count, actualWaiting:s.waiting/count});
}
