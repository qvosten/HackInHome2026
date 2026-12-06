"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {purchaseAdvisor, demandFit, demandModel} = require("./load.cjs");
const {task, loss} = require("./train.cjs");
const {plan, samples} = purchaseAdvisor;
const req = (items, status = "waiting", warehouse = "", priority = 1) => ({items, status, warehouse, priority});

test("forecast uses all active demand, no cancelled requests or repeated free stock", () => {
  const s = {
    free_stock: {X:3}, requests:[req({X:4}),req({X:5}),req({Y:50},"cancelled")]
  };
  const original = structuredClone(s);
  const p = plan(s, 10, 0);
  assert.deepEqual(s, original);
  assert.equal(p.now, 6n);
  assert.equal(p.rows.length, 1);
  assert.equal(p.rows[0].local, 0);
  assert.equal(p.active, 2);
  assert.equal(p.before, 10*samples);
  assert.equal(p.after, p.before);
  assert.deepEqual(plan(s,10,0), p);
});

test("existing transfers are locked, donor keeps its share of the queue", () => {
  const s = {
    free_stock:{X:5,Y:0}, warehouses:{
      A:{free_stock:{X:2,Y:0}}, B:{stock:{X:13},free_stock:{X:3}}, C:{free_stock:{}}
    },
    requests:[req({X:6},"waiting","A"), req({X:1,Y:1},"waiting","B"),
      {...req({X:10},"reserved","C"),transfers:[{from:"B",to:"C",material:"X",quantity:10}]}]
  };
  const p = plan(s, 5, 1);
  assert.equal(p.now,3n); assert.equal(p.transfers,2n);
  assert.equal(p.extra,0); // cheapest future kit still needs X and Y
  assert.equal(p.rows.find(r=>r.warehouse==="A").now,2n);
  assert(p.rows.every(r=>r.local===0));
});

test("complementary items must form complete kits, ambiguous future can use pooled stock", () => {
  const kit = req({X:2,Y:1},"reserved");
  const s = {free_stock:{X:0,Y:0}, requests:[kit, kit]};
  assert.equal(plan(s,5,2).extra,0);
  const p = plan(s,5,7);
  assert.equal(p.extra,6);assert.equal(p.after,3*samples);
  assert.deepEqual(p.rows.map(r=>r.extra),[4,2]);
  const alternatives = {free_stock:{X:0,Y:0},requests:[req({X:1},"reserved"),req({Y:1},"reserved")]};
  assert.equal(plan(alternatives,1,2).after,0);
});

test("place a purchase where it avoids a transfer; material names are data", () => {
  const stock = n => ({["__proto__"]: n});
  const s = {free_stock:stock(2), warehouses:{B:{free_stock:stock(2)}, A:{free_stock:{}}},
    requests:[req(stock(1),"reserved","B"),req(stock(1),"reserved","A")]};
  const p = plan(s,3,1);
  assert.equal(p.extra,1);assert.equal(p.after,0);
  assert.equal(p.rows[0].warehouse,"A");
  assert.equal(p.rows[0].total,1n);
  assert(p.rows[0].uses>0);
});

test("large amounts, insufficient observations, limits and deleted codes", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const s = {free_stock:{}, requests:[req({X:max})]};
  assert.equal(plan(s,50,1000).after,null);
  s.requests.push(req({X:max}));
  const p = plan(s,50,1000);
  assert.equal(p.now,2n*BigInt(max));
  assert.equal(p.rows[0].demand,BigInt(max)*BigInt(samples*50));
  assert.equal(p.extra,0);
  assert.equal(p.after,50*samples);
  assert.equal(plan({requests:[],free_stock:{}},1,0).now,0n);
  for (const h of [0,-1,1.5,51,NaN]) assert.throws(()=>plan(s,h,0),RangeError);
  for (const b of [-1,2.1,1001,Infinity]) assert.throws(()=>plan(s,1,b),RangeError);
});

test("training gradient matches finite differences; weights affect the forecast", () => {
  const sample = task([[1,2,3],[1,2],[1,2],[2,4]],[[2,4],[1,3],[2,9]]);
  const w = demandFit.weights;
  const g = w.map(()=>0);
  loss(sample,w,g);
  for(let i=0;i<w.length;i++){
    const a=w.slice(), b=w.slice();
    a[i]+=1e-5; b[i]-=1e-5;
    assert(Math.abs(g[i]-(loss(sample,a)-loss(sample,b))/2e-5)<1e-6);
  }
  const probs = demandModel.probabilities(sample.x,w);
  assert(probs.every(v=>v>0 && v<1));
  assert(Math.abs(probs.reduce((s,x)=>s+x,0)-1)<1e-9);
  assert.notEqual(probs[0],.25);
});
