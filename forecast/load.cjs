// Run the same scripts as the browser without bringing in a DOM.
const fs = require("node:fs");
const path = require("node:path");
const scripts = ["analytics", "demand", "demand-fit", "advisor"]
  .map(name => fs.readFileSync(path.join(__dirname, "../web", name + ".js"), "utf8"));
module.exports = new Function("module",
  scripts.join("\n") + "\nreturn {demandModel, demandFit, purchaseAdvisor, planDelivery};")();
