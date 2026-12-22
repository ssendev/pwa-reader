const DB_NAME = 'foliate-pwa-db'
const DB_VERSION = 2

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
    marginLock: false,
    marginTop: 6, // %
    marginBottom: 6, // %
    marginLeft: 7, // %
    marginRight: 7, // %
    showProgress: false,
    showLibraryProgress: false,
    showBookmarkProgress: false,
    askPersistentStorage: true,
    maxPositionHistory: 10, // null = unlimited
    menuSide: 'left', // left | right
    fullscreenMode: 'off', // off | touch | on
    lockReaderHeight: false,
    middleZoneMaxWidth: 10, // em (relative to fontSize)
    topZoneHeight: 60, // px
    bottomZoneHeight: 60, // px
}

export const DEFAULT_SYNC_SETTINGS = {
    enabled: false,
    syncMode: 'off', // 'off' | 'wifi' | 'on'
    uploadMode: 'on', // 'off' | 'wifi' | 'on'
    deviceName: '',
    secretKey: null, // Array<number>(32) persisted safely in IndexedDB
    relayUrl: '',
}

function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
            const db = req.result
            let booksStore
            if (!db.objectStoreNames.contains('books')) {
                booksStore = db.createObjectStore('books', { keyPath: 'id' })
                booksStore.createIndex('lastOpenedAt', 'lastOpenedAt')
            } else {
                booksStore = req.transaction.objectStore('books')
            }
            if (!booksStore.indexNames.contains('contentHash')) {
                booksStore.createIndex('contentHash', 'contentHash', { unique: false })
            }
            if (!db.objectStoreNames.contains('settings')) {
                db.createObjectStore('settings', { keyPath: 'key' })
            }
            if (!db.objectStoreNames.contains('syncPeers')) {
                db.createObjectStore('syncPeers', { keyPath: 'endpointId' })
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

export async function getAllBookRecords() {
    const books = await withStore('books', 'readonly', store => store.getAll())
    return books.sort((a, b) => (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0))
}

export async function getAllBooks() {
    const books = await getAllBookRecords()
    return books.filter(b => !b.hiddenLocally)
}

export async function getBook(id) {
    return withStore('books', 'readonly', store => store.get(id))
}

export async function getBookByContentHash(contentHash) {
    if (!contentHash) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('books', 'readonly')
        const idx = tx.objectStore('books').index('contentHash')
        const req = idx.get(contentHash)
        req.onsuccess = () => resolve(req.result || null)
        req.onerror = () => reject(req.error)
    })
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
            const patch = typeof updates === 'function' ? updates(existing) : updates
            if (!patch) return resolve(existing)
            const updated = { ...existing, ...patch }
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

export async function getSyncSettings() {
    const record = await withStore('settings', 'readonly', store => store.get('sync'))
    return { ...DEFAULT_SYNC_SETTINGS, ...(record?.value || {}) }
}

export async function saveSyncSettings(syncSettings) {
    return withStore('settings', 'readwrite', store =>
        store.put({ key: 'sync', value: syncSettings }))
}

export async function getAllPeerRecords() {
    const peers = await withStore('syncPeers', 'readonly', store => store.getAll())
    return peers.sort((a, b) => (b.lastSeenAt || b.addedAt || 0) - (a.lastSeenAt || a.addedAt || 0))
}

export async function getAllPeers() {
    const peers = await getAllPeerRecords()
    return peers.filter(p => (p.addedAt || 0) > (p.removedAt || 0))
}

export async function getPeerRecord(endpointId) {
    return withStore('syncPeers', 'readonly', store => store.get(endpointId))
}

export async function getPeer(endpointId) {
    const peer = await getPeerRecord(endpointId)
    if (!peer || (peer.removedAt || 0) >= (peer.addedAt || 0)) return null
    return peer
}

export async function savePeer(peer) {
    return withStore('syncPeers', 'readwrite', store => store.put(peer))
}

export async function deletePeer(endpointId) {
    return withStore('syncPeers', 'readwrite', store => store.delete(endpointId))
}
