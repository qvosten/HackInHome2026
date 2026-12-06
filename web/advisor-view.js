"use strict";

function createAdvisorView() {
  const node = name => byId("advisor-" + name);
  const set = (name, value) => { node(name).textContent = value; };
  const fmt = value => number.format(value);
  const n = purchaseAdvisor.samples;
  const horizon = node("horizon"), limit = node("limit");
  const warehouse = node("warehouse"), all = node("all");
  const pages = createPagination("advisor-pages", 7, showRows);
  const labels = ["Прогноз спроса", "Для очереди", "В запас", "Купить, ед."];
  const plural = new Intl.PluralRules("ru");
  let plan, displayed;

  function place(row) { return row.warehouse || "Основной склад"; }
  function expected(row) {
    return plan.before === null ? "—" : formatAverage(row.demand, n);
  }
  function reason(row) {
    const lines = [];
    if (row.now) lines.push("Нужен для " + fmt(row.waiting) +
      (plural.select(row.waiting) === "one" ? " заявки" : " заявок") + " в очереди.");
    if (row.extra) lines.push("Запас нужен здесь в " + row.uses + " из " + n + " сценариев.");
    if (!row.total) {
      if (row.local) lines.push("Остаток здесь после очереди — " + fmt(row.local) + " ед.");
      else lines.push("Дополнительной закупки в плане нет.");
    }
    return lines.join(" ");
  }
  function drawRow(row) {
    const tr = el("tr");
    const title = el("th");
    title.scope = "row";
    title.append(el("b", row.material), el("span", place(row)));
    tr.append(title);
    const values = [expected(row), fmt(row.now), plan.before === null ? "—" : fmt(row.extra), fmt(row.total)];
    values.forEach((value, i) => {
      const td = el("td", value);
      td.dataset.label = labels[i];
      tr.append(td);
    });
    tr.append(el("td", reason(row)));
    return tr;
  }
  function showRows() {
    node("rows").replaceChildren(...pages.visibleItems(displayed).map(drawRow));
  }
  function filterRows() {
    displayed = plan.rows.filter(r => (all.checked || r.total > 0n) &&
      (!warehouse.value || r.warehouse === warehouse.value));
    node("no-rows").hidden = Boolean(displayed.length);
    set("no-rows", all.checked ? "Для выбранного склада нет активных заявок." :
      "Нет позиций для покупки. Чтобы посмотреть спрос, включите позиции без закупки.");
    node("table").hidden = !displayed.length;
    node("download").disabled = !displayed.length;
    pages.reset();
    showRows();
  }

  function download() {
    const headers = ["Склад", "Материал", ...labels, "Обоснование", "Новых заявок", "Лимит запаса"];
    const lines = [headers.map(csvCell).join(";")];
    for (const row of displayed) {
      const fields = [place(row), row.material,
        plan.before === null ? "" : expected(row).replace(/\s/g, ""), row.now,
        plan.before === null ? "" : BigInt(row.extra), row.total, reason(row),
        BigInt(plan.horizon), BigInt(plan.limit)];
      lines.push(fields.map(csvCell).join(";"));
    }
    downloadCSV(lines, "purchase-advice.csv");
  }

  function advice() {
    let current = plan.waiting
      ? "Сначала обеспечьте очередь. Ожидают " + fmt(plan.waiting) +
        ", нужно купить " + fmt(plan.now) + " ед."
      : "Сейчас все активные заявки обеспечены.";
    if (plan.transfers) current += " Ещё " + fmt(plan.transfers) +
      " ед. перевезите по плану «С учётом перемещений» в «Аналитике».";
    set("current", current);
    let tip;
    if (plan.before === null) tip = "Показана только потребность очереди.";
    else if (plan.before === 0) tip = "Пока не пополняйте запас. Во всех сценариях достаточно остатка.";
    else if (plan.limit === 0) tip = "Увеличьте лимит, чтобы подобрать запас для новых заявок.";
    else if (!plan.extra) tip = "С этим лимитом не найден запас, который сократил бы очередь. Попробуйте увеличить лимит.";
    else {
      const top = plan.rows.filter(row => row.extra).reduce((a,b) => b.uses > a.uses ? b : a);
      tip = "Для запаса закажите «" + top.material + "» на склад «" + place(top) + "» — " +
        fmt(top.extra) + " ед. Здесь запас пригодился бы в " + top.uses + " из " + n +
        " сценариев. Эффект рассчитан для всего плана.";
    }
    set("tip", tip);
    const small = plan.active < 15;
    let evidence = "Активных заявок — " + fmt(plan.active) + ".";
    if (plan.before !== null && plan.candidates > 1) {
      const word = {one: "план", few: "плана", many: "планов"}[plural.select(plan.candidates)];
      evidence += " Сравнили " + fmt(plan.candidates) + " " + word + " закупки.";
    }
    if (small && plan.before !== null) evidence += " Примеров мало. Проверьте, типичны ли эти заявки.";
    set("evidence", evidence);
    node("evidence").classList.toggle("few", small);
  }

  function render() {
    const active = state?.requests.some(r => r.status !== "cancelled");
    node("empty").hidden = !!active;
    node("controls").hidden = !active;
    node("content").hidden = true;
    node("bounds").hidden = true;
    if (!active) {
      set("empty", !state ? "Загрузите JSON, чтобы получить рекомендации по закупке." :
        "Нет активных заявок. Для прогноза нужен набор с заявками в резерве или в ожидании.");
      return;
    }
    const valid = (field, low, high) => {
      const ok = /^\d+$/.test(field.value) && Number(field.value) >= low && Number(field.value) <= high;
      field.setAttribute("aria-invalid", String(!ok));
      return ok;
    };
    const validHorizon = valid(horizon, 1, 50);
    const validLimit = valid(limit, 0, 1000);
    if (!validHorizon || !validLimit) {
      node("bounds").hidden = false;
      return;
    }
    plan = purchaseAdvisor.plan(state, Number(horizon.value), Number(limit.value));
    const forecast = plan.before !== null;
    const total = fmt(plan.now + BigInt(plan.extra));
    set("total", total);
    node("total").classList.toggle("large-value", total.length > 12);
    set("now", fmt(plan.now));
    set("extra", forecast ? fmt(plan.extra) : "—");
    node("bars").hidden = !forecast;
    set("caption", forecast
      ? "Среднее по " + n + " сценариям после закрытия очереди. Новых заявок — " + plan.horizon + "."
      : "Для прогноза нужны хотя бы две активные заявки.");
    if (forecast) {
      const {low, high, count} = plan.range;
      set("range", "В " + count + " из " + n + " сценариев с запасом число ожидающих — " +
        (low === high ? low : "от " + low + " до " + high) + ".");
      for (const key of ["before", "after"]) {
        set(key, formatAverage(plan[key], n));
        node(key + "-bar").style.width = (100 * plan[key] / (n * plan.horizon)) + "%";
      }
    }
    advice();
    filterRows();
    node("content").hidden = false;
  }

  horizon.addEventListener("input", render);
  limit.addEventListener("input", render);
  warehouse.addEventListener("change", filterRows);
  all.addEventListener("change", filterRows);
  node("download").addEventListener("click", download);
  return {
    render,
    reset(locations) {
      setOptions(warehouse, "Все склады", locations);
      node("location").hidden = locations.length < 2;
      horizon.value = "10";
      limit.value = "20";
      all.checked = false;
      pages.reset();
    },
  };
}
