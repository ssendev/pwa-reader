const DB_NAME = 'foliate-pwa-db'
const DB_VERSION = 1

export const DEFAULT_SETTINGS = {
    theme: 'system', // system | light | sepia | dark | warm-dark | amoled | custom:<id> | custom-draft
    customThemes: [], // [{ id, name, bg, fg, menuBg }]
    customDraft: { name: 'Custom', bg: '#f4ecd8', fg: '#3b2f2f', menuBg: '#f8f2e2', menuFg: '#3b2f2f', accent: '#2e7d32', accentText: '#ffffff' },
    fontSize: 18,
    uiFontSize: 16,
    bookSize: 8.5,
    fontWeight: 400,
    lineHeight: 1.5,
    letterSpacing: 0,
    paragraphSpacing: 0.5,
    fontFamily: 'serif', // serif | sans | mono | custom
    customFontName: '',
    customFontDataUrl: null,
    customFontCSS: null,
    lastSystemFont: '',
    customFonts: [], // [{ id, name, dataUrl, css }]
    flow: 'paginated', // paginated | scrolled
    maxColumns: 2, // 1 | 2
    maxWidth: 720, // px
    maxHeight: 1440, // px
    animated: false,
    menuAnimated: true,
    darkImages: 'normal', // normal | dim | invert
    justify: true,
    hyphenate: true,
    marginX: 7, // %
    marginY: 6, // %
    showProgress: false,
    showLibraryProgress: false,
    showBookmarkProgress: false,
    menuSide: 'left', // left | right
}

function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
            const db = req.result
            if (!db.objectStoreNames.contains('books')) {
                const store = db.createObjectStore('books', { keyPath: 'id' })
                store.createIndex('lastOpenedAt', 'lastOpenedAt')
            }
            if (!db.objectStoreNames.contains('settings')) {
                db.createObjectStore('settings', { keyPath: 'key' })
            }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
}

async function withStore(storeName, mode, fn) {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const req = fn(store)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
}

export async function getAllBooks() {
    const books = await withStore('books', 'readonly', store => store.getAll())
    return books.sort((a, b) => (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0))
}

export async function getBook(id) {
    return withStore('books', 'readonly', store => store.get(id))
}

export async function saveBook(book) {
    return withStore('books', 'readwrite', store => store.put(book))
}

export async function updateBookProgress(id, updates) {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('books', 'readwrite')
        const store = tx.objectStore('books')
        const getReq = store.get(id)
        getReq.onsuccess = () => {
            const existing = getReq.result
            if (!existing) return resolve(null)
            const updated = { ...existing, ...updates }
            const putReq = store.put(updated)
            putReq.onsuccess = () => resolve(updated)
            putReq.onerror = () => reject(putReq.error)
        }
        getReq.onerror = () => reject(getReq.error)
    })
}

export async function deleteBook(id) {
    return withStore('books', 'readwrite', store => store.delete(id))
}

export async function getSettings() {
    const record = await withStore('settings', 'readonly', store => store.get('reader'))
    return { ...DEFAULT_SETTINGS, ...(record?.value || {}) }
}

export async function saveSettings(settings) {
    return withStore('settings', 'readwrite', store =>
        store.put({ key: 'reader', value: settings }))
}
