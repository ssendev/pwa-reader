import {
    decodeDataUrlToBytes,
    detectFontMime,
    FONT_BUNDLE_MIME,
    isFontBundleBytes,
} from './sync-model.js'

const DB_NAME = 'foliate-pwa-db'
const DB_VERSION = 5

export const DEFAULT_SETTINGS = {
    theme: 'system', // system | light | sepia | dark | warm-dark | amoled | custom:<id> | custom-draft
    customThemes: [], // hydrated from `themes` store
    customDraft: { name: 'Custom', bg: '#f4ecd8', fg: '#3b2f2f', pageMuted: '#6e5c4f', menuBg: '#f8f2e2', menuFg: '#3b2f2f', menuMuted: '#6e5c4f', menuActive: '#eae1cc', accent: '#2e7d32', accentMenu: '#2e7d32', ok: '#dfe9cf', okText: '#1b5e20', error: '#f5d5cf', errorText: '#991b1b', syncConnected: '#2e9e4f', syncOnline: '#b5a695', syncOffline: '#e04f4f' },
    fontSize: 18,
    uiFontSize: 16,
    bookSize: 8.5,
    fontWeight: 400,
    lineHeight: 1.5,
    letterSpacing: 0,
    paragraphSpacing: 0.5,
    fontFamily: 'serif', // serif | sans | mono | custom
    customFontId: '',
    customFontName: '',
    lastSystemFont: '',
    customFonts: [], // lightweight metadata hydrated from `fonts` + `fontBlobs` keys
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
    maxPositionHistory: 100, // null = unlimited
    menuSide: 'left', // left | right
    fullscreenMode: 'off', // off | touch | on
    lockReaderHeight: false,
    wakeLockTimeout: 5, // minutes: null = always, 0 = off, >0 = timeout in minutes
    middleZoneMaxWidth: 10, // em (relative to fontSize)
    topZoneHeight: 60, // px
    bottomZoneHeight: 60, // px
}

export const DEFAULT_SYNC_SETTINGS = {
    enabled: false,
    syncMode: 'off', // 'off' | 'manual' | 'wifi' | 'on'
    gwSyncMode: 'off', // 'off' | 'manual' | 'wifi' | 'on'
    uploadMode: 'wifi', // 'off' | 'wifi' | 'on'
    deviceName: '',
    deviceColor: '',
    secretKey: null, // Array<number>(32) persisted safely in IndexedDB
    relayUrl: '',
    gatewayUrl: '',
    stunServers: '',
    lastGroupId: '',
    lastGroupGen: 1,
    lastGroupGenId: '',
    lastSyncedSeq: 0,
    lastLocalHlc: null,
}

let dbPromise = null

function openDB() {
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = event => {
            const db = req.result
            const tx = req.transaction
            const oldVersion = event.oldVersion

            let booksStore
            if (!db.objectStoreNames.contains('books')) {
                booksStore = db.createObjectStore('books', { keyPath: 'id' })
                booksStore.createIndex('lastOpenedAt', 'lastOpenedAt')
            } else {
                booksStore = tx.objectStore('books')
            }
            if (!booksStore.indexNames.contains('contentHash')) {
                booksStore.createIndex('contentHash', 'contentHash', { unique: false })
            }
            if (!db.objectStoreNames.contains('settings')) {
                db.createObjectStore('settings', { keyPath: 'key' })
            }

            // v3 normalized stores
            let bookFilesStore
            if (!db.objectStoreNames.contains('bookFiles')) {
                bookFilesStore = db.createObjectStore('bookFiles', { keyPath: 'id' })
            } else {
                bookFilesStore = tx.objectStore('bookFiles')
            }

            let devicesStore
            if (!db.objectStoreNames.contains('devices')) {
                devicesStore = db.createObjectStore('devices', { keyPath: 'deviceId' })
            } else {
                devicesStore = tx.objectStore('devices')
            }

            let positionsStore
            if (!db.objectStoreNames.contains('positions')) {
                positionsStore = db.createObjectStore('positions', { keyPath: 'key' })
                positionsStore.createIndex('contentHash', 'contentHash', { unique: false })
                positionsStore.createIndex('deviceId', 'deviceId', { unique: false })
            } else {
                positionsStore = tx.objectStore('positions')
            }

            let bookmarksStore
            if (!db.objectStoreNames.contains('bookmarks')) {
                bookmarksStore = db.createObjectStore('bookmarks', { keyPath: 'key' })
                bookmarksStore.createIndex('contentHash', 'contentHash', { unique: false })
            } else {
                bookmarksStore = tx.objectStore('bookmarks')
            }

            let themesStore
            if (!db.objectStoreNames.contains('themes')) {
                themesStore = db.createObjectStore('themes', { keyPath: 'id' })
            } else {
                themesStore = tx.objectStore('themes')
            }

            if (!db.objectStoreNames.contains('fonts')) {
                db.createObjectStore('fonts', { keyPath: 'id' })
            }
            if (!db.objectStoreNames.contains('fontBlobs')) {
                db.createObjectStore('fontBlobs', { keyPath: 'blobHash' })
            }
            if (!db.objectStoreNames.contains('deviceSettings')) {
                db.createObjectStore('deviceSettings', { keyPath: 'deviceId' })
            }
            if (!db.objectStoreNames.contains('syncRecords')) {
                const syncStore = db.createObjectStore('syncRecords', { keyPath: 'key' })
                syncStore.createIndex('seq', 'seq', { unique: false })
            }
            if (!db.objectStoreNames.contains('coverBlobs')) {
                db.createObjectStore('coverBlobs', { keyPath: 'coverHash' })
            }

            // Automatic v2 -> v3 migration inside upgrade transaction
            if (oldVersion > 0 && oldVersion < 3) {
                const now = Date.now()
                const migratedPeerColors = new Map()

                // 1. Migrate books: extract fileBlob -> bookFiles, deviceStates -> positions, bookmarks -> bookmarks
                booksStore.openCursor().onsuccess = e => {
                    const cursor = e.target.result
                    if (!cursor) return
                    const b = cursor.value
                    const bookKey = b.contentHash || b.id

                    if (b.fileBlob) {
                        bookFilesStore.put({ id: b.id, fileBlob: b.fileBlob })
                        b.hasFile = true
                    } else if (b.hasFile === undefined) {
                        b.hasFile = false
                    }
                    delete b.fileBlob

                    // Migrate deviceStates -> positions
                    if (b.deviceStates && typeof b.deviceStates === 'object') {
                        for (const [devId, st] of Object.entries(b.deviceStates)) {
                            if (!devId || !st?.cfi) continue
                            if (st.deviceColor && !migratedPeerColors.has(devId)) {
                                migratedPeerColors.set(devId, st.deviceColor)
                            }
                            const readAt = st.updatedAt || st.hlc?.wall || now
                            const hlc = st.hlc || { wall: readAt, counter: 0, node: devId }
                            positionsStore.put({
                                key: `${bookKey}:${devId}`,
                                contentHash: bookKey,
                                deviceId: devId,
                                cfi: st.cfi,
                                ...(st.topLineCfi ? { topLineCfi: st.topLineCfi } : {}),
                                fraction: st.fraction || 0,
                                chapter: st.chapter || '',
                                locationLabel: st.locationLabel || '',
                                readAt,
                                hlc,
                            })
                        }
                        delete b.deviceStates
                    }

                    // Migrate bookmarks + bookmarkTombstones -> bookmarks
                    const seenBm = new Map()
                    for (const bm of Array.isArray(b.bookmarks) ? b.bookmarks : []) {
                        if (!bm?.cfi) continue
                        const ts = bm.createdAt || now
                        seenBm.set(bm.cfi, {
                            key: `${bookKey}:${bm.cfi}`,
                            contentHash: bookKey,
                            cfi: bm.cfi,
                            label: bm.label || '',
                            chapter: bm.chapter || '',
                            fraction: bm.fraction || 0,
                            createdAt: ts,
                            hlc: { wall: ts, counter: 0, node: 'local' },
                            deleted: false,
                        })
                    }
                    for (const [cfi, delTs] of Object.entries(b.bookmarkTombstones || {})) {
                        if (!cfi || !delTs) continue
                        const existing = seenBm.get(cfi)
                        if (!existing || delTs >= existing.createdAt) {
                            seenBm.set(cfi, {
                                key: `${bookKey}:${cfi}`,
                                contentHash: bookKey,
                                cfi,
                                label: existing?.label || '',
                                chapter: existing?.chapter || '',
                                fraction: existing?.fraction || 0,
                                createdAt: existing?.createdAt || delTs,
                                hlc: { wall: delTs, counter: 0, node: 'local' },
                                deleted: true,
                            })
                        }
                    }
                    for (const rec of seenBm.values()) {
                        bookmarksStore.put(rec)
                    }
                    delete b.bookmarks
                    delete b.bookmarkTombstones

                    // Convert v1 timestamps to v2 HLCs & deleteState
                    if (!b.metaHlc) {
                        const ts = b.metaUpdatedAt || b.addedAt || now
                        b.metaHlc = { wall: ts, counter: 0, node: 'local' }
                    }
                    if (!b.completedHlc) {
                        const ts = b.completedUpdatedAt || (b.completed ? (b.lastOpenedAt || now) : 0)
                        b.completedHlc = { wall: ts, counter: 0, node: ts > 0 ? 'local' : '' }
                    }
                    if (!b.coverHlc) {
                        const ts = b.coverUpdatedAt || 0
                        b.coverHlc = { wall: ts, counter: 0, node: ts > 0 ? 'local' : '' }
                    }
                    if (!b.deleteState && (b.deleteProposal || b.deleteCancelledAt)) {
                        const proposedAt = b.deleteProposal?.proposedAt || 0
                        const ackedBy = proposedAt > 0
                            ? Object.entries(b.deleteAckedBy || {})
                                .filter(([, ts]) => ts >= proposedAt)
                                .map(([id]) => id)
                                .sort()
                            : []
                        b.deleteState = {
                            proposedBy: b.deleteProposal?.deviceId || '',
                            proposedAt,
                            cancelledAt: b.deleteCancelledAt || 0,
                            ackedBy,
                        }
                    }
                    delete b.metaUpdatedAt
                    delete b.completedUpdatedAt
                    delete b.coverUpdatedAt
                    delete b.deleteProposal
                    delete b.deleteCancelledAt
                    delete b.deleteAckedBy

                    cursor.update(b)
                    cursor.continue()
                }

                // 2. Migrate syncPeers -> devices
                if (db.objectStoreNames.contains('syncPeers')) {
                    const peersStore = tx.objectStore('syncPeers')
                    peersStore.openCursor().onsuccess = e => {
                        const cursor = e.target.result
                        if (!cursor) {
                            peersStore.clear()
                            return
                        }
                        const p = cursor.value
                        if (p?.endpointId) {
                            const ts = p.addedAt || now
                            devicesStore.put({
                                deviceId: p.endpointId,
                                addedAt: p.addedAt || 0,
                                removedAt: p.removedAt || 0,
                                name: p.customName || p.name || 'Paired Device',
                                color: p.customColor || p.deviceColor || migratedPeerColors.get(p.endpointId) || '',
                                profileHlc: { wall: ts, counter: 0, node: p.endpointId },
                                relayUrl: p.relayUrl || '',
                                relayUpdatedAt: p.lastSeenAt || ts,
                                isGateway: Boolean(p.isGateway),
                                lastSeenAt: p.lastSeenAt || 0,
                            })
                        }
                        cursor.continue()
                    }
                }

                // 3. Migrate reader customThemes -> themes store
                const settingsStore = tx.objectStore('settings')
                settingsStore.get('reader').onsuccess = e => {
                    const rec = e.target.result
                    const val = rec?.value
                    if (!val) return
                    const list = Array.isArray(val.customThemes) ? val.customThemes : []
                    for (const t of list) {
                        if (!t?.id) continue
                        themesStore.put({
                            id: t.id,
                            name: t.name || 'Custom',
                            bg: t.bg || '#f4ecd8',
                            fg: t.fg || '#3b2f2f',
                            pageMuted: t.pageMuted || '#6e5c4f',
                            menuBg: t.menuBg || t.bg || '#f8f2e2',
                            menuFg: t.menuFg || t.fg || '#3b2f2f',
                            menuMuted: t.menuMuted || '#6e5c4f',
                            menuActive: t.menuActive || '#eae1cc',
                            accent: t.accent || '#2e7d32',
                            accentMenu: t.accentMenu || t.accent || '#2e7d32',
                            ok: t.ok || '#dfe9cf',
                            okText: t.okText || '#1b5e20',
                            error: t.error || '#f5d5cf',
                            errorText: t.errorText || '#991b1b',
                            syncConnected: t.syncConnected || t.okText || '#2e9e4f',
                            syncOnline: t.syncOnline || t.menuMuted || '#b5a695',
                            syncOffline: t.syncOffline || t.errorText || '#e04f4f',
                            hlc: { wall: now, counter: 0, node: 'local' },
                            deleted: false,
                        })
                    }
                }
            // v4 -> v5 migration: binary coverBlobs, strip duplicated inline covers on hashed books, drop legacy syncPeers
            if (oldVersion >= 3 && oldVersion < 5) {
                if (db.objectStoreNames.contains('syncPeers')) {
                    db.deleteObjectStore('syncPeers')
                }
                const coverBlobsStore = tx.objectStore('coverBlobs')
                coverBlobsStore.openCursor().onsuccess = e => {
                    const cursor = e.target.result
                    if (!cursor) return
                    const rec = cursor.value
                    if (rec?.dataUrl && !rec.blob) {
                        const decoded = decodeDataUrlToBytes(rec.dataUrl)
                        if (decoded && decoded.bytes.byteLength > 0) {
                            const mimeType = rec.mimeType || decoded.mimeType || 'image/webp'
                            cursor.update({
                                coverHash: rec.coverHash,
                                blob: new Blob([decoded.bytes], { type: mimeType }),
                                mimeType,
                            })
                        }
                    }
                    cursor.continue()
                }
                booksStore.openCursor().onsuccess = e => {
                    const cursor = e.target.result
                    if (!cursor) return
                    const b = cursor.value
                    cursor.continue()
                    if (!b?.coverHash) return
                    if (!('coverDataUrl' in b) && !('coverDataHash' in b) && !('coverBlob' in b)) return
                    const coverHash = b.coverHash
                    const rawDataUrl = b.coverDataUrl
                    const rawBlob = b.coverBlob
                    const cleaned = { ...b }
                    delete cleaned.coverDataUrl
                    delete cleaned.coverDataHash
                    delete cleaned.coverBlob
                    coverBlobsStore.get(coverHash).onsuccess = ge => {
                        const existingCover = ge.target.result
                        if (!existingCover) {
                            if (rawBlob instanceof Blob && rawBlob.size > 0) {
                                const mimeType = rawBlob.type || 'image/webp'
                                coverBlobsStore.put({ coverHash, blob: rawBlob, mimeType })
                            } else if (typeof rawDataUrl === 'string' && rawDataUrl.startsWith('data:image/')) {
                                const decoded = decodeDataUrlToBytes(rawDataUrl)
                                if (decoded && decoded.bytes.byteLength > 0) {
                                    const mimeType = decoded.mimeType || 'image/webp'
                                    coverBlobsStore.put({
                                        coverHash,
                                        blob: new Blob([decoded.bytes], { type: mimeType }),
                                        mimeType,
                                    })
                                }
                            }
                        }
                        booksStore.put(cleaned)
                    }
                }
            }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => {
            dbPromise = null
            reject(req.error)
        }
    })
    return dbPromise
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

async function withIndex(storeName, indexName, fn) {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly')
        const idx = tx.objectStore(storeName).index(indexName)
        const req = fn(idx)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
}

// -----------------------------------------------------------------------------
// Books & Split Book Files
// -----------------------------------------------------------------------------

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
    const rec = await withIndex('books', 'contentHash', idx => idx.get(contentHash))
    return rec || null
}

export async function saveBook(book) {
    const clean = { ...book }
    if ('fileBlob' in clean) delete clean.fileBlob
    if (clean.coverHash) {
        delete clean.coverDataUrl
        delete clean.coverDataHash
        delete clean.coverBlob
    }
    return withStore('books', 'readwrite', store => store.put(clean))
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
            if ('fileBlob' in updated) delete updated.fileBlob
            if (updated.coverHash) {
                delete updated.coverDataUrl
                delete updated.coverDataHash
                delete updated.coverBlob
            }
            const putReq = store.put(updated)
            putReq.onsuccess = () => resolve(updated)
            putReq.onerror = () => reject(putReq.error)
        }
        getReq.onerror = () => reject(getReq.error)
    })
}

export async function deleteBookRecordOnly(id) {
    if (!id) return
    return withStore('books', 'readwrite', store => store.delete(id))
}

export async function deleteBook(id) {
    const db = await openDB()
    const existing = await getBook(id)
    const contentHash = existing?.contentHash || id
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['books', 'bookFiles', 'positions', 'bookmarks'], 'readwrite')
        tx.objectStore('books').delete(id)
        tx.objectStore('bookFiles').delete(id)
        if (contentHash && contentHash !== id) {
            tx.objectStore('bookFiles').delete(contentHash)
        }
        const posIdx = tx.objectStore('positions').index('contentHash')
        posIdx.openCursor(IDBKeyRange.only(contentHash)).onsuccess = e => {
            const c = e.target.result
            if (c) { c.delete(); c.continue() }
        }
        const bmIdx = tx.objectStore('bookmarks').index('contentHash')
        bmIdx.openCursor(IDBKeyRange.only(contentHash)).onsuccess = e => {
            const c = e.target.result
            if (c) { c.delete(); c.continue() }
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
}

export async function getBookFile(id) {
    if (!id) return null
    const rec = await withStore('bookFiles', 'readonly', store => store.get(id))
    return rec?.fileBlob || null
}

export async function saveBookFile(id, fileBlob) {
    if (!id) return
    return withStore('bookFiles', 'readwrite', store => store.put({ id, fileBlob }))
}

export async function deleteBookFile(id) {
    if (!id) return
    return withStore('bookFiles', 'readwrite', store => store.delete(id))
}

// -----------------------------------------------------------------------------
// Normalized Positions
// -----------------------------------------------------------------------------

export async function getAllPositions() {
    return withStore('positions', 'readonly', store => store.getAll())
}

export async function getPositionsForBook(contentHash) {
    if (!contentHash) return []
    return withIndex('positions', 'contentHash', idx => idx.getAll(IDBKeyRange.only(contentHash)))
}

export async function getPosition(contentHash, deviceId) {
    if (!contentHash || !deviceId) return null
    return withStore('positions', 'readonly', store => store.get(`${contentHash}:${deviceId}`))
}

export async function savePosition(pos) {
    const rec = { ...pos, key: `${pos.contentHash}:${pos.deviceId}` }
    return withStore('positions', 'readwrite', store => store.put(rec))
}

export async function deletePosition(contentHash, deviceId) {
    return withStore('positions', 'readwrite', store => store.delete(`${contentHash}:${deviceId}`))
}

export async function rekeyBookPositionsAndBookmarks(oldHash, newHash) {
    if (!oldHash || !newHash || oldHash === newHash) return
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['positions', 'bookmarks'], 'readwrite')
        const posStore = tx.objectStore('positions')
        posStore.index('contentHash').openCursor(IDBKeyRange.only(oldHash)).onsuccess = e => {
            const c = e.target.result
            if (!c) return
            const v = { ...c.value, contentHash: newHash, key: `${newHash}:${c.value.deviceId}` }
            posStore.put(v)
            c.delete()
            c.continue()
        }
        const bmStore = tx.objectStore('bookmarks')
        bmStore.index('contentHash').openCursor(IDBKeyRange.only(oldHash)).onsuccess = e => {
            const c = e.target.result
            if (!c) return
            const v = { ...c.value, contentHash: newHash, key: `${newHash}:${c.value.cfi}` }
            bmStore.put(v)
            c.delete()
            c.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
}

// -----------------------------------------------------------------------------
// Normalized Bookmarks
// -----------------------------------------------------------------------------

export async function getAllBookmarks() {
    return withStore('bookmarks', 'readonly', store => store.getAll())
}

export async function getBookmarksForBook(contentHash, { includeDeleted = false } = {}) {
    if (!contentHash) return []
    const all = await withIndex('bookmarks', 'contentHash', idx => idx.getAll(IDBKeyRange.only(contentHash)))
    const filtered = includeDeleted ? all : all.filter(b => !b.deleted)
    return filtered.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
}

export async function getBookmark(contentHash, cfi) {
    if (!contentHash || !cfi) return null
    return withStore('bookmarks', 'readonly', store => store.get(`${contentHash}:${cfi}`))
}

export async function saveBookmark(bm) {
    const rec = { ...bm, key: `${bm.contentHash}:${bm.cfi}` }
    return withStore('bookmarks', 'readwrite', store => store.put(rec))
}

export async function deleteBookmark(contentHash, cfi) {
    if (!contentHash || !cfi) return
    return withStore('bookmarks', 'readwrite', store => store.delete(`${contentHash}:${cfi}`))
}

// -----------------------------------------------------------------------------
// Normalized Devices (Self + Peers + Gateways)
// -----------------------------------------------------------------------------

export async function getAllDeviceRecords() {
    const devices = await withStore('devices', 'readonly', store => store.getAll())
    return devices.sort((a, b) => (b.lastSeenAt || b.addedAt || 0) - (a.lastSeenAt || a.addedAt || 0))
}

export async function getActiveDevices() {
    const devices = await getAllDeviceRecords()
    return devices.filter(d => (d.addedAt || 0) > (d.removedAt || 0))
}

export async function getDeviceRecord(deviceId) {
    if (!deviceId) return null
    return withStore('devices', 'readonly', store => store.get(deviceId))
}

export async function saveDevice(device) {
    return withStore('devices', 'readwrite', store => store.put(device))
}

export async function deleteDevice(deviceId) {
    return withStore('devices', 'readwrite', store => store.delete(deviceId))
}

// Peer convenience views (exclude selfDeviceId when provided)
export async function getAllPeerRecords(selfDeviceId = null) {
    const all = await getAllDeviceRecords()
    return selfDeviceId ? all.filter(d => d.deviceId !== selfDeviceId) : all
}

export async function getAllPeers(selfDeviceId = null) {
    const all = await getAllPeerRecords(selfDeviceId)
    return all.filter(d => (d.addedAt || 0) > (d.removedAt || 0))
}

export async function getPeer(deviceId) {
    const d = await getDeviceRecord(deviceId)
    if (!d || (d.removedAt || 0) >= (d.addedAt || 0)) return null
    return d
}

// -----------------------------------------------------------------------------
// Synced Themes, Fonts & Font Blobs
// -----------------------------------------------------------------------------

export async function getAllThemeRecords() {
    return withStore('themes', 'readonly', store => store.getAll())
}

export async function getActiveThemes() {
    const all = await getAllThemeRecords()
    return all.filter(t => !t.deleted)
}

export async function getThemeRecord(id) {
    if (!id) return null
    return withStore('themes', 'readonly', store => store.get(id))
}

export async function saveThemeRecord(theme) {
    return withStore('themes', 'readwrite', store => store.put(theme))
}

export async function deleteThemeRecord(id) {
    if (!id) return
    return withStore('themes', 'readwrite', store => store.delete(id))
}

export async function getAllFontRecords() {
    return withStore('fonts', 'readonly', store => store.getAll())
}

export async function getActiveFonts() {
    const all = await getAllFontRecords()
    return all.filter(f => !f.deleted)
}

export async function getFontRecord(id) {
    if (!id) return null
    return withStore('fonts', 'readonly', store => store.get(id))
}

export async function saveFontRecord(font) {
    return withStore('fonts', 'readwrite', store => store.put(font))
}

export async function deleteFontRecord(id) {
    if (!id) return
    return withStore('fonts', 'readwrite', store => store.delete(id))
}

export async function getAllFontBlobHashes() {
    return withStore('fontBlobs', 'readonly', store => store.getAllKeys())
}

export async function getFontBlobRecord(blobHash) {
    if (!blobHash) return null
    return withStore('fontBlobs', 'readonly', store => store.get(blobHash))
}

export async function getFontBlob(blobHash) {
    if (!blobHash) return null
    const rec = await withStore('fontBlobs', 'readonly', store => store.get(blobHash))
    if (!rec) return null
    if (rec.blob instanceof Blob && rec.blob.size > 0) {
        return {
            blobHash: rec.blobHash,
            blob: rec.blob,
            mimeType: rec.mimeType || rec.blob.type || 'application/octet-stream',
        }
    }
    if (typeof rec.payload === 'string' && rec.payload.length > 0) {
        return {
            blobHash: rec.blobHash,
            blob: null,
            mimeType: '',
            legacyPayload: rec.payload,
        }
    }
    return null
}

export async function hasFontBlob(blobHash) {
    if (!blobHash) return false
    const rec = await withStore('fontBlobs', 'readonly', store => store.get(blobHash))
    return Boolean((rec?.blob instanceof Blob && rec.blob.size > 0) || rec?.payload)
}

export async function saveFontBlob(blobHash, blobOrBytes, mimeType = '') {
    if (!blobHash || !blobOrBytes) return
    let blob
    let resolvedMime = mimeType
    if (blobOrBytes instanceof Blob) {
        resolvedMime = resolvedMime || blobOrBytes.type || 'application/octet-stream'
        blob = blobOrBytes.type === resolvedMime ? blobOrBytes : new Blob([blobOrBytes], { type: resolvedMime })
    } else if (blobOrBytes instanceof Uint8Array || blobOrBytes instanceof ArrayBuffer) {
        const bytes = blobOrBytes instanceof Uint8Array ? blobOrBytes : new Uint8Array(blobOrBytes)
        if (!resolvedMime) {
            resolvedMime = isFontBundleBytes(bytes) ? FONT_BUNDLE_MIME : detectFontMime(bytes)
        }
        blob = new Blob([bytes], { type: resolvedMime })
    } else {
        return
    }
    return withStore('fontBlobs', 'readwrite', store => store.put({ blobHash, blob, mimeType: resolvedMime }))
}

export async function deleteFontBlob(blobHash) {
    if (!blobHash) return
    return withStore('fontBlobs', 'readwrite', store => store.delete(blobHash))
}

export async function getAvailableCustomFonts() {
    const [fonts, blobHashes] = await Promise.all([
        getActiveFonts(),
        getAllFontBlobHashes(),
    ])
    const hashSet = new Set(blobHashes)
    return fonts
        .filter(f => f?.blobHash && hashSet.has(f.blobHash))
        .map(f => ({
            id: f.id,
            name: f.name,
            kind: f.kind === 'css' ? 'css' : 'file',
            blobHash: f.blobHash,
            blobSize: Number(f.blobSize) || 0,
        }))
}

// -----------------------------------------------------------------------------
// Per-Device Settings (Synced per deviceId, not auto-applied across devices)
// -----------------------------------------------------------------------------

export async function getAllDeviceSettings() {
    return withStore('deviceSettings', 'readonly', store => store.getAll())
}

export async function getDeviceSettingsRecord(deviceId) {
    if (!deviceId) return null
    return withStore('deviceSettings', 'readonly', store => store.get(deviceId))
}

export async function saveDeviceSettingsRecord(rec) {
    return withStore('deviceSettings', 'readwrite', store => store.put(rec))
}

export async function deleteDeviceSettingsRecord(deviceId) {
    if (!deviceId) return
    return withStore('deviceSettings', 'readwrite', store => store.delete(deviceId))
}

// -----------------------------------------------------------------------------
// Local Reader & Sync Settings
// -----------------------------------------------------------------------------

export async function getSettings() {
    const record = await withStore('settings', 'readonly', store => store.get('reader'))
    const raw = { ...DEFAULT_SETTINGS, ...(record?.value || {}) }
    const themes = await getActiveThemes()
    raw.customThemes = themes.map(({ id, name, bg, fg, pageMuted, menuBg, menuFg, menuMuted, menuActive, accent, accentMenu, ok, okText, error, errorText, syncConnected, syncOnline, syncOffline }) => ({
        id, name, bg, fg, pageMuted, menuBg, menuFg, menuMuted, menuActive, accent, accentMenu, ok, okText, error, errorText, syncConnected, syncOnline, syncOffline,
    }))
    const fonts = await getAvailableCustomFonts()
    if (fonts.length > 0 || !Array.isArray(record?.value?.customFonts) || record.value.customFonts.length === 0) {
        raw.customFonts = fonts
    }
    return raw
}

export async function saveSettings(settings) {
    const toStore = { ...settings }
    // Keep customThemes in `themes` store and customFonts/binaries in `fonts`+`fontBlobs`
    delete toStore.customThemes
    delete toStore.customFontDataUrl
    delete toStore.customFontCSS
    if (toStore._fontsMigrated) {
        delete toStore.customFonts
    }
    return withStore('settings', 'readwrite', store =>
        store.put({ key: 'reader', value: toStore }))
}

export async function getRawReaderSettings() {
    const record = await withStore('settings', 'readonly', store => store.get('reader'))
    return record?.value || null
}

export async function getSyncSettings() {
    const record = await withStore('settings', 'readonly', store => store.get('sync'))
    return { ...DEFAULT_SYNC_SETTINGS, ...(record?.value || {}) }
}

export async function saveSyncSettings(syncSettings) {
    return withStore('settings', 'readwrite', store =>
        store.put({ key: 'sync', value: syncSettings }))
}

export async function getGroupConfig() {
    const record = await withStore('settings', 'readonly', store => store.get('groupConfig'))
    return record?.value || null
}

export async function saveGroupConfig(groupConfig) {
    return withStore('settings', 'readwrite', store =>
        store.put({ key: 'groupConfig', value: groupConfig }))
}

export async function getGcState() {
    const record = await withStore('settings', 'readonly', store => store.get('gcState'))
    return record?.value || null
}

export async function saveGcState(gcState) {
    return withStore('settings', 'readwrite', store =>
        store.put({ key: 'gcState', value: gcState }))
}

// -----------------------------------------------------------------------------
// Unified LWW-KV Sync Records & Content-Addressed Cover Blobs (Protocol v9)
// -----------------------------------------------------------------------------

export async function getSyncRecord(key) {
    if (!key) return null
    return withStore('syncRecords', 'readonly', store => store.get(key))
}

export async function getAllSyncRecords() {
    return withStore('syncRecords', 'readonly', store => store.getAll())
}

export async function getSyncRecordsByPrefix(prefix) {
    if (!prefix) return getAllSyncRecords()
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`)
    return withStore('syncRecords', 'readonly', store => store.getAll(range))
}

export async function getSyncRecordsSinceSeq(sinceSeq, limit = 200) {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readonly')
        const idx = tx.objectStore('syncRecords').index('seq')
        const range = IDBKeyRange.lowerBound(sinceSeq, true)
        const out = []
        let overflow = false
        idx.openCursor(range).onsuccess = e => {
            const cursor = e.target.result
            if (!cursor) return resolve({ records: out, overflow })
            if (out.length >= limit) {
                overflow = true
                return resolve({ records: out, overflow })
            }
            out.push(cursor.value)
            cursor.continue()
        }
        tx.onerror = () => reject(tx.error)
    })
}

export async function getLatestSyncSeq() {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readonly')
        const idx = tx.objectStore('syncRecords').index('seq')
        const req = idx.openCursor(null, 'prev')
        req.onsuccess = () => resolve(req.result?.value?.seq || 0)
        req.onerror = () => reject(req.error)
    })
}

/**
 * Atomically write a batch of SyncRecords with monotonically increasing `seq`
 * values in a single IndexedDB transaction.
 */
export async function putSyncRecordsBatch(records) {
    if (!records || records.length === 0) return { seq: await getLatestSyncSeq(), written: [] }
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readwrite')
        const store = tx.objectStore('syncRecords')
        const idx = store.index('seq')
        const curReq = idx.openCursor(null, 'prev')
        let written = []
        let nextSeq = 0
        curReq.onsuccess = () => {
            nextSeq = curReq.result?.value?.seq || 0
            for (const r of records) {
                nextSeq += 1
                const stored = { key: r.key, hlc: r.hlc, value: r.value, seq: nextSeq }
                store.put(stored)
                written.push(stored)
            }
        }
        tx.oncomplete = () => resolve({ seq: nextSeq, written })
        tx.onerror = () => reject(tx.error)
    })
}

export async function deleteSyncRecord(key) {
    if (!key) return
    return withStore('syncRecords', 'readwrite', store => store.delete(key))
}

export async function deleteSyncRecordsBatch(keys) {
    if (!keys || keys.length === 0) return 0
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readwrite')
        const store = tx.objectStore('syncRecords')
        for (const k of keys) {
            if (k) store.delete(k)
        }
        tx.oncomplete = () => resolve(keys.length)
        tx.onerror = () => reject(tx.error)
    })
}

export async function replaceSyncRecordsBatch(records) {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readwrite')
        const store = tx.objectStore('syncRecords')
        store.clear()
        let nextSeq = 0
        const written = []
        for (const r of records || []) {
            if (!r?.key) continue
            nextSeq += 1
            const stored = { key: r.key, hlc: r.hlc, value: r.value, seq: nextSeq }
            store.put(stored)
            written.push(stored)
        }
        tx.oncomplete = () => resolve({ seq: nextSeq, written })
        tx.onerror = () => reject(tx.error)
    })
}

export async function clearSyncRecords() {
    return withStore('syncRecords', 'readwrite', store => store.clear())
}

export async function getAllCoverBlobHashes() {
    return withStore('coverBlobs', 'readonly', store => store.getAllKeys())
}

export async function getCoverBlob(coverHash) {
    if (!coverHash) return null
    const rec = await withStore('coverBlobs', 'readonly', store => store.get(coverHash))
    if (!rec) return null
    if (rec.blob instanceof Blob && rec.blob.size > 0) {
        return {
            coverHash: rec.coverHash,
            blob: rec.blob,
            mimeType: rec.mimeType || rec.blob.type || 'image/webp',
        }
    }
    if (typeof rec.dataUrl === 'string' && rec.dataUrl.startsWith('data:')) {
        const decoded = decodeDataUrlToBytes(rec.dataUrl)
        if (decoded && decoded.bytes.byteLength > 0) {
            const mimeType = rec.mimeType || decoded.mimeType || 'image/webp'
            return {
                coverHash: rec.coverHash,
                blob: new Blob([decoded.bytes], { type: mimeType }),
                mimeType,
            }
        }
    }
    return null
}

export async function hasCoverBlob(coverHash) {
    if (!coverHash) return false
    const rec = await withStore('coverBlobs', 'readonly', store => store.get(coverHash))
    return Boolean((rec?.blob instanceof Blob && rec.blob.size > 0) || rec?.dataUrl)
}

export async function saveCoverBlob(coverHash, blobOrBytes, mimeType = 'image/webp') {
    if (!coverHash || !blobOrBytes) return
    let blob
    let resolvedMime = mimeType
    if (blobOrBytes instanceof Blob) {
        resolvedMime = resolvedMime || blobOrBytes.type || 'image/webp'
        blob = blobOrBytes.type === resolvedMime ? blobOrBytes : new Blob([blobOrBytes], { type: resolvedMime })
    } else if (blobOrBytes instanceof Uint8Array || blobOrBytes instanceof ArrayBuffer) {
        const bytes = blobOrBytes instanceof Uint8Array ? blobOrBytes : new Uint8Array(blobOrBytes)
        resolvedMime = resolvedMime || 'image/webp'
        blob = new Blob([bytes], { type: resolvedMime })
    } else if (typeof blobOrBytes === 'string' && blobOrBytes.startsWith('data:')) {
        const decoded = decodeDataUrlToBytes(blobOrBytes)
        if (!decoded || decoded.bytes.byteLength === 0) return
        resolvedMime = resolvedMime || decoded.mimeType || 'image/webp'
        blob = new Blob([decoded.bytes], { type: resolvedMime })
    } else {
        return
    }
    return withStore('coverBlobs', 'readwrite', store => store.put({ coverHash, blob, mimeType: resolvedMime }))
}

export async function deleteCoverBlob(coverHash) {
    if (!coverHash) return
    return withStore('coverBlobs', 'readwrite', store => store.delete(coverHash))
}
