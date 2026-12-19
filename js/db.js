// Tiny IndexedDB wrapper. Two stores: project documents and recorded audio blobs.
const DB_NAME = 'overdub';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audio')) {
          const audio = db.createObjectStore('audio', { keyPath: 'id' });
          audio.createIndex('projectId', 'projectId');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(storeName, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    const req = fn(store);
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const db = {
  listProjects: () => run('projects', 'readonly', (s) => s.getAll()),
  getProject: (id) => run('projects', 'readonly', (s) => s.get(id)),
  saveProject: (p) => run('projects', 'readwrite', (s) => s.put(p)),
  getAudio: (id) => run('audio', 'readonly', (s) => s.get(id)),
  saveAudio: (rec) => run('audio', 'readwrite', (s) => s.put(rec)),
  deleteAudio: (ids) => run('audio', 'readwrite', (s) => { ids.forEach((id) => s.delete(id)); }),
  audioIds: (projectId) => run('audio', 'readonly', (s) => s.index('projectId').getAllKeys(projectId)),
  async deleteProject(id) {
    const ids = await this.audioIds(id);
    if (ids.length) await this.deleteAudio(ids);
    await run('projects', 'readwrite', (s) => s.delete(id));
  },
};

export function uid() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
}
