const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const html = fs.readFileSync(path.join(__dirname, "..", "material-reserve-offline.html"), "utf8");

let downloadURL;
class Element {
  constructor(tag = "") {
    this.tag = tag;
    this.value = "";
    this.dataset = {};
    this.classList = { toggle() {} };
    this.style = { removeProperty() {}, setProperty() {} };
    this.listeners = {};
    this.children = [];
    this.attrs = {};
  }
  setAttribute(name, value) { this.attrs[name] = value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(event, callback) { this.listeners[event] = callback; }
  get rows() { return this.children; }
  focus() {}
  scrollIntoView() {}
  showModal() { this.open = true; }
  querySelector(selector) {
    for (const child of this.children) {
      if (selector === child.tag || (selector.startsWith("button[") && child.tag === "button" && child.attrs["aria-pressed"] === "true")) return child;
      const match = child.querySelector?.(selector);
      if (match) return match;
    }
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(child.tag === selector ? [child] : []),
      ...(child.querySelectorAll?.(selector) ?? []),
    ]);
  }
  click() {
    if (this.download) downloadURL = this.href;
    this.listeners.click?.({ preventDefault() {} });
  }
}
const elements = new Map();
globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
globalThis.document = {
  addEventListener() {},
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  },
  createElement(tag) { return new Element(tag); },
  createElementNS(namespace, tag) { return new Element(tag); },
  createTextNode(text) { return { textContent: text }; },
};
globalThis.matchMedia = () => ({ matches: false });
const get = (id) => document.getElementById(id);
const harnessButtons = ["", "reserved", "waiting", "cancelled"].map(status => {
  const button = new Element("button");
  button.dataset.status = status;
  return button;
});
get("status-filters").append(...harnessButtons);
for (const [, source] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
  vm.runInThisContext(source);
}

const settle = async () => {
  while (vm.runInThisContext("busy")) await new Promise(setImmediate);
};
const rows = () => get("requests").children.map(row => row.children[0].children[0].textContent);
function enter(id, value, event = "change") {
  get(id).value = value;
  get(id).listeners[event]();
}
function chooseMaterial(code, checked = true) {
  const label = get("material-filter-options").children.find(option => option.children[1].textContent === code);
  const checkbox = label.children[0];
  checkbox.checked = checked;
  checkbox.listeners.change();
}
async function upload(name, content) {
  get("file").files = [Object.assign(new Blob([content]), { name })];
  get("file").listeners.change();
  await settle();
}
function fixture(name) {
  return fs.readFileSync(path.join(__dirname, "..", name));
}

async function checkDelivery() {
  function planRows() {
    return get("delivery-rows").rows.map(row => row.children.map(cell => cell.textContent));
  }
  function selectTransfers() {
    get("delivery-transfers").checked = true;
    get("delivery-scenario").listeners.change();
  }

  get("nav-analytics").click();
  // Y keeps the request at Б waiting, so its one unit of X is still needed locally.
  await upload("local-first.json", JSON.stringify({
    warehouses: { А: { X: 2, Y: 0 }, Б: { X: 3 } },
    requests: [
      { id: "R1", warehouse: "А", priority: 1, items: { X: 6 } },
      { id: "R2", warehouse: "Б", priority: 2, items: { X: 1, Y: 1 } },
    ],
  }));
  const original = vm.runInThisContext("JSON.stringify(state)");
  assert.equal(get("analytics-units").textContent, "4,0");
  assert.equal(get("analytics-positions").textContent, "1,5");
  enter("analytics-warehouse", "А");
  assert.deepEqual(planRows(), [["А", "X", "6", "2", "0", "4"]]);
  selectTransfers();
  assert.deepEqual(planRows(), [["А", "X", "6", "2", "2", "2"]]);
  get("delivery-download").click();
  const csv = await (await fetch(downloadURL)).text();
  assert.match(csv, /"А";"X";6;2;2;2;"Б × 2"/);
  assert.equal(vm.runInThisContext("JSON.stringify(state)"), original);

  // Two waiting requests share the same free stock. Their individual deficits sum to 3.
  await upload("shared-stock.json", JSON.stringify({
    stock: { X: 3 },
    requests: [
      { id: "R1", priority: 1, items: { X: 4 } },
      { id: "R2", priority: 2, items: { X: 5 } },
    ],
  }));
  assert.equal(get("delivery-scenario").hidden, true);
  assert.deepEqual(planRows(), [["Основной склад", "X", "9", "3", "0", "6"]]);
  assert.equal(get("shortage-rows").children[0].children[1].textContent, "2");

  // R20 takes the local stock first. R2 gets donor stock before R10, even
  // though R10 shares a destination with the higher-priority R20.
  await upload("shared-donor.json", JSON.stringify({
    warehouses: { A: { X: 2 }, B: { Y: 0 }, D: { X: 4 } },
    requests: [
      { id: "R10", warehouse: "A", priority: 2, items: { X: 3, Y: 1 } },
      { id: "R2", warehouse: "B", priority: 2, items: { X: 3, Y: 1 } },
      { id: "R20", warehouse: "A", priority: 1, items: { X: 2, Y: 1 } },
    ],
  }));
  selectTransfers();
  assert.deepEqual(planRows().filter(row => row[1] === "X"), [
    ["A", "X", "5", "2", "1", "2"],
    ["B", "X", "3", "0", "3", "0"],
  ]);
  enter("analytics-warehouse", "D");
  assert.equal(get("analytics-total").textContent, "0");
  assert.equal(get("analytics-legend").children.length, 3);
  assert.equal(get("analytics-units").textContent, "—");
  assert.equal(get("delivery-download").disabled, true);

  await upload("one-request.json", JSON.stringify({
    stock: { A: 4, B: 1 },
    requests: [{ id: "R1", priority: 1, items: { A: 4, B: 1 } }],
  }));
  assert.equal(get("analytics-units").textContent, "5,0");
  assert.equal(get("analytics-positions").textContent, "2,0");
  get("nav-requests").click();
  get("cancel").click();
  get("confirmation").returnValue = "cancel";
  get("confirmation").listeners.close();
  await settle();
  get("nav-analytics").click();
  assert.deepEqual(get("analytics-legend").children.map(row => row.children[1].textContent), ["0", "0", "1"]);
  assert.equal(get("analytics-units").textContent, "—");
  assert.equal(get("analytics-positions").textContent, "—");
}

(async () => {
  await settle();
  assert.equal(get("workspace").hidden, true);
  assert.equal(get("export").hidden, true);
  assert.equal(get("replace-upload").hidden, true);
  await upload("demo.json", fixture("demo.json"));
  assert.equal(get("data-title").textContent, "demo.json");
  assert.equal(get("upload").hidden, true);
  assert.equal(get("replace-upload").hidden, false);
  assert.deepEqual(rows(), ["R103", "R101", "R102", "R104"]);
  assert.equal(get("detail-title").textContent, "Заявка R102");
  enter("request-search", "r10", "input");
  chooseMaterial("ADAPTER");
  harnessButtons[1].click();
  assert.deepEqual(rows(), ["R103", "R104"]);
  assert.equal(get("filter-count").textContent, "Найдено 2 из 4");
  chooseMaterial("ONT");
  assert.deepEqual(rows(), ["R103"]);
  chooseMaterial("ONT", false);
  assert.deepEqual(rows(), ["R103", "R104"]);
  enter("request-search", "absent", "input");
  assert.equal(get("queue-empty").hidden, false);
  get("empty-reset").click();
  assert.equal(get("queue-empty").hidden, true);
  assert.equal(rows().length, 4);
  await upload("invalid.json", '{"stock":{"ONT":-4},"requests":[]}');
  assert.equal(get("import-error").hidden, false);
  assert.equal(get("data-title").textContent, "demo.json");
  assert.equal(rows().length, 4);
  get("nav-history").click();
  assert.equal(get("history-view").hidden, false);
  assert.equal(get("workspace").hidden, true);
  const [failed, successful] = get("history-rows").rows;
  assert.equal(failed.children[0].textContent, "invalid.json");
  assert.equal(failed.children[2].children[0].textContent, "Отклонён");
  assert.match(failed.children[4].textContent, /неотрицательным/);
  assert.equal(successful.children[0].textContent, "demo.json");
  assert.equal(successful.children[3].textContent, "4");
  get("nav-analytics").click();
  assert.equal(get("history-view").hidden, true);
  assert.equal(get("analytics-view").hidden, false);
  assert.equal(get("analytics-total").textContent, "4");
  assert.equal(get("analytics-units").textContent, "5,0");
  assert.equal(get("analytics-positions").textContent, "2,3");
  assert.deepEqual(get("analytics-legend").children.map(row => row.children[1].textContent), ["3", "1", "0"]);
  get("nav-requests").click();

  await upload("demo-warehouses.json", fixture("examples/demo-warehouses.json"));
  assert.equal(get("import-error").hidden, true);
  assert.equal(get("data-description").textContent, "3 склада");
  assert.deepEqual(get("filter-warehouse").children.map(option => option.value), ["", "MAIN", "NORTH", "SOUTH"]);
  enter("filter-warehouse", "SOUTH");
  assert.deepEqual(rows(), ["R104"]);
  get("reset-filters").click();
  get("nav-materials").click();
  assert.equal(get("requests-view").hidden, true);
  assert.equal(get("materials-view").hidden, false);
  enter("stock-location", "NORTH");
  assert.deepEqual(get("stock").children[1].children.map(c=>c.textContent), ["CORD", "1", "3"]);
  get("nav-requests").click();
  assert.equal(get("requests-view").hidden, false);
  assert.equal(get("materials-view").hidden, true);
  get("requests").children[1].click();
  assert.equal(get("detail-title").textContent, "Заявка R101");
  assert.deepEqual(get("transfer-items").children.map(row => row.children.map(cell => cell.textContent)),
    [["NORTH", "MAIN", "CORD", "2"], ["NORTH", "MAIN", "ONT", "3"]]);
  get("cancel").click();
  assert.equal(get("confirm-transfers").hidden, false);
  assert.match(get("confirm-description").textContent, /R101/);
  get("confirmation").returnValue = "cancel";
  get("confirmation").listeners.close();
  await settle();
  assert.match(get("feedback").textContent, /R102/);
  harnessButtons[3].click();
  assert.deepEqual(rows(), ["R101"]);
  get("export").click();
  await settle();
  assert.ok(downloadURL);
  const output = await (await fetch(downloadURL)).json();
  assert.equal(output.requests.length, 4);
  assert.equal(output.warehouses.SOUTH.ONT, 1);
  get("nav-analytics").click();
  assert.deepEqual(get("analytics-legend").children.map(row => row.children[1].textContent), ["3", "0", "1"]);
  assert.equal(get("analytics-positions").textContent, "2,3");
  assert.equal(get("delivery-empty").hidden, false);
  get("nav-requests").click();

  const codes = (table) => get(table).rows.map(row => row.children[0].textContent);
  const materialCodes = [..."ABCDEFGHIJKLM"];
  const stock = Object.fromEntries(materialCodes.map(code => [code, 10]));
  const items = Object.fromEntries(materialCodes.slice(0, 11).map(code => [code, 1]));
  const firstMaterialPage = materialCodes.slice(0, 10);
  const requests = Array.from({ length: 10 }, (_, index) => ({ id: "R" + (index + 1), priority: 1, items }));
  await upload("pages.json", JSON.stringify({ stock, requests }));

  assert.equal(rows().length, 9);
  assert.deepEqual(codes("detail-items"), firstMaterialPage);
  assert.deepEqual(codes("stock"), materialCodes.slice(0, 12));
  for (const table of ["queue", "detail", "stock"]) {
    assert.equal(get(table + "-pages").hidden, false);
    assert.equal(get(table + "-pages-status").textContent, "Страница 1 из 2");
    assert.equal(get(table + "-pages-prev").disabled, true);
  }
  get("detail-pages-numbers").children[1].click();
  get("stock-pages-numbers").children[1].click();
  assert.deepEqual(codes("detail-items"), ["K"]);
  assert.deepEqual(codes("stock"), ["M"]);
  get("queue-pages-numbers").children[1].click();
  assert.deepEqual(rows(), ["R10"]);
  assert.equal(get("queue-pages-numbers").children[1].attrs["aria-current"], "page");
  assert.equal(get("queue-pages-next").disabled, true);
  assert.equal(get("detail-title").textContent, "Заявка R10");
  assert.deepEqual(codes("detail-items"), firstMaterialPage);
  assert.deepEqual(codes("stock"), ["M"]);
  get("queue-pages-prev").click();
  assert.equal(rows().length, 9);
  get("queue-pages-next").click();
  enter("request-search", "R1", "input");
  assert.deepEqual(rows(), ["R1", "R10"]);
  assert.equal(get("queue-pages").hidden, true);
  enter("stock-search", "A", "input");
  assert.deepEqual(codes("stock"), ["A"]);
  assert.equal(get("stock-pages").hidden, true);
  get("export").click();
  await settle();
  const pagedOutput = await (await fetch(downloadURL)).json();
  assert.equal(pagedOutput.requests.length, 10);
  assert.deepEqual(Object.keys(pagedOutput.free_stock), Object.keys(stock));
  await upload("demo.json", fixture("demo.json"));
  get("nav-materials").click();
  const cord = get("stock-editor-rows").rows.find(row => row.children[0].textContent === "CORD");
  const input = cord.children[1].children[0];
  input.value = "0.99999999999999999";
  input.listeners.input();
  get("stock-save").click();
  await settle();
  assert.equal(get("stock-edit-error").hidden, false);
  assert.equal(vm.runInThisContext("state.stock.CORD"), 6);
  cord.children[2].children[0].click();
  assert.deepEqual(codes("stock"), ["ADAPTER", "CORD", "ONT"]);
  get("nav-requests").click();
  assert.equal(get("stock-confirmation").open, true);
  get("stock-confirmation").returnValue = "save";
  get("stock-confirmation").listeners.close();
  await settle();
  assert.deepEqual(codes("stock"), ["ADAPTER", "ONT"]);
  assert.equal(get("requests-view").hidden, false);
  get("export").click();
  await settle();
  const editedOutput = await (await fetch(downloadURL)).json();
  assert.equal(Object.hasOwn(editedOutput.free_stock, "CORD"), false);
  assert.deepEqual(editedOutput.requests.find(item => item.id === "R103").shortages, { CORD: 2 });

  // Compare downloaded files directly with both official examples.
  async function checkDownload(name) {
    get("export").click();
    await settle();
    const got = await (await fetch(downloadURL)).json();
    assert.deepEqual(got, JSON.parse(fixture("testdata/export/" + name + ".json")));
    assert.deepEqual(rows(), ["R103", "R101", "R102", "R104"]);
  }
  await upload("demo.json", fixture("demo.json"));
  await checkDownload("expected_before_cancel");
  get("requests").rows[1].click();
  get("cancel").click();
  get("confirmation").returnValue = "cancel";
  get("confirmation").listeners.close();
  await settle();
  await checkDownload("expected_after_cancel_R101");

  const saved = vm.runInThisContext("JSON.stringify(state)");
  await upload("duplicates.json", '{"stock":{"X":-1,"X":5},"requests":[]}');
  assert.equal(get("import-error").hidden, false);
  assert.equal(get("import-error-path").textContent, "$.stock.X");
  assert.equal(vm.runInThisContext("JSON.stringify(state)"), saved);

  const optimizedFile = "07-warehouse-optimization.json";
  await upload(optimizedFile, fixture("testdata/import/valid/" + optimizedFile));
  get("requests").rows[0].click();
  assert.deepEqual(get("transfer-items").rows.map(row => row.children.map(cell => cell.textContent)),
    [["BETA", "SITE", "A", "2"]]);
  get("requests").rows[1].click();
  assert.equal(get("transfer-plan").hidden, true);
  await checkDelivery();
  await upload("demo-ai.json", fixture("examples/demo-ai.json"));
  get("nav-advisor").click();
  const original = vm.runInThisContext("JSON.stringify(state)");
  assert.equal(get("advisor-view").hidden, false);
  assert.equal(get("analytics-view").hidden, true);
  assert.equal(get("advisor-now").textContent, "6");
  assert.equal(get("advisor-total").textContent, "26");
  assert.equal(get("advisor-before").textContent, "9,0");
  assert.equal(get("advisor-after").textContent, "2,5");
  enter("advisor-warehouse", "Север");
  get("advisor-download").click();
  const advice = await (await fetch(downloadURL)).text();
  assert.match(advice, /"Север";"Терминал ONT";"[^"]+";3;4;7;/);
  assert.doesNotMatch(advice, /"Юг"/);
  enter("advisor-limit", "0", "input");
  assert.equal(get("advisor-extra").textContent, "0");
  assert.equal(get("advisor-after").textContent, "9,0");
  enter("advisor-limit", "-1", "input");
  assert.equal(get("advisor-content").hidden, true);
  assert.equal(vm.runInThisContext("JSON.stringify(state)"), original);
  console.log("Section navigation, imports, pagination, filters, transfers, cancellation, analytics, AI advice, CSV and full export passed.");
})().catch(err => { console.error(err); process.exitCode = 1; });
