"use strict";

const byId = (id) => document.getElementById(id);
const ui = Object.fromEntries([
  "upload", "replace-upload", "file", "feedback", "import-error",
  "intro", "file-actions", "export", "data-source", "data-title", "data-description", "workspace",
  "nav-requests", "nav-materials", "nav-analytics", "nav-history", "requests-view", "materials-view",
  "analytics-view", "nav-advisor", "advisor-view", "history-view", "history-empty", "history-table", "history-rows",
  "edit-warehouse-label", "edit-warehouse", "material-add", "material-code", "material-quantity",
  "stock-editor", "stock-editor-rows", "stock-draft-status", "stock-edit-error", "stock-save", "stock-confirmation",
  "file-drop-overlay",
  "queue-scroll", "requests", "stock", "stock-description", "detail-panel", "detail-title", "detail-context",
  "detail-status", "detail-note", "detail-available",
  "detail-short-header", "detail-items", "cancel-panel", "cancel", "confirmation",
  "confirm-description", "confirm-transfers", "status-filters", "request-search",
  "material-filter", "material-filter-toggle", "material-filter-summary", "material-filter-clear", "material-filter-options",
  "filter-warehouse-label", "filter-warehouse", "filter-count",
  "reset-filters", "queue-empty", "queue-empty-text", "empty-reset", "stock-location-label",
  "stock-location", "stock-search", "stock-scroll", "stock-empty",
  "transfer-plan", "transfer-items", "open-palette", "palette-dialog",
  "palette-options",
  "import-error-message", "import-error-details", "import-error-position", "import-error-field", "import-error-path",
  "storage-warning",
].map((id) => [id, byId(id)]));

const statuses = {
  reserved: "В резерве",
  waiting: "Ожидает",
  cancelled: "Отменена",
};

const number = new Intl.NumberFormat("ru-RU");
const historyTime = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "medium" });
const historyKey = "material-reserve.import-history";
const importHistory = readImportHistory();
const sections = ["requests", "materials", "analytics", "advisor", "history"];
const warehouseCount = new Intl.PluralRules("ru-RU");
const statusButtons = Array.from(ui["status-filters"].querySelectorAll("button"));
const paletteOptions = Array.from(ui["palette-options"].querySelectorAll("input"));
const palettePreference = "material-reserve.palette";
let state = null;
let activeSection = "requests";
let selectedId = null;
let selectedStatus = "";
const selectedMaterials = new Set();
let busy = false;
const stockDraft = new Map();
let afterStockConfirmation;

const queuePages = createPagination("queue-pages", 9, renderQueue);
const detailPages = createPagination("detail-pages", 10, renderDetail);
const stockPages = createPagination("stock-pages", 12, renderStock);
const editorPages = createPagination("editor-pages", 10, renderStockEditor);
const analytics = createAnalytics();
const advisor = createAdvisorView();

function createPagination(id, pageSize, renderPage) {
  const navigation = byId(id);
  const previous = byId(id + "-prev");
  const next = byId(id + "-next");
  const numbers = byId(id + "-numbers");
  const status = byId(id + "-status");
  let page = 0;

  function changePage(button, otherButton, offset) {
    if (button.disabled) return;
    const hadFocus = document.activeElement === button;
    page += offset;
    renderPage();
    if (hadFocus && button.disabled) otherButton.focus({ preventScroll: true });
  }

  previous.addEventListener("click", () => changePage(previous, next, -1));
  next.addEventListener("click", () => changePage(next, previous, 1));

  function renderNumbers(lastPage) {
    const buttons = [];
    let previousIndex = -1;
    for (let index = 0; index <= lastPage; index += 1) {
      if (lastPage > 6 && index > 0 && index < lastPage && Math.abs(page - index) > 1) continue;
      if (index > previousIndex + 1) {
        const ellipsis = el("span", "…", "page-gap");
        ellipsis.setAttribute("aria-hidden", "true");
        buttons.push(ellipsis);
      }
      const label = number.format(index + 1);
      const button = el("button", label, "button secondary page-button");
      button.type = "button";
      button.setAttribute("aria-label", "Страница " + label);
      if (index === page) button.setAttribute("aria-current", "page");
      button.addEventListener("click", () => {
        if (page === index) return;
        const hadFocus = document.activeElement === button;
        page = index;
        renderPage();
        if (hadFocus) numbers.querySelector('[aria-current="page"]').focus({ preventScroll: true });
      });
      buttons.push(button);
      previousIndex = index;
    }
    numbers.replaceChildren(...buttons);
  }

  return {
    reset() {
      page = 0;
    },
    reveal(index) { page = Math.floor(index / pageSize); },
    visibleItems(items) {
      const lastPage = Math.max(0, Math.ceil(items.length / pageSize) - 1);
      page = Math.min(page, lastPage);
      navigation.hidden = lastPage === 0;
      previous.disabled = page === 0;
      next.disabled = page === lastPage;
      const label = `Страница ${number.format(page + 1)} из ${number.format(lastPage + 1)}`;
      if (status.textContent !== label) {
        status.textContent = label;
        renderNumbers(lastPage);
      }
      return items.slice(page * pageSize, (page + 1) * pageSize);
    },
  };
}

function restorePalette() {
  let saved;
  try {
    saved = localStorage.getItem(palettePreference);
  } catch {
    return;
  }
  const choice = paletteOptions.find((option) => option.value === saved);
  if (choice) {
    choice.checked = true;
    document.documentElement.dataset.palette = choice.value;
  }
}

for (const choice of paletteOptions) {
  choice.addEventListener("change", () => {
    document.documentElement.dataset.palette = choice.value;
    try {
      localStorage.setItem(palettePreference, choice.value);
    } catch {
      // The palette still applies when browser storage is unavailable.
    }
  });
}
ui["open-palette"].addEventListener("click", () => {
  ui["palette-dialog"].showModal();
  paletteOptions.find((choice) => choice.checked)?.focus({ preventScroll: true });
});
ui["palette-dialog"].addEventListener("close", () => {
  ui["open-palette"].focus({ preventScroll: true });
});
restorePalette();

function el(tag, value = "", className = "") {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

function readImportHistory() {
  try {
    const saved = JSON.parse(localStorage.getItem(historyKey));
    if (Array.isArray(saved)) {
      return saved.filter((entry) => typeof entry?.name === "string"
        && Number.isFinite(Date.parse(entry.time))
        && (typeof entry.error === "string" || Number.isInteger(entry.requests)));
    }
  } catch {
    // History remains available in memory if storage is disabled.
  }
  return [];
}

function recordImport(entry) {
  importHistory.unshift(entry);
  try {
    localStorage.setItem(historyKey, JSON.stringify(importHistory));
  } catch {
    // Do not interrupt the import when browser storage is unavailable.
  }
  if (activeSection === "history") renderHistory();
}

function renderHistory() {
  ui["history-empty"].hidden = importHistory.length > 0;
  ui["history-table"].hidden = importHistory.length === 0;
  ui["history-rows"].replaceChildren(...importHistory.map((entry) => {
    const row = el("tr");
    const status = el("td");
    const rejected = typeof entry.error === "string";
    status.append(el("span", rejected ? "Отклонён" : "Обработан", "pill " + (rejected ? "waiting" : "reserved")));
    const time = el("time", historyTime.format(new Date(entry.time)));
    time.dateTime = entry.time;
    const timestamp = el("td");
    timestamp.append(time);
    row.append(el("td", entry.name), timestamp, status, el("td", rejected ? "—" : number.format(entry.requests)),
      el("td", entry.error ?? "—", "quiet"));
    return row;
  }));
}

function statusPill(status) {
  return el("span", statuses[status], "pill " + status);
}

function quantities(values) {
  return Object.entries(values).map(([code, quantity]) => [code, number.format(quantity)]);
}

function notify(target, message, error = false) {
  target.hidden = !message;
  target.textContent = message;
  if (target === ui.feedback) {
    target.classList.toggle("error", error);
    target.setAttribute("role", error ? "alert" : "status");
  }
}

function showImportError(error) {
  const location = error?.location ?? error?.cause?.location;
  const path = location?.path;
  ui["import-error-details"].open = false;
  ui["import-error-position"].textContent = location?.line
    ? `Строка ${location.line}, столбец ${location.column}${location.parent ? " (место для добавления поля)" : ""}.`
    : "Ошибка относится к загрузке целиком.";
  ui["import-error-field"].hidden = !path;
  ui["import-error-path"].textContent = path ?? "";
  ui["import-error"].hidden = !error;
  ui["import-error-message"].textContent = error?.message ?? "";
}

let revision;

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (revision && path !== "state") headers.set("X-Reserve-Revision", revision);
  let response;
  try {
    response = await fetch("/api/" + path, { ...options, headers });
  } catch {
    throw new Error("Сервер недоступен. Проверьте, что приложение запущено.");
  }
  const payload = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(payload.error || "Действие не выполнено."), { location: payload.location });
  }
  revision = response.headers.get("X-Reserve-Revision");
  return payload;
}

async function run(action, errorTarget = ui.feedback) {
  if (busy) return;
  const previousFocus = document.activeElement;
  busy = true;
  ui["stock-editor"].inert = true;
  const controls = [ui.upload, ui["replace-upload"], ui.cancel, ui.export];
  for (const control of controls) control.disabled = true;
  if (errorTarget === ui["import-error"]) showImportError();
  try {
    await action();
  } catch (error) {
    if (errorTarget === ui["import-error"]) showImportError(error);
    else notify(errorTarget, error.message, true);
  } finally {
    busy = false;
    ui["stock-editor"].inert = false;
    for (const control of controls) control.disabled = false;
    if (document.activeElement === document.body && previousFocus?.isConnected) {
      if (previousFocus === ui.upload && ui.upload.hidden) ui["data-source"].focus({ preventScroll: true });
      else if (!previousFocus.closest("[hidden]")) previousFocus.focus();
    }
  }
}

function setOptions(select, placeholder, values) {
  select.replaceChildren(new Option(placeholder, ""), ...values.map((value) => new Option(value, value)));
  select.value = "";
}

function showDataset(loaded, name) {
  state = loaded;
  selectedId = null;
  detailPages.reset();
  stockPages.reset();
  editorPages.reset();
  stockDraft.clear();
  notify(ui["stock-edit-error"], "");
  const hasData = Boolean(loaded);
  const locations = Object.keys(loaded?.warehouses ?? {}).sort();
  ui["data-source"].classList.toggle("loaded", hasData);
  ui["data-title"].textContent = hasData ? name : "Загрузите файл с заявками";
  ui["data-description"].textContent = hasData
    ? formatWarehouseCount(locations.length || 1)
    : "Выберите JSON с заявками и остатками. Резервы рассчитаются автоматически.";
  setOptions(ui["filter-warehouse"], "Все склады", locations);
  setOptions(ui["stock-location"], "Все склады", locations);
  analytics.reset(locations);
  advisor.reset(locations);
  ui["edit-warehouse"].replaceChildren(...locations.map((location) => new Option(location, location)));
  ui["edit-warehouse"].value = locations[0] ?? "";
  ui["edit-warehouse-label"].hidden = locations.length === 0;
  ui["material-code"].value = "";
  ui["material-quantity"].value = "";
  ui["stock-search"].value = "";
  ui["filter-warehouse-label"].hidden = locations.length === 0;
  ui["stock-location-label"].hidden = locations.length === 0;
  clearFilters();
  renderMaterialOptions();
  render();
  showImportError();
  notify(ui.feedback, "");
}

function formatWarehouseCount(count) {
  const forms = { one: "склад", few: "склада", many: "складов", other: "склада" };
  return number.format(count) + " " + forms[warehouseCount.select(count)];
}

function clearFilters() {
  queuePages.reset();
  selectedStatus = "";
  ui["request-search"].value = "";
  clearMaterialFilters();
  ui["material-filter"].open = false;
  ui["filter-warehouse"].value = "";
}

function updateMaterialFilterSummary() {
  const count = selectedMaterials.size;
  const summary = count === 1 ? selectedMaterials.values().next().value
    : count > 1 ? "Выбрано: " + number.format(count) : "Все материалы";
  ui["material-filter-summary"].textContent = summary;
  ui["material-filter-clear"].disabled = count === 0;
}

function clearMaterialFilters() {
  selectedMaterials.clear();
  for (const option of ui["material-filter-options"].querySelectorAll("input")) option.checked = false;
  updateMaterialFilterSummary();
}

function renderMaterialOptions() {
  const codes = new Set(Object.keys(state?.stock ?? {}));
  for (const request of state?.requests ?? []) {
    for (const code of Object.keys(request.items)) codes.add(code);
  }
  for (const code of selectedMaterials) {
    if (!codes.has(code)) selectedMaterials.delete(code);
  }
  ui["material-filter-options"].replaceChildren(...[...codes].sort().map((code) => {
    const option = el("label", "", "material-choice");
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.checked = selectedMaterials.has(code);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selectedMaterials.add(code);
      else selectedMaterials.delete(code);
      updateMaterialFilterSummary();
      applyQueueFilters();
    });
    option.append(checkbox, el("span", code));
    return option;
  }));
  updateMaterialFilterSummary();
}

function render() {
  ui["file-actions"].hidden = !state;
  ui.upload.hidden = Boolean(state);
  ui["replace-upload"].hidden = !state;
  ui.export.hidden = !state;
  syncSections();
  if (!state) return;
  const counts = { reserved: 0, waiting: 0, cancelled: 0 };
  for (const request of state.requests) counts[request.status] += 1;
  byId("count-all").textContent = number.format(state.requests.length);
  for (const [status, count] of Object.entries(counts)) {
    byId("count-" + status).textContent = number.format(count);
  }
  renderQueue();
  renderStock();
  renderStockEditor();
}

function renderQueue() {
  const search = ui["request-search"].value.trim().toLowerCase();
  const materials = [...selectedMaterials];
  const warehouse = ui["filter-warehouse"].value;
  const filtered = Boolean(selectedStatus || search || materials.length || warehouse);
  const requests = state.requests.filter((request) =>
    (!selectedStatus || request.status === selectedStatus)
    && (!search || request.id.toLowerCase().includes(search))
    && materials.every((code) => Object.hasOwn(request.items, code))
    && (!warehouse || request.warehouse === warehouse),
  );
  for (const button of statusButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.status === selectedStatus));
  }
  const visibleRequests = queuePages.visibleItems(requests);
  if (!visibleRequests.some((request) => request.id === selectedId)) {
    selectedId = visibleRequests.find((request) => request.status === "waiting")?.id
      ?? visibleRequests[0]?.id ?? null;
    detailPages.reset();
  }
  ui["filter-count"].textContent = "Найдено " + number.format(requests.length)
    + " из " + number.format(state.requests.length);
  ui["reset-filters"].disabled = !filtered;
  ui["queue-scroll"].hidden = requests.length === 0;
  ui["queue-empty"].hidden = requests.length > 0;
  ui["queue-empty-text"].textContent = filtered ? "Заявки по этим фильтрам не найдены." : "В наборе нет заявок.";
  ui["empty-reset"].hidden = !filtered;
  renderRequests(visibleRequests);
  renderDetail();
}

function renderRequests(requests) {
  const rows = requests.map((request) => {
    const row = el("tr");
    row.dataset.selected = String(request.id === selectedId);
    const label = el("button", request.id, "row-link");
    label.type = "button";
    label.setAttribute("aria-controls", "detail");
    label.setAttribute("aria-pressed", String(request.id === selectedId));
    row.addEventListener("click", () => select(request.id));

    const idCell = el("td");
    idCell.append(label);
    const metadata = el("small", "", request.warehouse ? "queue-meta" : "queue-meta compact-only");
    if (request.warehouse) metadata.append(document.createTextNode(request.warehouse));
    metadata.append(el("span", (request.warehouse ? " · " : "") + "Приоритет " + request.priority, "compact-priority"));
    idCell.append(metadata);

    const shortages = quantities(request.deficit);
    const shortagePreview = shortages.slice(0, 2).map(([code, count]) => code + " × " + count);
    const remaining = shortages.length - shortagePreview.length;
    if (remaining > 0) shortagePreview.push("ещё " + number.format(remaining));
    const shortageText = shortagePreview.join(", ");
    const status = el("td");
    status.append(statusPill(request.status));
    if (shortageText) status.append(el("small", shortageText, "compact-deficit deficit"));
    row.append(idCell, el("td", request.priority, "wide-column"), status,
      el("td", shortageText || "—", "wide-column " + (shortageText ? "deficit" : "quiet")));
    return row;
  });
  ui.requests.replaceChildren(...rows);
}

function select(id) {
  if (id !== selectedId) detailPages.reset();
  selectedId = id;
  for (const row of ui.requests.rows) {
    const button = row.querySelector("button");
    const selected = button.textContent === id;
    row.dataset.selected = String(selected);
    button.setAttribute("aria-pressed", String(selected));
  }
  renderDetail();
  if (matchMedia("(max-width: 1080px)").matches) {
    const title = ui["detail-title"];
    title.scrollIntoView({ block: "start" });
    title.focus({ preventScroll: true });
  }
}

function renderStock() {
  const location = ui["stock-location"].value;
  const search = ui["stock-search"].value.trim().toLowerCase();
  const stock = location ? state.warehouses[location] : state;
  ui["stock-description"].textContent = !location && state.warehouses
    ? "Свободно для новых резервов на всех складах"
    : "Свободно для новых резервов";
  const materials = quantities(stock.free_stock).filter(([code]) => code.toLowerCase().includes(search));
  const rows = stockPages.visibleItems(materials).map(([code, free]) => {
    const row = el("tr");
    row.append(el("td", code), el("td", free, "number"), el("td", number.format(stock.stock[code]), "quiet"));
    return row;
  });
  ui.stock.replaceChildren(...rows);
  ui["stock-scroll"].hidden = rows.length === 0;
  const emptyMessage = search
    ? "Материалы по этому запросу не найдены."
    : "На складе нет материалов.";
  notify(ui["stock-empty"], rows.length ? "" : emptyMessage);
}

function materialStock(warehouse) {
  return state.warehouses?.[warehouse]?.stock ?? state.stock;
}

function stageStock(warehouse, code, quantity) {
  const stock = materialStock(warehouse);
  const original = Object.hasOwn(stock, code) ? String(stock[code]) : null;
  const key = JSON.stringify([warehouse, code]);
  if (quantity === original) stockDraft.delete(key);
  else stockDraft.set(key, { warehouse, code, quantity });
  updateStockDraftStatus();
}

function updateStockDraftStatus() {
  ui["stock-save"].disabled = stockDraft.size === 0;
  ui["stock-draft-status"].textContent = stockDraft.size ? "Есть несохранённые изменения" : "";
}

function renderStockEditor() {
  const warehouse = ui["edit-warehouse"].value;
  const entries = new Map(Object.entries(materialStock(warehouse)));
  for (const edit of stockDraft.values()) {
    if (edit.warehouse !== warehouse) continue;
    if (edit.quantity === null) entries.delete(edit.code);
    else entries.set(edit.code, edit.quantity);
  }
  const rows = editorPages.visibleItems([...entries].sort(([a], [b]) => a.localeCompare(b, "ru"))).map(([code, amount]) => {
    const row = el("tr");
    const quantity = el("input");
    quantity.type = "number";
    quantity.min = "0";
    quantity.max = String(Number.MAX_SAFE_INTEGER);
    quantity.step = "1";
    quantity.value = String(amount);
    quantity.setAttribute("aria-label", "Количество " + code);
    quantity.addEventListener("input", () => stageStock(warehouse, code, quantity.value));
    const remove = el("button", "Убрать", "button danger");
    remove.type = "button";
    remove.setAttribute("aria-label", "Убрать " + code);
    remove.addEventListener("click", () => {
      stageStock(warehouse, code, null);
      renderStockEditor();
    });
    const valueCell = el("td");
    const actionCell = el("td");
    valueCell.append(quantity);
    actionCell.append(remove);
    row.append(el("td", code), valueCell, actionCell);
    return row;
  });
  ui["stock-editor-rows"].replaceChildren(...rows);
  updateStockDraftStatus();
}

async function saveStock(afterSave) {
  let saved = false;
  notify(ui["stock-edit-error"], "");
  await run(async () => {
    const edits = [...stockDraft.values()].map((edit) => {
      if (edit.quantity === null) return edit;
      const quantity = Number(edit.quantity);
      if (!/^[0-9]+$/.test(edit.quantity) || !Number.isSafeInteger(quantity)) {
        throw new Error(`Укажите целое неотрицательное количество для материала «${edit.code}».`);
      }
      return { ...edit, quantity };
    });
    state = await api("stock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(edits),
    });
    stockDraft.clear();
    renderMaterialOptions();
    render();
    notify(ui.feedback, "Остатки обновлены. Резервы пересчитаны.");
    saved = true;
  }, ui["stock-edit-error"]);
  if (saved) afterSave?.();
}

function confirmStockDraft(action) {
  if (busy) return;
  if (stockDraft.size === 0) {
    action();
    return;
  }
  afterStockConfirmation = action;
  ui["stock-confirmation"].returnValue = "";
  ui["stock-confirmation"].showModal();
}

ui["material-add"].addEventListener("submit", (event) => {
  event.preventDefault();
  const code = ui["material-code"].value.trim();
  if (!code || busy) return;
  stageStock(ui["edit-warehouse"].value, code, ui["material-quantity"].value);
  ui["material-code"].value = "";
  ui["material-quantity"].value = "";
  renderStockEditor();
});
ui["edit-warehouse"].addEventListener("change", () => {
  editorPages.reset();
  renderStockEditor();
});
ui["stock-save"].addEventListener("click", () => saveStock());
ui["stock-confirmation"].addEventListener("close", () => {
  const action = afterStockConfirmation;
  afterStockConfirmation = undefined;
  if (ui["stock-confirmation"].returnValue === "save") saveStock(action);
  if (ui["stock-confirmation"].returnValue === "discard") {
    stockDraft.clear();
    notify(ui["stock-edit-error"], "");
    renderStockEditor();
    action?.();
  }
});
ui.export.addEventListener("click", () => confirmStockDraft(() => run(async () => {
  const result = await api("export");
  const content = JSON.stringify(result, null, 2) + "\n";
  const url = URL.createObjectURL(new Blob([content], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "reserve-result.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
})));

function renderDetail() {
  const request = state.requests.find((item) => item.id === selectedId);
  ui["detail-panel"].hidden = !request;
  if (!request) return;
  ui["detail-title"].textContent = "Заявка " + request.id;
  ui["detail-status"].replaceChildren(statusPill(request.status));

  const waiting = request.status === "waiting";
  const reserved = request.status === "reserved";
  const cancelled = request.status === "cancelled";
  ui["detail-context"].textContent = (request.warehouse ? "Склад " + request.warehouse + " · " : "")
    + "Приоритет " + number.format(request.priority);
  ui["detail-note"].hidden = reserved;
  ui["detail-note"].classList.toggle("cancelled-note", cancelled);
  ui["detail-note"].textContent = waiting
    ? "Заявка получит резерв, когда хватит всех позиций."
    : "Материалы освобождены, заявка снята с распределения.";
  ui["detail-available"].hidden = cancelled;
  ui["detail-available"].textContent = reserved ? "В резерве" : (request.warehouse ? "Свободно всего" : "Свободно");
  ui["detail-short-header"].hidden = !waiting;
  ui["cancel-panel"].hidden = !reserved;

  const materials = detailPages.visibleItems(quantities(request.items));
  const rows = materials.map(([code, needed]) => {
    const row = el("tr");
    row.append(el("td", code), el("td", needed));
    const free = Object.hasOwn(state.free_stock, code) ? state.free_stock[code] : 0;
    if (!cancelled) row.append(el("td", reserved ? needed : number.format(free)));
    if (waiting) {
      const shortage = Object.hasOwn(request.deficit, code) ? request.deficit[code] : 0;
      row.append(el("td", shortage > 0 ? number.format(shortage) : "—", shortage > 0 ? "deficit" : "quiet"));
    }
    return row;
  });
  ui["detail-items"].replaceChildren(...rows);

  const transfers = request.transfers ?? [];
  ui["transfer-plan"].hidden = transfers.length === 0;
  ui["transfer-items"].replaceChildren(...transfers.map((transfer) => {
    const row = el("tr");
    row.append(el("td", transfer.from), el("td", transfer.to),
      el("td", transfer.material), el("td", number.format(transfer.quantity), "number"));
    return row;
  }));
}

function applyQueueFilters() {
  queuePages.reset();
  renderQueue();
}

function applyStockFilters() {
  stockPages.reset();
  renderStock();
}

for (const button of statusButtons) {
  button.addEventListener("click", () => {
    selectedStatus = button.dataset.status;
    applyQueueFilters();
  });
}
ui["request-search"].addEventListener("input", applyQueueFilters);
ui["material-filter-clear"].addEventListener("click", () => {
  clearMaterialFilters();
  applyQueueFilters();
  ui["material-filter-toggle"].focus();
});
document.addEventListener("pointerdown", (event) => {
  const filter = ui["material-filter"];
  if (filter.open && !filter.contains(event.target)) filter.open = false;
});
ui["material-filter"].addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !ui["material-filter"].open) return;
  ui["material-filter"].open = false;
  ui["material-filter-toggle"].focus();
});
ui["filter-warehouse"].addEventListener("change", applyQueueFilters);
ui["stock-search"].addEventListener("input", applyStockFilters);
ui["stock-location"].addEventListener("change", applyStockFilters);
for (const button of [ui["reset-filters"], ui["empty-reset"]]) {
  button.addEventListener("click", () => {
    clearFilters();
    renderQueue();
    ui["request-search"].focus();
  });
}

function importFile(file) {
  confirmStockDraft(() => run(async () => {
    const entry = { name: file.name, time: new Date().toISOString() };
    const loaded = await api("import", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Source-Name": encodeURIComponent(file.name) },
      body: file,
    }).catch((error) => {
      recordImport({ ...entry, error: error.message });
      throw new Error(`Не удалось загрузить файл «${file.name}». ${error.message}`, { cause: error });
    });
    recordImport({ ...entry, requests: loaded.requests.length });
    showDataset(loaded, file.name);
  }, ui["import-error"]));
}

for (const button of [ui.upload, ui["replace-upload"]]) {
  button.addEventListener("click", () => ui.file.click());
}
ui.file.addEventListener("change", () => {
  const file = ui.file.files[0];
  ui.file.value = "";
  if (file) importFile(file);
});

const intake = ui["data-source"];
const dropOverlay = ui["file-drop-overlay"];
const wideDropArea = matchMedia("(hover: hover) and (pointer: fine)");
const isFileDrag = (event) => event.dataTransfer?.types.includes("Files");

function findDropTarget(event) {
  if (busy || ui.confirmation.open || ui["stock-confirmation"].open || ui["palette-dialog"].open) return null;
  if (!wideDropArea.matches) return intake.contains(event.target) ? intake : null;
  const { left, right, top, bottom } = dropOverlay.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  return x >= left && x < right && y >= top && y < bottom ? dropOverlay : null;
}

function showDropTarget(target) {
  dropOverlay.classList.toggle("is-active", target === dropOverlay);
  intake.classList.toggle("dragging-file", target === intake);
}

function clearFileDrag() {
  document.removeEventListener("pointermove", clearFileDrag);
  showDropTarget(null);
}

function updateFileDrag(event) {
  // Prevent the browser from opening files dropped outside the upload area.
  event.preventDefault();
  // An external drag can end without a dragend event on the page.
  document.addEventListener("pointermove", clearFileDrag, { once: true });
  const target = findDropTarget(event);
  event.dataTransfer.dropEffect = target ? "copy" : "none";
  showDropTarget(target);
}

for (const type of ["dragenter", "dragover"]) {
  document.addEventListener(type, (event) => {
    if (isFileDrag(event)) updateFileDrag(event);
  });
}
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget && isFileDrag(event)) clearFileDrag();
});
document.addEventListener("dragend", clearFileDrag);
document.addEventListener("visibilitychange", clearFileDrag);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") clearFileDrag();
});
document.addEventListener("drop", async (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  const target = findDropTarget(event);
  clearFileDrag();
  if (!target) return;
  const { files } = event.dataTransfer;
  if (!files.length) return;
  if (files.length > 1) {
    showImportError(new Error("Перетащите один JSON-файл за раз."));
  } else {
    await importFile(files[0]);
  }
  if (target === dropOverlay) intake.scrollIntoView({ block: "nearest" });
});

function syncSections() {
  ui.intro.hidden = Boolean(state) || activeSection !== "requests";
  ui.workspace.hidden = !state || (activeSection !== "requests" && activeSection !== "materials");
  ui["nav-materials"].disabled = !state;
  for (const section of sections) {
    ui[section + "-view"].hidden = activeSection !== section;
    ui["nav-" + section].setAttribute("aria-pressed", String(activeSection === section));
  }
  if (activeSection === "analytics") analytics.render();
  if (activeSection === "advisor") advisor.render();
}

function showSection(section) {
  activeSection = section;
  syncSections();
  if (section === "history") renderHistory();
  ui["data-source"].scrollIntoView({ block: "start" });
}

for (const section of sections) {
  ui["nav-" + section].addEventListener("click", () => {
    if (section !== activeSection) confirmStockDraft(() => showSection(section));
  });
}

let cancellationId = null;
ui.cancel.addEventListener("click", () => {
  const request = state.requests.find((item) => item.id === selectedId);
  cancellationId = request.id;
  ui["confirm-description"].textContent = "Материалы заявки " + cancellationId
    + " снова станут доступны. Приложение проверит, хватит ли их ожидающим заявкам.";
  ui["confirm-transfers"].hidden = !request.transfers?.length;
  ui.confirmation.returnValue = "";
  ui.confirmation.showModal();
});

ui.confirmation.addEventListener("close", () => {
  if (ui.confirmation.returnValue !== "cancel") return;
  const id = cancellationId;
  run(async () => {
    const { state: updated, change } = await api("cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    state = updated;
    render();
    let message = "Резерв заявки " + change.id + " отменён.";
    if (change.newly_reserved.length > 0) {
      message += " Получили резерв " + change.newly_reserved.join(", ") + ".";
    } else {
      message += " Новых резервов нет.";
    }
    notify(ui.feedback, message);
    const selected = ui.requests.querySelector('button[aria-pressed="true"]');
    (selected ?? ui["request-search"]).focus();
  });
});

render();
run(async () => {
  const loaded = await api("state");
  showDataset(loaded, loaded?.source_name || "Текущий набор");
});

const requestDialog = byId("request-dialog");
const lines = byId("request-lines");
let editingId;

function addRequestLine(code = "", amount = 1) {
  const row = el("div");
  const select = el("select");
  select.required = true;
  select.setAttribute("aria-label", "Материал");
  setOptions(select, "Материал", Object.keys(state.stock).sort());
  if (code && !Object.hasOwn(state.stock, code)) select.append(new Option(code + " (удалён)", code));
  select.value = code;
  const qty = el("input");
  qty.inputMode = "numeric";
  qty.required = true;
  qty.value = String(amount);
  qty.setAttribute("aria-label", "Количество");
  const remove = el("button", "×", "button danger");
  remove.type = "button";
  remove.setAttribute("aria-label", "Убрать позицию");
  remove.onclick = () => {
    row.remove();
    byId("add-line").disabled = false;
    if (!lines.children.length) addRequestLine();
  };
  row.append(select, qty, remove);
  lines.append(row);
  byId("add-line").disabled = lines.children.length >= 20;
}

function openRequest(request) {
  if (busy) return;
  editingId = request?.id;
  byId("request-heading").textContent = request ? "Редактировать заявку" : "Новая заявка";
  byId("request-id").value = editingId ?? "";
  byId("request-priority").value = String(request?.priority ?? 2);
  const sites = Object.keys(state.warehouses ?? {});
  byId("request-place").hidden = !sites.length;
  const site = byId("request-site");
  site.replaceChildren(...sites.map(name => new Option(name, name)));
  site.value = request?.warehouse || ui["filter-warehouse"].value || sites[0] || "";
  lines.replaceChildren();
  if (request) for (const [code, qty] of Object.entries(request.items)) addRequestLine(code, qty);
  else addRequestLine();
  byId("request-note").textContent = request?.status === "cancelled" ? "Заявка останется отменённой."
    : "При смене состава или склада заявка снова проходит распределение. Другие резервы сохраняются.";
  notify(byId("request-error"), Object.keys(state.stock).length ? "" : "Сначала добавьте материал в разделе «Материалы».", true);
  requestDialog.showModal();
}

async function changeRequest(command) {
  state = await api("request", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(command)});
  selectedId = command.request?.id ?? null;
  if (selectedId) {
    clearFilters();
    queuePages.reveal(state.requests.findIndex(r => r.id === selectedId));
  }
  detailPages.reset();
  renderMaterialOptions();
  render();
  notify(ui.feedback, selectedId ? "Заявка " + selectedId + " сохранена." : "Заявка " + command.id + " удалена.");
}

byId("new-request").onclick = () => openRequest();
byId("edit-request").onclick = () => openRequest(state.requests.find(r => r.id === selectedId));
byId("add-line").onclick = () => addRequestLine();
byId("close-request").onclick = () => requestDialog.close();
requestDialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
byId("request-form").onsubmit = event => {
  event.preventDefault();
  run(async () => {
    const items = Object.create(null);
    for (const row of lines.children) {
      const [code, qty] = row.children;
      if (Object.hasOwn(items, code.value)) throw new Error("Материал повторяется. Объедините количества.");
      if (!/^[0-9]+$/.test(qty.value) || !Number.isSafeInteger(Number(qty.value)) || Number(qty.value)<1)
        throw new Error("Укажите положительное целое количество.");
      items[code.value] = Number(qty.value);
    }
    const request = { id:byId("request-id").value.trim(), priority:Number(byId("request-priority").value), items };
    if (state.warehouses) request.warehouse = byId("request-site").value;
    requestDialog.inert = true;
    try {
      await changeRequest({action:editingId ? "update" : "create", id:editingId, request});
      requestDialog.close();
    } finally { requestDialog.inert = false; }
  }, byId("request-error"));
};
byId("delete-request").onclick = () => {
  const id = selectedId;
  if (!busy && confirm("Удалить заявку «" + id + "» из очереди и выгрузки? Её резерв освободится. Вернуть запись автоматически нельзя.")) {
    run(() => changeRequest({action:"delete",id}));
  }
};
