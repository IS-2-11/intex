// A tiny promise wrapper around IndexedDB (the phone's own database). Three stores:
//   entries : one record per entry, keyed by client_uuid (the draft, the outbox and the history in one)
//   photos  : the full-size photo Blob while it waits to upload, keyed by photo_uuid
//   meta    : small named values (lookups, "my entries" cache)
// Every write resolves only when the transaction has COMMITTED, so "saved" really means saved.
const NAME = "srca-field";
let opening;

function open() {
  opening ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore("entries", { keyPath: "client_uuid" });
      d.createObjectStore("photos", { keyPath: "photo_uuid" }).createIndex("entry_uuid", "entry_uuid");
      d.createObjectStore("meta");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return opening;
}

async function run(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const request = fn(t.objectStore(store));
    t.oncomplete = () => resolve(request ? request.result : undefined);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

export const get = (store, key) => run(store, "readonly", (s) => s.get(key));
export const all = (store) => run(store, "readonly", (s) => s.getAll());
export const put = (store, value, key) => run(store, "readwrite", (s) => s.put(value, key));
export const del = (store, key) => run(store, "readwrite", (s) => s.delete(key));
export const photosOfEntry = (entryUuid) => run("photos", "readonly", (s) => s.index("entry_uuid").getAll(entryUuid));
export const getMeta = (key) => get("meta", key);
export const setMeta = (key, value) => put("meta", value, key);
