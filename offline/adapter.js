const reserveReady = (async () => {
  const go = new Go();
  const packed = Uint8Array.from(atob(reservePayload), (character) => character.charCodeAt(0));
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const wasm = await new Response(stream).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(wasm, go.importObject);
  go.run(instance).catch(console.error);
  if (typeof globalThis.reserveCall !== "function") {
    throw new Error("Не удалось запустить расчёт в браузере.");
  }
})();

const sessionStore = "sessions";
let sessionDatabase;
let activeCheckpoint;
let savedRevision;

function openSessionDatabase() {
  sessionDatabase ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("material-reserve", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(sessionStore);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        sessionDatabase = undefined;
      };
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  });
  return sessionDatabase;
}

async function useSessionStore(mode, operation) {
  const database = await openSessionDatabase();
  const url = new URL(location.href);
  url.search = "";
  url.hash = "";
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(sessionStore, mode);
    const request = operation(transaction.objectStore(sessionStore), url.href);
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? request.error);
  });
}

async function restoreCheckpoint() {
  if (activeCheckpoint) {
    return { ...callReserve("state"), source_name: activeCheckpoint.name };
  }
  let saved;
  try {
    saved = await useSessionStore("readonly", (store, key) => store.get(key));
  } catch {
    notify(ui["storage-warning"], "Хранилище браузера недоступно. После обновления страницы набор может не восстановиться.");
  }
  if (!saved) return callReserve("state");
  savedRevision = saved.revision;

  try {
    if (typeof saved.name !== "string" || !Array.isArray(saved.cancelled) ||
      saved.cancelled.some((id) => typeof id !== "string")) {
      throw new Error("Сохранённые данные повреждены.");
    }
    const state = callReserve("restore", { ...saved, changesJSON: JSON.stringify(saved.changes ?? []) });
    activeCheckpoint = saved;
    return { ...state, source_name: saved.name };
  } catch {
    notify(ui["storage-warning"], "Не удалось восстановить сохранённый набор. Загрузите файл ещё раз.");
    return callReserve("state");
  }
}

// Compare and write in one transaction. IndexedDB serializes read/write
// transactions across tabs. Only mutate Wasm after checking the saved version.
async function updateCheckpoint(apply) {
  let result, failure;
  try {
    await useSessionStore("readwrite", (store, key) => {
      const read = store.get(key);
      read.onsuccess = () => {
        if (read.result?.revision !== savedRevision) {
          failure = new Error("Данные изменились в другой вкладке. Обновите страницу и проверьте набор.");
          return;
        }
        try {
          result = apply();
        } catch (error) {
          failure = error;
          return;
        }
        activeCheckpoint.revision = (savedRevision ?? 0) + 1;
        try {
          store.put(activeCheckpoint, key);
        } catch {
          store.transaction.abort();
        }
      };
      return read;
    });
    if (!failure) {
      savedRevision = activeCheckpoint.revision;
      notify(ui["storage-warning"], "");
    }
  } catch {
    // Blocked storage or quota failure must not apply a cancellation twice.
    if (!failure && !result) result = apply();
    notify(ui["storage-warning"], "Не удалось сохранить изменения в браузере. После обновления страницы может восстановиться прежний набор.");
  }
  if (failure) throw failure;
  return result;
}

function callReserve(path, input) {
  const answer = JSON.parse(globalThis.reserveCall(path, input));
  if (answer.error) {
    throw Object.assign(new Error(answer.error), { location: answer.location });
  }
  return answer.data;
}

async function api(path, options) {
  await reserveReady;
  if (path === "state") return restoreCheckpoint();
  let input;
  if (path === "import") {
    if (options.body.size > 8 * 1024 * 1024) {
      throw new Error("Размер файла превышает 8 МБ.");
    }
    try {
      input = new Uint8Array(await options.body.arrayBuffer());
    } catch (error) {
      throw new Error("Не удалось прочитать файл. Выберите его ещё раз.", { cause: error });
    }
  } else if (path === "cancel") {
    input = JSON.parse(options.body).id;
  } else if (path === "stock" || path === "request") {
    input = options.body;
  }
  if (path === "export") return callReserve(path);
  return updateCheckpoint(() => {
    const result = callReserve(path, input);
    if (path === "import" || path === "demo" || path === "demo-warehouses") {
      const name = decodeURIComponent(options?.headers?.["X-Source-Name"] ?? "") || "Текущий набор";
      activeCheckpoint = { source: path, name, file: input, cancelled: [] };
    } else {
      const change = path === "cancel" ? { cancel: result.change.id } : { [path]: JSON.parse(input) };
      activeCheckpoint = { ...activeCheckpoint, changes: [...(activeCheckpoint.changes ?? []), change] };
    }
    return result;
  });
}
