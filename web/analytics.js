"use strict";

const analysisLabels = { reserved: "В резерве", waiting: "Ожидают", cancelled: "Отменены" };
const deliveryColumns = ["Склад", "Материал", "Потребность", "Свободно", "С других складов", "Заказать"];
const shareFormat = new Intl.NumberFormat("ru-RU", { style: "percent", maximumFractionDigits: 1 });

function summarizeRequests(requests) {
  const counts = { reserved: 0, waiting: 0, cancelled: 0 };
  const priorities = new Map();
  const shortages = new Map();
  const routes = new Map();
  let units = 0n;
  let positions = 0;

  for (const request of requests) {
    const { priority, status } = request;
    counts[status]++;
    if (!priorities.has(priority)) priorities.set(priority, { reserved: 0, waiting: 0, cancelled: 0 });
    priorities.get(priority)[status]++;
    if (status === "cancelled") continue;

    for (const quantity of Object.values(request.items)) {
      units += BigInt(quantity);
      positions++;
    }
    if (status === "waiting") {
      for (const [material, quantity] of Object.entries(request.deficit)) {
        if (quantity > 0) shortages.set(material, (shortages.get(material) ?? 0) + 1);
      }
    }
    if (status === "reserved") {
      for (const { from, to, material, quantity } of request.transfers ?? []) {
        const key = JSON.stringify([from, to, material]);
        if (!routes.has(key)) routes.set(key, { from, to, material, quantity: 0n });
        routes.get(key).quantity += BigInt(quantity);
      }
    }
  }
  return {
    counts, priorities, units, positions,
    shortages: [...shortages].sort(([a, first], [b, second]) => second - first || a.localeCompare(b, "ru")),
    routes: [...routes.values()],
  };
}

// Sums of individually valid item quantities can exceed Number.MAX_SAFE_INTEGER.
function formatAverage(total, count) {
  if (!count) return "—";
  const size = BigInt(count);
  const tenths = (BigInt(total) * 10n + size / 2n) / size;
  return number.format(tenths / 10n) + "," + String(tenths % 10n);
}

function planDelivery(snapshot, useTransfers) {
  const warehouses = snapshot.warehouses ?? { "": snapshot };
  const destinations = new Map();
  const shortfalls = [];

  // Go supplies the queue sorted by priority and request number. Consume local
  // stock in that order and remember each uncovered portion in the same queue.
  for (const request of snapshot.requests) {
    if (request.status !== "waiting") continue;
    const warehouse = request.warehouse ?? "";
    if (!destinations.has(warehouse)) destinations.set(warehouse, new Map());
    const materials = destinations.get(warehouse);
    const stock = warehouses[warehouse].free_stock;
    for (const [material, amount] of Object.entries(request.items)) {
      if (!materials.has(material)) {
        const free = Object.hasOwn(stock, material) ? BigInt(stock[material]) : 0n;
        materials.set(material, { warehouse, material, free, demand: 0n, incoming: 0n, order: 0n, sources: new Map() });
      }
      const row = materials.get(material);
      row.demand += BigInt(amount);
      if (row.demand > row.free) {
        const uncovered = row.demand - row.free;
        if (useTransfers) shortfalls.push({ row, quantity: uncovered - row.order });
        row.order = uncovered;
      }
    }
  }

  if (shortfalls.length) distributeSurplus(warehouses, destinations, shortfalls);
  return [...destinations.values()].flatMap(materials => [...materials.values()]).sort((a, b) =>
    a.warehouse.localeCompare(b.warehouse, "ru") || a.material.localeCompare(b.material, "ru"));
}

function distributeSurplus(warehouses, destinations, shortfalls) {
  const donors = new Map();
  // Build stacks in reverse order so the first warehouse code is used first.
  for (const warehouse of Object.keys(warehouses).sort().reverse()) {
    const local = destinations.get(warehouse);
    for (const [material, free] of Object.entries(warehouses[warehouse].free_stock)) {
      const surplus = BigInt(free) - (local?.get(material)?.demand ?? 0n);
      if (surplus <= 0n) continue;
      if (!donors.has(material)) donors.set(material, []);
      donors.get(material).push({ warehouse, surplus });
    }
  }

  for (const { row, quantity } of shortfalls) {
    const sources = donors.get(row.material);
    let remaining = quantity;
    while (remaining > 0n && sources?.length) {
      const donor = sources[sources.length - 1];
      const moved = remaining < donor.surplus ? remaining : donor.surplus;
      row.sources.set(donor.warehouse, (row.sources.get(donor.warehouse) ?? 0n) + moved);
      row.incoming += moved;
      row.order -= moved;
      donor.surplus -= moved;
      remaining -= moved;
      if (donor.surplus === 0n) sources.pop();
    }
  }
}

function ringArc(start, end) {
  const point = fraction => {
    const angle = 2 * Math.PI * fraction;
    return (56 + 44 * Math.sin(angle)) + " " + (56 - 44 * Math.cos(angle));
  };
  // Two arcs also draw a full circle when all requests have the same status.
  const arc = " A44 44 0 0 1 ";
  return "M" + point(start) + arc + point((start + end) / 2) + arc + point(end);
}

function renderStatusChart(counts, total) {
  const segments = byId("analytics-segments");
  const legend = byId("analytics-legend");
  const tooltip = byId("analytics-tooltip");
  const chart = byId("status-chart");
  byId("analytics-total").textContent = number.format(total);
  segments.replaceChildren();
  legend.replaceChildren();

  function hideDetail() {
    tooltip.hidden = true;
    delete chart.dataset.highlight;
  }
  hideDetail();

  let offset = 0;
  for (const [status, count] of Object.entries(counts)) {
    const share = shareFormat.format(total ? count / total : 0);
    const label = analysisLabels[status];
    const ratio = number.format(count) + " из " + number.format(total);
    function showDetail() {
      tooltip.replaceChildren(el("span", label + " · "), el("strong", ratio), el("span", " (" + share + ")"));
      tooltip.hidden = false;
      chart.dataset.highlight = status;
    }

    const entry = el("li", "", status);
    entry.tabIndex = 0;
    entry.setAttribute("aria-label", label + " · " + ratio + " (" + share + ")");
    entry.append(el("span", label, "status-key"), el("strong", number.format(count)), el("span", share, "quiet"));
    entry.addEventListener("focus", showDetail);
    entry.addEventListener("blur", hideDetail);
    entry.addEventListener("pointerenter", showDetail);
    entry.addEventListener("pointerleave", hideDetail);
    entry.addEventListener("keydown", event => { if (event.key === "Escape") hideDetail(); });
    legend.append(entry);

    if (!count) continue;
    const segment = document.createElementNS("http://www.w3.org/2000/svg", "path");
    segment.setAttribute("class", status);
    segment.setAttribute("d", ringArc(offset / total, (offset + count) / total));
    segment.addEventListener("pointerenter", showDetail);
    segment.addEventListener("pointerleave", hideDetail);
    segments.append(segment);
    offset += count;
  }
}

function priorityRow([priority, counts]) {
  const row = el("li");
  const bar = el("div", "", "priority-bar");
  bar.setAttribute("aria-hidden", "true");
  const legend = el("div", "", "priority-legend");
  for (const [status, count] of Object.entries(counts)) {
    const segment = el("span", "", status);
    segment.style.flexGrow = count;
    bar.append(segment);
    legend.append(el("span", analysisLabels[status] + " " + number.format(count), "status-key " + status));
  }
  row.append(el("h3", "Приоритет " + priority), bar, legend);
  return row;
}

function shortageRow([material, count], maxCount) {
  const row = el("li", "", "analysis-pair");
  const bar = el("span", "", "frequency-bar");
  bar.style.width = (count / maxCount * 100) + "%";
  row.append(el("strong", material), el("span", number.format(count)), bar);
  return row;
}

function routeRow({ from, to, material, quantity }) {
  const row = el("li", "", "analysis-pair");
  row.append(el("strong", material), el("span", number.format(quantity) + " ед."),
    el("span", from + " → " + to, "quiet"));
  return row;
}

function deliveryValues(row) {
  return [row.warehouse || "Основной склад", row.material, row.demand, row.free, row.incoming, row.order];
}

function deliveryRow(item) {
  const row = el("tr");
  const cells = deliveryValues(item).map((value, index) => {
    const cell = el("td", typeof value === "bigint" ? number.format(value) : value);
    cell.dataset.label = deliveryColumns[index];
    return cell;
  });
  if (item.order > 0n) cells[5].className = "to-order";
  if (item.sources.size) {
    const sources = el("ul", "", "delivery-sources");
    for (const [from, quantity] of item.sources) {
      sources.append(el("li", "из " + from + " · " + number.format(quantity)));
    }
    cells[4].append(sources);
  }
  row.append(...cells);
  return row;
}

function csvCell(value) {
  if (typeof value === "bigint") return String(value);
  // Warehouse and material codes are untrusted text, even in a spreadsheet.
  const text = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

function downloadPlan(rows, useTransfers) {
  const lines = [[...deliveryColumns, "Откуда перевезти"].map(csvCell).join(";")];
  for (const row of rows) {
    const sources = [...row.sources].map(([from, quantity]) => from + " × " + quantity).join(", ");
    lines.push([...deliveryValues(row), sources].map(csvCell).join(";"));
  }
  downloadCSV(lines, useTransfers ? "purchase-plan-transfers.csv" : "purchase-plan-direct.csv");
}

function downloadCSV(lines, filename) {
  const content = new Blob(["\uFEFF", lines.join("\r\n"), "\r\n"], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(content);
  const link = el("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function createAnalytics() {
  const warehouse = byId("analytics-warehouse");
  const transfers = byId("delivery-transfers");
  let summary;
  let plan = [];
  const shortagePages = createPagination("shortage-pages", 5, renderShortages);
  const routePages = createPagination("route-pages", 5, renderRoutes);
  const deliveryPages = createPagination("delivery-pages", 10, renderDeliveryRows);
  byId("delivery-columns").replaceChildren(...deliveryColumns.map(label => {
    const header = el("th", label);
    header.scope = "col";
    return header;
  }));

  function renderShortages() {
    const visible = shortagePages.visibleItems(summary.shortages);
    byId("shortage-empty").hidden = visible.length > 0;
    byId("shortage-rows").replaceChildren(...visible.map(entry => shortageRow(entry, summary.shortages[0][1])));
  }

  function renderRoutes() {
    const visible = routePages.visibleItems(summary.routes);
    byId("route-empty").hidden = visible.length > 0;
    byId("route-rows").replaceChildren(...visible.map(routeRow));
  }

  function renderDeliveryRows() {
    byId("delivery-rows").replaceChildren(...deliveryPages.visibleItems(plan).map(deliveryRow));
  }

  function matchesWarehouse(row) {
    return !warehouse.value || warehouse.value === row.warehouse;
  }

  function renderDelivery() {
    // Filtering before allocation would let another destination's supply be reused.
    plan = planDelivery(state, transfers.checked).filter(matchesWarehouse);
    byId("delivery-total").textContent = number.format(plan.reduce((total, row) => total + row.order, 0n));
    byId("delivery-table").hidden = plan.length === 0;
    byId("delivery-download").disabled = plan.length === 0;
    byId("delivery-empty").hidden = plan.length > 0;
    byId("delivery-note").hidden = !transfers.checked || plan.length === 0;
    renderDeliveryRows();
  }

  function renderAnalytics() {
    byId("analytics-empty").hidden = Boolean(state);
    byId("analytics-content").hidden = !state;
    if (!state) return;
    const requests = state.requests.filter(matchesWarehouse);
    summary = summarizeRequests(requests);
    const active = summary.counts.reserved + summary.counts.waiting;
    renderStatusChart(summary.counts, requests.length);
    const units = byId("analytics-units");
    units.textContent = formatAverage(summary.units, active);
    units.classList.toggle("large-value", units.textContent.length > 7);
    byId("analytics-positions").textContent = formatAverage(summary.positions, active);
    byId("composition-scope").textContent = active
      ? "По заявкам в резерве и в ожидании"
      : (requests.length ? "Все заявки отменены." : "Нет заявок.");
    byId("analytics-priorities").replaceChildren(...[...summary.priorities].map(priorityRow));
    byId("priority-empty").hidden = requests.length > 0;
    renderShortages();
    renderRoutes();
    renderDelivery();
  }

  function resetPages() {
    deliveryPages.reset();
    shortagePages.reset();
    routePages.reset();
  }
  warehouse.addEventListener("change", () => {
    resetPages();
    renderAnalytics();
  });
  byId("delivery-scenario").addEventListener("change", () => {
    deliveryPages.reset();
    renderDelivery();
  });
  byId("delivery-download").addEventListener("click", () => downloadPlan(plan, transfers.checked));

  return {
    render: renderAnalytics,
    reset(locations) {
      setOptions(warehouse, "Все склады", locations);
      byId("analytics-filter").hidden = locations.length === 0;
      byId("route-panel").hidden = locations.length < 2;
      byId("delivery-scenario").hidden = locations.length < 2;
      transfers.checked = false;
      byId("delivery-direct").checked = true;
      resetPages();
    },
  };
}
