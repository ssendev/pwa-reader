/**
 * Browser storage layer (Schema v8).
 *
 * All 7 IndexedDB object stores use out-of-line keys with zero key/value
 * duplication and `syncRecords` as the single source of truth for all synced
 * domain data:
 *   - syncRecords : key -> { seq, hlc, value, bucket, recHash }  (indexes: seq, bucketHash)
 *   - localBooks  : contentHash -> local-only UI & file state
 *   - peerMeta    : deviceId -> { lastSeenAt, availableFiles, localFilesHash, lastRemoteSeq }
 *   - bookFiles   : contentHash -> Blob / File
 *   - coverBlobs  : coverHash -> Blob
 *   - fontBlobs   : blobHash -> Blob
 *   - settings    : 'reader' | 'sync' | 'gcState' | 'syncSeq' -> object / number
 *
 * Merkle hashing is O(1) RAM and O(bucket) per write via the 64-entry cached
 * `bucketHashes` array, index-only `bucketHash` (`['bucket', 'recHash']`) key
 * cursors, and cross-tab BroadcastChannel invalidation.
 *
 * Schema creation and all version migrations live in `./migrations.js`.
 */

import { openAndMigrateDB } from './migrations.js'
import {
    NUM_BUCKETS,
    bucketForKey,
    hashSyncRecord,
    computeBucketHash,
    computeRootHash,
    parseSyncKey,
    normalizeDeleteState,
    normalizeBookMetaValue,
    normalizePositionValue,
    normalizeBookmarkValue,
    normalizeThemeValue,
    normalizeFontValue,
    normalizeGroupConfigValue,
    detectFontMime,
    FONT_BUNDLE_MIME,
    isFontBundleBytes,
} from './sync-model.js'

export const DEFAULT_SETTINGS = {
    theme: 'system', // system | light | sepia | dark | warm-dark | amoled | custom:<id> | custom-draft
    customThemes: [], // projected from `syncRecords` (theme:*)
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
    customFonts: [], // lightweight metadata projected from `syncRecords` (font:*) + `fontBlobs` keys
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
    syncMode: 'off', // 'off' | 'manual' | 'wifi' | 'on'
    gwSyncMode: 'off', // 'off' | 'manual' | 'wifi' | 'on'
    uploadMode: 'wifi', // 'off' | 'manual' | 'wifi' | 'on'
    deviceName: '',
    deviceColor: '',
    secretKey: null, // Array<number>(32) persisted in IndexedDB
    endpointId: '',
    relayUrl: '',
    gatewayUrl: '',
    stunServers: '',
    lastGroupId: '',
    lastGroupGen: 1,
    lastGroupGenId: '',
    lastSyncedSeq: 0,
    lastLocalHlc: null,
}

export const DEFAULT_LOCAL_BOOK = {
    hasFile: false,
    hiddenLocally: false,
    lastOpenedAt: 0,
    lastCfi: null,
    lastTopLineCfi: null,
    progressFraction: 0,
    lastChapter: '',
    locationLabel: '',
    activeHlc: null,
    activeSource: null,
    positionHistory: [],
    syncNoticeShownAt: 0,
    dismissedDeleteProposals: {},
    importVersion: 0,
    syncedGroupId: '',
    syncedGen: 0,
}

const LOCAL_BOOK_KEYS = new Set(Object.keys(DEFAULT_LOCAL_BOOK))

export const DEFAULT_PEER_META = {
    lastSeenAt: 0,
    availableFiles: [],
    localFilesHash: '',
    lastRemoteSeq: null,
}

function normalizePeerMeta(raw) {
    const lastSeenAt = Number.isFinite(raw?.lastSeenAt) && raw.lastSeenAt > 0
        ? Math.floor(raw.lastSeenAt)
        : 0
    const availableFiles = Array.isArray(raw?.availableFiles)
        ? raw.availableFiles.filter(h => typeof h === 'string' && h)
        : []
    const localFilesHash = typeof raw?.localFilesHash === 'string' ? raw.localFilesHash : ''
    const lastRemoteSeq = (typeof raw?.lastRemoteSeq === 'number' && Number.isFinite(raw.lastRemoteSeq) && raw.lastRemoteSeq >= 0)
        ? Math.floor(raw.lastRemoteSeq)
        : null
    return { lastSeenAt, availableFiles, localFilesHash, lastRemoteSeq }
}

let dbPromise = null

export function openDB() {
    ensureMerkleChannel()
    if (dbPromise) return dbPromise
    dbPromise = openAndMigrateDB().then(db => {
        db.onversionchange = () => {
            db.close()
            dbPromise = null
            invalidateMerkleCache()
        }
        return db
    }).catch(err => {
        dbPromise = null
        throw err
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

function readStoreEntries(store, range = undefined) {
    return new Promise((resolve, reject) => {
        const keysReq = range ? store.getAllKeys(range) : store.getAllKeys()
        const valsReq = range ? store.getAll(range) : store.getAll()
        let keys = null
        let vals = null
        let done = false
        const fail = err => {
            if (!done) {
                done = true
                reject(err)
            }
        }
        const maybeResolve = () => {
            if (done || keys === null || vals === null) return
            done = true
            const out = new Array(keys.length)
            for (let i = 0; i < keys.length; i++) out[i] = [keys[i], vals[i]]
            resolve(out)
        }
        keysReq.onsuccess = () => { keys = keysReq.result; maybeResolve() }
        valsReq.onsuccess = () => { vals = valsReq.result; maybeResolve() }
        keysReq.onerror = () => fail(keysReq.error)
        valsReq.onerror = () => fail(valsReq.error)
    })
}

/**
 * Compute the exact exclusive UTF-16 upper bound for an IndexedDB string
 * prefix scan (matching IndexedDB's UTF-16 code-unit key ordering).
 * Returns `null` only if every code unit in `prefix` is `0xFFFF`.
 */
export function prefixUpperBound(prefix) {
    const str = String(prefix ?? '')
    for (let i = str.length - 1; i >= 0; i--) {
        const code = str.charCodeAt(i)
        if (code < 0xffff) {
            return str.slice(0, i) + String.fromCharCode(code + 1)
        }
    }
    return null
}

function prefixRange(prefix) {
    const upper = prefixUpperBound(prefix)
    return upper === null
        ? IDBKeyRange.lowerBound(prefix, false)
        : IDBKeyRange.bound(prefix, upper, false, true)
}

function hydrateSyncRecord(key, stored) {
    if (!stored) return null
    return { key, hlc: stored.hlc, value: stored.value, seq: stored.seq }
}

// -----------------------------------------------------------------------------
// Unified LWW-KV Sync Records (Single Source of Truth) & O(1) Merkle Cache
// -----------------------------------------------------------------------------

// Fixed-size O(1) Merkle hash cache (~1 KB total). Initialized lazily by
// streaming each bucket via index-only `bucketHash` key cursors (zero value
// deserialization), incrementally refreshed for dirty buckets after mutations,
// and kept coherent across tabs via BroadcastChannel.
const DB_SYNC_CHANNEL_NAME = 'foliate-pwa-db-sync'
let merkleCache = null // { bucketHashes: string[64], rootHash: string }
let merkleEpoch = 0
let merkleQueue = Promise.resolve()
let merkleChannel = null
const pendingDirtyBuckets = new Set()

function invalidateMerkleCache() {
    merkleEpoch += 1
    merkleCache = null
    pendingDirtyBuckets.clear()
}

export function handleRemoteMerkleMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'reset') {
        invalidateMerkleCache()
        return
    }
    if (msg.type === 'dirty-buckets' && Array.isArray(msg.buckets)) {
        merkleEpoch += 1
        if (merkleCache) {
            for (const b of msg.buckets) {
                if (Number.isInteger(b) && b >= 0 && b < NUM_BUCKETS) {
                    pendingDirtyBuckets.add(b)
                }
            }
        }
    }
}

function ensureMerkleChannel() {
    if (merkleChannel || typeof BroadcastChannel === 'undefined') return merkleChannel
    try {
        merkleChannel = new BroadcastChannel(DB_SYNC_CHANNEL_NAME)
        merkleChannel.onmessage = event => {
            handleRemoteMerkleMessage(event?.data)
        }
    } catch {
        merkleChannel = null
    }
    return merkleChannel
}

function broadcastMerkleMessage(msg) {
    try {
        ensureMerkleChannel()?.postMessage(msg)
    } catch { /* ignore unsupported or closed channel */ }
}

function enqueueMerkleOp(fn) {
    const run = merkleQueue.then(fn, fn)
    merkleQueue = run.catch(() => {})
    return run
}

async function readBucketKeyHashPairs(bucketIdx) {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readonly')
        const idx = tx.objectStore('syncRecords').index('bucketHash')
        const range = IDBKeyRange.bound([bucketIdx, ''], [bucketIdx + 1, ''], false, true)
        const pairs = []
        idx.openKeyCursor(range).onsuccess = e => {
            const c = e.target.result
            if (!c) return resolve(pairs)
            const recHash = Array.isArray(c.key) && typeof c.key[1] === 'string' ? c.key[1] : ''
            pairs.push([c.primaryKey, recHash])
            c.continue()
        }
        tx.onerror = () => reject(tx.error)
    })
}

async function initMerkleCacheNow() {
    const epoch = merkleEpoch
    pendingDirtyBuckets.clear()
    const bucketHashes = new Array(NUM_BUCKETS)
    // Stream one bucket at a time via index-only key cursors so peak RAM is O(N / 64) pairs.
    for (let b = 0; b < NUM_BUCKETS; b++) {
        const pairs = await readBucketKeyHashPairs(b)
        bucketHashes[b] = await computeBucketHash(pairs)
    }
    const rootHash = await computeRootHash(bucketHashes)
    if (epoch === merkleEpoch) {
        merkleCache = { bucketHashes, rootHash }
    }
    return { bucketHashes, rootHash }
}

async function refreshDirtyBuckets(dirtyBuckets) {
    if (!dirtyBuckets || dirtyBuckets.size === 0) return
    merkleEpoch += 1
    const epoch = merkleEpoch
    const bucketsToRefresh = [...dirtyBuckets]
    broadcastMerkleMessage({ type: 'dirty-buckets', buckets: bucketsToRefresh })
    await enqueueMerkleOp(async () => {
        if (!merkleCache) return
        if (epoch !== merkleEpoch) {
            merkleCache = null
            pendingDirtyBuckets.clear()
            return
        }
        const allDirty = new Set(bucketsToRefresh)
        for (const b of pendingDirtyBuckets) allDirty.add(b)
        pendingDirtyBuckets.clear()
        const nextBuckets = [...merkleCache.bucketHashes]
        for (const b of allDirty) {
            if (b < 0 || b >= NUM_BUCKETS) continue
            const pairs = await readBucketKeyHashPairs(b)
            nextBuckets[b] = await computeBucketHash(pairs)
        }
        const rootHash = await computeRootHash(nextBuckets)
        if (epoch === merkleEpoch) {
            merkleCache = { bucketHashes: nextBuckets, rootHash }
        } else {
            merkleCache = null
            pendingDirtyBuckets.clear()
        }
    })
}

/**
 * Return cached O(1) `{ rootHash, bucketHashes }` without scanning `syncRecords`.
 */
export async function getSyncRootAndBuckets() {
    ensureMerkleChannel()
    return enqueueMerkleOp(async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
            if (!merkleCache) {
                const res = await initMerkleCacheNow()
                if (merkleCache) {
                    return {
                        rootHash: merkleCache.rootHash,
                        bucketHashes: [...merkleCache.bucketHashes],
                    }
                }
                if (attempt === 3) {
                    return {
                        rootHash: res.rootHash,
                        bucketHashes: [...res.bucketHashes],
                    }
                }
                continue
            }
            if (pendingDirtyBuckets.size > 0) {
                const epoch = merkleEpoch
                const toRefresh = [...pendingDirtyBuckets]
                pendingDirtyBuckets.clear()
                const nextBuckets = [...merkleCache.bucketHashes]
                for (const b of toRefresh) {
                    if (b < 0 || b >= NUM_BUCKETS) continue
                    const pairs = await readBucketKeyHashPairs(b)
                    nextBuckets[b] = await computeBucketHash(pairs)
                }
                const rootHash = await computeRootHash(nextBuckets)
                if (epoch === merkleEpoch) {
                    merkleCache = { bucketHashes: nextBuckets, rootHash }
                    return {
                        rootHash: merkleCache.rootHash,
                        bucketHashes: [...merkleCache.bucketHashes],
                    }
                }
                merkleCache = null
                pendingDirtyBuckets.clear()
                continue
            }
            return {
                rootHash: merkleCache.rootHash,
                bucketHashes: [...merkleCache.bucketHashes],
            }
        }
        const res = await initMerkleCacheNow()
        return {
            rootHash: res.rootHash,
            bucketHashes: [...res.bucketHashes],
        }
    })
}

/**
 * Return cached O(1) Merkle `rootHash`.
 */
export async function getSyncRootHash() {
    const { rootHash } = await getSyncRootAndBuckets()
    return rootHash
}

/**
 * Read `{ [key]: recHash }` for a single Merkle bucket (0..63) using the
 * IndexedDB `bucket` index.
 */
export async function getSyncBucketEntries(bucketIdx) {
    if (!Number.isInteger(bucketIdx) || bucketIdx < 0 || bucketIdx >= NUM_BUCKETS) return {}
    const pairs = await readBucketKeyHashPairs(bucketIdx)
    const map = {}
    for (const [k, h] of pairs) map[k] = h
    return map
}

export async function getSyncRecord(key) {
    if (!key) return null
    const stored = await withStore('syncRecords', 'readonly', store => store.get(key))
    return hydrateSyncRecord(key, stored)
}

/**
 * Point-read a specific set of keys in a single readonly IndexedDB transaction
 * (O(k) instead of O(N)).
 */
export async function getSyncRecordsByKeys(keys) {
    const unique = [...new Set((keys || []).filter(k => typeof k === 'string' && k))]
    const out = new Map()
    if (unique.length === 0) return out
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readonly')
        const store = tx.objectStore('syncRecords')
        for (const k of unique) {
            const req = store.get(k)
            req.onsuccess = () => {
                if (req.result) out.set(k, hydrateSyncRecord(k, req.result))
            }
        }
        tx.oncomplete = () => resolve(out)
        tx.onerror = () => reject(tx.error)
    })
}

/**
 * Stream `syncRecords` via an IndexedDB cursor with O(1) RAM.
 * `callback(record)` must be synchronous (return `false` to stop early).
 */
export async function forEachSyncRecord(callback, { prefix = null } = {}) {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readonly')
        const store = tx.objectStore('syncRecords')
        const range = prefix ? prefixRange(prefix) : undefined
        const req = range ? store.openCursor(range) : store.openCursor()
        req.onsuccess = e => {
            const cursor = e.target.result
            if (!cursor) return
            const keepGoing = callback(hydrateSyncRecord(cursor.key, cursor.value))
            if (keepGoing === false) return
            cursor.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
}

export async function getAllSyncRecords() {
    const db = await openDB()
    const tx = db.transaction('syncRecords', 'readonly')
    const entries = await readStoreEntries(tx.objectStore('syncRecords'))
    return entries.map(([key, stored]) => hydrateSyncRecord(key, stored))
}

export async function getSyncRecordsByPrefix(prefix) {
    if (!prefix) return getAllSyncRecords()
    const db = await openDB()
    const tx = db.transaction('syncRecords', 'readonly')
    const entries = await readStoreEntries(tx.objectStore('syncRecords'), prefixRange(prefix))
    return entries.map(([key, stored]) => hydrateSyncRecord(key, stored))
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
            out.push(hydrateSyncRecord(cursor.primaryKey, cursor.value))
            cursor.continue()
        }
        tx.onerror = () => reject(tx.error)
    })
}

export async function getLatestSyncSeq() {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['settings', 'syncRecords'], 'readonly')
        let storedSeq = 0
        let cursorSeq = 0
        const seqReq = tx.objectStore('settings').get('syncSeq')
        seqReq.onsuccess = () => {
            if (typeof seqReq.result === 'number' && Number.isFinite(seqReq.result) && seqReq.result > 0) {
                storedSeq = Math.floor(seqReq.result)
            }
        }
        const curReq = tx.objectStore('syncRecords').index('seq').openKeyCursor(null, 'prev')
        curReq.onsuccess = () => {
            const k = curReq.result?.key
            if (typeof k === 'number' && Number.isFinite(k) && k > 0) {
                cursorSeq = Math.floor(k)
            }
        }
        tx.oncomplete = () => resolve(Math.max(storedSeq, cursorSeq))
        tx.onerror = () => reject(tx.error)
    })
}

function hasAtomicSideEffects(opts) {
    if (!opts) return false
    return opts.syncSettings !== undefined
        || opts.gcState !== undefined
        || (Array.isArray(opts.deleteLocalBooks) && opts.deleteLocalBooks.length > 0)
        || (Array.isArray(opts.localBookUpdates) && opts.localBookUpdates.length > 0)
        || (Array.isArray(opts.deletePeerMetaIds) && opts.deletePeerMetaIds.length > 0)
        || Boolean(opts.clearAllPeerMeta)
        || Boolean(opts.clearPeerLastRemoteSeqs)
        || (Array.isArray(opts.clearPeerLastRemoteSeqIds) && opts.clearPeerLastRemoteSeqIds.length > 0)
}

function collectAtomicStoreNames(baseStores, opts = {}) {
    const stores = new Set(baseStores)
    if (opts.syncSettings !== undefined || opts.gcState !== undefined) {
        stores.add('settings')
    }
    if ((opts.deleteLocalBooks && opts.deleteLocalBooks.length > 0)
        || (opts.localBookUpdates && opts.localBookUpdates.length > 0)) {
        stores.add('localBooks')
    }
    if (opts.deleteLocalBooks && opts.deleteLocalBooks.length > 0) {
        stores.add('bookFiles')
    }
    if ((opts.deletePeerMetaIds && opts.deletePeerMetaIds.length > 0)
        || opts.clearAllPeerMeta
        || opts.clearPeerLastRemoteSeqs
        || (opts.clearPeerLastRemoteSeqIds && opts.clearPeerLastRemoteSeqIds.length > 0)) {
        stores.add('peerMeta')
    }
    return [...stores]
}

function applyAtomicSideEffects(tx, opts = {}, committedSeq = null) {
    if (opts.syncSettings !== undefined || opts.gcState !== undefined) {
        const settingsStore = tx.objectStore('settings')
        if (opts.syncSettings !== undefined) {
            const resolved = typeof opts.syncSettings === 'function'
                ? opts.syncSettings(committedSeq)
                : opts.syncSettings
            if (resolved !== undefined) settingsStore.put(resolved, 'sync')
        }
        if (opts.gcState !== undefined) {
            settingsStore.put(opts.gcState, 'gcState')
        }
    }
    const deletedBooks = new Set()
    if (opts.deleteLocalBooks && opts.deleteLocalBooks.length > 0) {
        const lbStore = tx.objectStore('localBooks')
        const bfStore = tx.objectStore('bookFiles')
        for (const ch of opts.deleteLocalBooks) {
            if (!ch) continue
            deletedBooks.add(ch)
            lbStore.delete(ch)
            bfStore.delete(ch)
        }
    }
    if (opts.localBookUpdates && opts.localBookUpdates.length > 0) {
        const lbStore = tx.objectStore('localBooks')
        for (const [ch, patch] of opts.localBookUpdates) {
            if (!ch || !patch || deletedBooks.has(ch)) continue
            const getReq = lbStore.get(ch)
            getReq.onsuccess = () => {
                const existing = { ...DEFAULT_LOCAL_BOOK, ...(getReq.result || {}) }
                lbStore.put(pickLocalBookFields({ ...existing, ...patch }), ch)
            }
        }
    }
    if (opts.clearAllPeerMeta) {
        tx.objectStore('peerMeta').clear()
    } else {
        const deletedPeers = new Set()
        if (opts.deletePeerMetaIds && opts.deletePeerMetaIds.length > 0) {
            const pmStore = tx.objectStore('peerMeta')
            for (const pid of opts.deletePeerMetaIds) {
                if (!pid) continue
                deletedPeers.add(pid)
                pmStore.delete(pid)
            }
        }
        if (opts.clearPeerLastRemoteSeqs) {
            const pmStore = tx.objectStore('peerMeta')
            pmStore.openCursor().onsuccess = e => {
                const c = e.target.result
                if (!c) return
                if (!deletedPeers.has(c.key)) {
                    const norm = normalizePeerMeta(c.value)
                    if (norm.lastRemoteSeq !== null) {
                        norm.lastRemoteSeq = null
                        c.update(norm)
                    }
                }
                c.continue()
            }
        } else if (opts.clearPeerLastRemoteSeqIds && opts.clearPeerLastRemoteSeqIds.length > 0) {
            const pmStore = tx.objectStore('peerMeta')
            for (const pid of opts.clearPeerLastRemoteSeqIds) {
                if (!pid || deletedPeers.has(pid)) continue
                const getReq = pmStore.get(pid)
                getReq.onsuccess = () => {
                    if (!getReq.result) return
                    const norm = normalizePeerMeta(getReq.result)
                    if (norm.lastRemoteSeq !== null) {
                        norm.lastRemoteSeq = null
                        pmStore.put(norm, pid)
                    }
                }
            }
        }
    }
}

/**
 * Atomically persist `settings['sync']` and/or `settings['gcState']` in a
 * single IndexedDB `readwrite` transaction.
 */
export async function saveSyncMetadata({ syncSettings = undefined, gcState = undefined } = {}) {
    if (syncSettings === undefined && gcState === undefined) return
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('settings', 'readwrite')
        const store = tx.objectStore('settings')
        if (syncSettings !== undefined) store.put(syncSettings, 'sync')
        if (gcState !== undefined) store.put(gcState, 'gcState')
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
}

/**
 * Atomically write a batch of SyncRecords with strictly monotonic `seq`
 * persisted in `settings['syncSeq']` (never regresses after compaction deletes),
 * precomputed `bucket`, and `recHash`, optionally alongside atomic deletes and
 * metadata/local-store updates in the same IndexedDB transaction, then
 * incrementally refresh only dirty buckets in the O(1) Merkle cache.
 */
export async function putSyncRecordsBatch(records, options = {}) {
    // Precompute bucket + recHash outside the IDB transaction so async SHA-256
    // never stalls or auto-commits the transaction.
    const prepared = []
    const dirtyBuckets = new Set()
    for (const r of records || []) {
        if (!r?.key) continue
        const bucket = bucketForKey(r.key)
        const recHash = await hashSyncRecord(r)
        prepared.push({ key: r.key, hlc: r.hlc, value: r.value, bucket, recHash })
        dirtyBuckets.add(bucket)
    }
    const validDeletes = Array.isArray(options.deleteKeys)
        ? options.deleteKeys.filter(Boolean)
        : []
    for (const k of validDeletes) dirtyBuckets.add(bucketForKey(k))
    const sideEffects = hasAtomicSideEffects(options)
    if (prepared.length === 0 && validDeletes.length === 0 && !sideEffects) {
        return { seq: await getLatestSyncSeq(), written: [] }
    }

    const db = await openDB()
    const baseStores = (prepared.length > 0 || validDeletes.length > 0)
        ? ['syncRecords', 'settings']
        : ['settings']
    const storeNames = collectAtomicStoreNames(baseStores, options)

    const result = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, 'readwrite')
        const settingsStore = tx.objectStore('settings')
        const written = []
        let nextSeq = 0

        if (prepared.length > 0) {
            const syncStore = tx.objectStore('syncRecords')
            const seqReq = settingsStore.get('syncSeq')
            seqReq.onsuccess = () => {
                const storedSeq = (typeof seqReq.result === 'number' && Number.isFinite(seqReq.result) && seqReq.result > 0)
                    ? Math.floor(seqReq.result)
                    : 0
                const curReq = syncStore.index('seq').openKeyCursor(null, 'prev')
                curReq.onsuccess = () => {
                    const k = curReq.result?.key
                    const cursorSeq = (typeof k === 'number' && Number.isFinite(k) && k > 0) ? Math.floor(k) : 0
                    nextSeq = Math.max(storedSeq, cursorSeq)
                    for (const p of prepared) {
                        nextSeq += 1
                        const stored = { seq: nextSeq, hlc: p.hlc, value: p.value, bucket: p.bucket, recHash: p.recHash }
                        syncStore.put(stored, p.key)
                        written.push({ key: p.key, seq: nextSeq, hlc: p.hlc, value: p.value })
                    }
                    for (const delKey of validDeletes) syncStore.delete(delKey)
                    settingsStore.put(nextSeq, 'syncSeq')
                    applyAtomicSideEffects(tx, options, nextSeq)
                }
            }
        } else {
            const seqReq = settingsStore.get('syncSeq')
            seqReq.onsuccess = () => {
                nextSeq = (typeof seqReq.result === 'number' && Number.isFinite(seqReq.result) && seqReq.result > 0)
                    ? Math.floor(seqReq.result)
                    : 0
                if (validDeletes.length > 0) {
                    const syncStore = tx.objectStore('syncRecords')
                    for (const delKey of validDeletes) syncStore.delete(delKey)
                }
                applyAtomicSideEffects(tx, options, nextSeq)
            }
        }
        tx.oncomplete = () => resolve({ seq: nextSeq, written })
        tx.onerror = () => reject(tx.error)
    })

    if (dirtyBuckets.size > 0) {
        await refreshDirtyBuckets(dirtyBuckets)
    }
    return result
}

export async function deleteSyncRecord(key) {
    if (!key) return
    await withStore('syncRecords', 'readwrite', store => store.delete(key))
    await refreshDirtyBuckets(new Set([bucketForKey(key)]))
}

export async function deleteSyncRecordsBatch(keys, options = {}) {
    const valid = (keys || []).filter(Boolean)
    const sideEffects = hasAtomicSideEffects(options)
    if (valid.length === 0 && !sideEffects) return 0
    const dirtyBuckets = new Set()
    for (const k of valid) dirtyBuckets.add(bucketForKey(k))
    const storeNames = collectAtomicStoreNames(valid.length > 0 ? ['syncRecords'] : [], options)
    const db = await openDB()
    await new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, 'readwrite')
        if (valid.length > 0) {
            const store = tx.objectStore('syncRecords')
            for (const k of valid) store.delete(k)
        }
        applyAtomicSideEffects(tx, options, null)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
    if (dirtyBuckets.size > 0) {
        await refreshDirtyBuckets(dirtyBuckets)
    }
    return valid.length
}

export async function replaceSyncRecordsBatch(records, options = {}) {
    const prepared = []
    const bucketPairs = Array.from({ length: NUM_BUCKETS }, () => [])
    const dedup = new Map()
    for (const r of records || []) {
        if (!r?.key) continue
        dedup.set(r.key, r)
    }
    for (const r of dedup.values()) {
        const bucket = bucketForKey(r.key)
        const recHash = await hashSyncRecord(r)
        prepared.push({ key: r.key, hlc: r.hlc, value: r.value, bucket, recHash })
        bucketPairs[bucket].push([r.key, recHash])
    }

    const db = await openDB()
    const storeNames = collectAtomicStoreNames(['syncRecords', 'settings'], options)
    const result = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('syncRecords')
        const settingsStore = tx.objectStore('settings')
        store.clear()
        let nextSeq = 0
        const written = []
        for (const p of prepared) {
            nextSeq += 1
            const stored = { seq: nextSeq, hlc: p.hlc, value: p.value, bucket: p.bucket, recHash: p.recHash }
            store.put(stored, p.key)
            written.push({ key: p.key, seq: nextSeq, hlc: p.hlc, value: p.value })
        }
        settingsStore.put(nextSeq, 'syncSeq')
        applyAtomicSideEffects(tx, options, nextSeq)
        tx.oncomplete = () => resolve({ seq: nextSeq, written })
        tx.onerror = () => reject(tx.error)
    })

    // Recompute O(1) Merkle cache directly from the newly written set
    merkleEpoch += 1
    const epoch = merkleEpoch
    pendingDirtyBuckets.clear()
    broadcastMerkleMessage({ type: 'reset' })
    await enqueueMerkleOp(async () => {
        if (epoch !== merkleEpoch) {
            merkleCache = null
            pendingDirtyBuckets.clear()
            return
        }
        const bucketHashes = new Array(NUM_BUCKETS)
        for (let b = 0; b < NUM_BUCKETS; b++) {
            bucketHashes[b] = await computeBucketHash(bucketPairs[b])
        }
        const rootHash = await computeRootHash(bucketHashes)
        if (epoch === merkleEpoch) {
            merkleCache = { bucketHashes, rootHash }
        } else {
            merkleCache = null
            pendingDirtyBuckets.clear()
        }
    })
    return result
}

// -----------------------------------------------------------------------------
// Books (Projected from `syncRecords` book:* + `localBooks`) & `bookFiles`
// -----------------------------------------------------------------------------

function assembleBook(contentHash, group, localState) {
    if (!group?.meta || group.delete?.value?.purged) return null
    const metaVal = normalizeBookMetaValue(group.meta.value)
    const compRec = group.completed || null
    const coverRec = group.cover || null
    const delRec = group.delete || null

    let deleteState = null
    if (delRec?.value) {
        const proposedBy = delRec.value.proposedBy || ''
        const proposedAt = Number(delRec.value.proposedAt) || 0
        const cancelledAt = Number(delRec.value.cancelledAt) || 0
        const pKey = proposedAt > 0 ? `${proposedBy}:${proposedAt}` : ''
        const ackedBy = []
        if (pKey) {
            if (proposedBy) ackedBy.push(proposedBy)
            for (const [devId, ackRec] of group.delAcks || []) {
                if (ackRec.value?.acked && ackRec.value?.proposalKey === pKey) {
                    ackedBy.push(devId)
                }
            }
        }
        deleteState = normalizeDeleteState({ proposedBy, proposedAt, cancelledAt, ackedBy })
    }

    const local = { ...DEFAULT_LOCAL_BOOK, ...(localState || {}) }
    return {
        id: contentHash,
        contentHash,
        title: metaVal.title,
        author: metaVal.author,
        fileName: metaVal.fileName,
        fileSize: metaVal.fileSize,
        mimeType: metaVal.mimeType,
        addedAt: metaVal.addedAt,
        metaHlc: group.meta.hlc,
        completed: Boolean(compRec?.value?.completed),
        completedHlc: compRec?.hlc || { wall: 0, counter: 0, node: '' },
        coverHash: coverRec?.value?.coverHash || null,
        coverHlc: coverRec?.hlc || { wall: 0, counter: 0, node: '' },
        deleteState,
        ...local,
        lastOpenedAt: local.lastOpenedAt || metaVal.addedAt || 0,
    }
}

function groupBookSyncEntries(entries) {
    const byHash = new Map()
    for (const [key, stored] of entries) {
        const p = parseSyncKey(key)
        if (!p) continue
        if (p.kind === 'book') {
            let g = byHash.get(p.contentHash)
            if (!g) { g = { delAcks: [] }; byHash.set(p.contentHash, g) }
            g[p.field] = stored
        } else if (p.kind === 'bookDelAck') {
            let g = byHash.get(p.contentHash)
            if (!g) { g = { delAcks: [] }; byHash.set(p.contentHash, g) }
            g.delAcks.push([p.deviceId, stored])
        }
    }
    return byHash
}

export async function getAllBookRecords() {
    const db = await openDB()
    const tx = db.transaction(['syncRecords', 'localBooks'], 'readonly')
    const [syncEntries, localEntries] = await Promise.all([
        readStoreEntries(tx.objectStore('syncRecords'), prefixRange('book:')),
        readStoreEntries(tx.objectStore('localBooks')),
    ])
    const localMap = new Map(localEntries)
    const grouped = groupBookSyncEntries(syncEntries)
    const books = []
    for (const [ch, group] of grouped) {
        const book = assembleBook(ch, group, localMap.get(ch))
        if (book) books.push(book)
    }
    return books.sort((a, b) => (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0))
}

export async function getAllBooks() {
    const books = await getAllBookRecords()
    return books.filter(b => !b.hiddenLocally)
}

export async function getBook(contentHash) {
    if (!contentHash) return null
    const db = await openDB()
    const tx = db.transaction(['syncRecords', 'localBooks'], 'readonly')
    const [syncEntries, localState] = await Promise.all([
        readStoreEntries(tx.objectStore('syncRecords'), prefixRange(`book:${contentHash}:`)),
        new Promise((resolve, reject) => {
            const req = tx.objectStore('localBooks').get(contentHash)
            req.onsuccess = () => resolve(req.result || null)
            req.onerror = () => reject(req.error)
        }),
    ])
    const grouped = groupBookSyncEntries(syncEntries)
    return assembleBook(contentHash, grouped.get(contentHash), localState)
}

export async function getLocalBook(contentHash) {
    if (!contentHash) return null
    const rec = await withStore('localBooks', 'readonly', store => store.get(contentHash))
    return rec ? { ...DEFAULT_LOCAL_BOOK, ...rec } : null
}

export async function getAllLocalBookHashes() {
    return withStore('localBooks', 'readonly', store => store.getAllKeys())
}

function pickLocalBookFields(obj) {
    const out = {}
    for (const k of LOCAL_BOOK_KEYS) {
        if (obj[k] !== undefined) out[k] = obj[k]
    }
    return out
}

export async function updateLocalBook(contentHash, updates) {
    if (!contentHash) return null
    const db = await openDB()
    await new Promise((resolve, reject) => {
        const tx = db.transaction('localBooks', 'readwrite')
        const store = tx.objectStore('localBooks')
        const getReq = store.get(contentHash)
        getReq.onsuccess = () => {
            const existing = { ...DEFAULT_LOCAL_BOOK, ...(getReq.result || {}) }
            const patch = typeof updates === 'function' ? updates(existing) : updates
            if (!patch) return
            const next = pickLocalBookFields({ ...existing, ...patch })
            store.put(next, contentHash)
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
    return getBook(contentHash)
}

export async function deleteLocalBook(contentHash) {
    if (!contentHash) return
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['localBooks', 'bookFiles'], 'readwrite')
        tx.objectStore('localBooks').delete(contentHash)
        tx.objectStore('bookFiles').delete(contentHash)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
}

export async function deleteBookCompletely(contentHash) {
    if (!contentHash) return
    const db = await openDB()
    const prefixes = [`book:${contentHash}:`, `pos:${contentHash}:`, `bm:${contentHash}:`]
    const keysToDelete = []
    {
        const tx = db.transaction('syncRecords', 'readonly')
        const store = tx.objectStore('syncRecords')
        const lists = await Promise.all(prefixes.map(pfx => new Promise((resolve, reject) => {
            const req = store.getAllKeys(prefixRange(pfx))
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
        })))
        for (const list of lists) keysToDelete.push(...list)
    }
    const dirtyBuckets = new Set()
    for (const k of keysToDelete) dirtyBuckets.add(bucketForKey(k))
    await new Promise((resolve, reject) => {
        const tx = db.transaction(['syncRecords', 'localBooks', 'bookFiles'], 'readwrite')
        const syncStore = tx.objectStore('syncRecords')
        for (const k of keysToDelete) syncStore.delete(k)
        tx.objectStore('localBooks').delete(contentHash)
        tx.objectStore('bookFiles').delete(contentHash)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
    await refreshDirtyBuckets(dirtyBuckets)
}

export async function getBookFile(contentHash) {
    if (!contentHash) return null
    const blob = await withStore('bookFiles', 'readonly', store => store.get(contentHash))
    return blob || null
}

export async function saveBookFile(contentHash, fileBlob) {
    if (!contentHash || !fileBlob) return
    return withStore('bookFiles', 'readwrite', store => store.put(fileBlob, contentHash))
}

export async function deleteBookFile(contentHash) {
    if (!contentHash) return
    return withStore('bookFiles', 'readwrite', store => store.delete(contentHash))
}

// -----------------------------------------------------------------------------
// Positions (Projected directly from `syncRecords` pos:*)
// -----------------------------------------------------------------------------

function toPositionView(contentHash, deviceId, stored) {
    if (!stored || stored.value?.deleted) return null
    const val = normalizePositionValue(stored.value)
    if (!val.cfi) return null
    return {
        contentHash,
        deviceId,
        ...val,
        hlc: stored.hlc,
    }
}

export async function getAllPositions() {
    const recs = await getSyncRecordsByPrefix('pos:')
    const out = []
    for (const r of recs) {
        const p = parseSyncKey(r.key)
        if (p?.kind !== 'position') continue
        const view = toPositionView(p.contentHash, p.deviceId, r)
        if (view) out.push(view)
    }
    return out
}

export async function getPositionsForBook(contentHash) {
    if (!contentHash) return []
    const recs = await getSyncRecordsByPrefix(`pos:${contentHash}:`)
    const out = []
    for (const r of recs) {
        const p = parseSyncKey(r.key)
        if (p?.kind !== 'position') continue
        const view = toPositionView(p.contentHash, p.deviceId, r)
        if (view) out.push(view)
    }
    return out
}

export async function getPosition(contentHash, deviceId) {
    if (!contentHash || !deviceId) return null
    const rec = await getSyncRecord(`pos:${contentHash}:${deviceId}`)
    return toPositionView(contentHash, deviceId, rec)
}

// -----------------------------------------------------------------------------
// Bookmarks (Projected directly from `syncRecords` bm:*)
// -----------------------------------------------------------------------------

function toBookmarkView(contentHash, cfi, stored) {
    if (!stored) return null
    return {
        contentHash,
        cfi,
        ...normalizeBookmarkValue(stored.value),
        hlc: stored.hlc,
    }
}

export async function getAllBookmarks({ includeDeleted = false } = {}) {
    const recs = await getSyncRecordsByPrefix('bm:')
    const out = []
    for (const r of recs) {
        const p = parseSyncKey(r.key)
        if (p?.kind !== 'bookmark') continue
        const bm = toBookmarkView(p.contentHash, p.cfi, r)
        if (bm && (includeDeleted || !bm.deleted)) out.push(bm)
    }
    return out
}

export async function getBookmarksForBook(contentHash, { includeDeleted = false } = {}) {
    if (!contentHash) return []
    const recs = await getSyncRecordsByPrefix(`bm:${contentHash}:`)
    const out = []
    for (const r of recs) {
        const p = parseSyncKey(r.key)
        if (p?.kind !== 'bookmark') continue
        const bm = toBookmarkView(p.contentHash, p.cfi, r)
        if (bm && (includeDeleted || !bm.deleted)) out.push(bm)
    }
    return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
}

export async function getBookmark(contentHash, cfi) {
    if (!contentHash || !cfi) return null
    const rec = await getSyncRecord(`bm:${contentHash}:${cfi}`)
    return toBookmarkView(contentHash, cfi, rec)
}

// -----------------------------------------------------------------------------
// Devices (Projected from `syncRecords` dev:* + `peerMeta`)
// -----------------------------------------------------------------------------

function assembleDevice(deviceId, group, meta) {
    if (!group || (!group.member && !group.profile && !group.relay)) return null
    const active = Boolean(group.member?.value?.active)
    const memberWall = Number(group.member?.hlc?.wall) || 0
    const relayUrl = String(group.relay?.value?.relayUrl || '')
    return {
        deviceId,
        active,
        addedAt: active ? Math.max(memberWall, 1) : 0,
        removedAt: active ? 0 : Math.max(memberWall, 1),
        name: group.profile?.value?.name || 'Paired Device',
        color: group.profile?.value?.color || '',
        profileHlc: group.profile?.hlc || { wall: 0, counter: 0, node: '' },
        relayUrl,
        relayUpdatedAt: relayUrl ? (Number(group.relay?.hlc?.wall) || 0) : 0,
        isGateway: Boolean(group.profile?.value?.isGateway),
        lastSeenAt: Number(meta?.lastSeenAt) || 0,
    }
}

function groupDeviceSyncEntries(entries) {
    const byId = new Map()
    for (const [key, stored] of entries) {
        const p = parseSyncKey(key)
        if (p?.kind !== 'device') continue
        let g = byId.get(p.deviceId)
        if (!g) { g = {}; byId.set(p.deviceId, g) }
        g[p.field] = stored
    }
    return byId
}

export async function getAllDeviceRecords() {
    const db = await openDB()
    const tx = db.transaction(['syncRecords', 'peerMeta'], 'readonly')
    const [syncEntries, metaEntries] = await Promise.all([
        readStoreEntries(tx.objectStore('syncRecords'), prefixRange('dev:')),
        readStoreEntries(tx.objectStore('peerMeta')),
    ])
    const metaMap = new Map(metaEntries)
    const grouped = groupDeviceSyncEntries(syncEntries)
    const devices = []
    for (const [devId, group] of grouped) {
        const dev = assembleDevice(devId, group, metaMap.get(devId))
        if (dev) devices.push(dev)
    }
    return devices.sort((a, b) => (b.lastSeenAt || b.addedAt || 0) - (a.lastSeenAt || a.addedAt || 0))
}

export async function getActiveDevices() {
    const devices = await getAllDeviceRecords()
    return devices.filter(d => d.active)
}

export async function getDeviceRecord(deviceId) {
    if (!deviceId) return null
    const db = await openDB()
    const tx = db.transaction(['syncRecords', 'peerMeta'], 'readonly')
    const [syncEntries, meta] = await Promise.all([
        readStoreEntries(tx.objectStore('syncRecords'), prefixRange(`dev:${deviceId}:`)),
        new Promise((resolve, reject) => {
            const req = tx.objectStore('peerMeta').get(deviceId)
            req.onsuccess = () => resolve(req.result || null)
            req.onerror = () => reject(req.error)
        }),
    ])
    const grouped = groupDeviceSyncEntries(syncEntries)
    return assembleDevice(deviceId, grouped.get(deviceId), meta)
}

export async function getAllPeerRecords(selfDeviceId = null) {
    const all = await getAllDeviceRecords()
    return selfDeviceId ? all.filter(d => d.deviceId !== selfDeviceId) : all
}

export async function getAllPeers(selfDeviceId = null) {
    const all = await getAllPeerRecords(selfDeviceId)
    return all.filter(d => d.active)
}

export async function getPeer(deviceId) {
    const d = await getDeviceRecord(deviceId)
    return d?.active ? d : null
}

export async function getAllPeerMetaIds() {
    return withStore('peerMeta', 'readonly', store => store.getAllKeys())
}

export async function getAllPeerMeta() {
    const db = await openDB()
    const tx = db.transaction('peerMeta', 'readonly')
    const entries = await readStoreEntries(tx.objectStore('peerMeta'))
    const map = new Map()
    for (const [devId, raw] of entries) {
        if (devId) map.set(devId, normalizePeerMeta(raw))
    }
    return map
}

export async function getPeerMeta(deviceId) {
    if (!deviceId) return null
    const raw = await withStore('peerMeta', 'readonly', store => store.get(deviceId))
    return raw ? normalizePeerMeta(raw) : null
}

export async function updatePeerMeta(deviceId, updates) {
    if (!deviceId) return null
    const db = await openDB()
    let saved = null
    await new Promise((resolve, reject) => {
        const tx = db.transaction('peerMeta', 'readwrite')
        const store = tx.objectStore('peerMeta')
        const req = store.get(deviceId)
        req.onsuccess = () => {
            const existing = normalizePeerMeta(req.result)
            const patch = typeof updates === 'function' ? updates(existing) : updates
            if (!patch) {
                saved = existing
                return
            }
            saved = normalizePeerMeta({ ...existing, ...patch })
            store.put(saved, deviceId)
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
    return saved
}

export async function clearPeerLastRemoteSeqs() {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('peerMeta', 'readwrite')
        const store = tx.objectStore('peerMeta')
        store.openCursor().onsuccess = e => {
            const c = e.target.result
            if (!c) return
            const norm = normalizePeerMeta(c.value)
            if (norm.lastRemoteSeq !== null) {
                norm.lastRemoteSeq = null
                c.update(norm)
            }
            c.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
}

export async function setPeerLastSeen(deviceId, lastSeenAt) {
    if (!deviceId) return
    const ts = Number.isFinite(lastSeenAt) && lastSeenAt > 0 ? Math.floor(lastSeenAt) : 0
    return updatePeerMeta(deviceId, { lastSeenAt: ts })
}

export async function deletePeerMeta(deviceId) {
    if (!deviceId) return
    return withStore('peerMeta', 'readwrite', store => store.delete(deviceId))
}

export async function clearAllPeerMeta() {
    return withStore('peerMeta', 'readwrite', store => store.clear())
}

// -----------------------------------------------------------------------------
// Themes, Fonts, Font Blobs & Cover Blobs
// -----------------------------------------------------------------------------

export async function getAllThemeRecords() {
    const recs = await getSyncRecordsByPrefix('theme:')
    const out = []
    for (const r of recs) {
        const p = parseSyncKey(r.key)
        if (p?.kind !== 'theme') continue
        out.push({ id: p.id, ...normalizeThemeValue(r.value), hlc: r.hlc })
    }
    return out
}

export async function getActiveThemes() {
    const all = await getAllThemeRecords()
    return all.filter(t => !t.deleted)
}

export async function getThemeRecord(id) {
    if (!id) return null
    const r = await getSyncRecord(`theme:${id}`)
    return r ? { id, ...normalizeThemeValue(r.value), hlc: r.hlc } : null
}

export async function getAllFontRecords() {
    const recs = await getSyncRecordsByPrefix('font:')
    const out = []
    for (const r of recs) {
        const p = parseSyncKey(r.key)
        if (p?.kind !== 'font') continue
        out.push({ id: p.id, ...normalizeFontValue(r.value), hlc: r.hlc })
    }
    return out
}

export async function getActiveFonts() {
    const all = await getAllFontRecords()
    return all.filter(f => !f.deleted)
}

export async function getFontRecord(id) {
    if (!id) return null
    const r = await getSyncRecord(`font:${id}`)
    return r ? { id, ...normalizeFontValue(r.value), hlc: r.hlc } : null
}

export async function getAllFontBlobHashes() {
    return withStore('fontBlobs', 'readonly', store => store.getAllKeys())
}

export async function getFontBlob(blobHash) {
    if (!blobHash) return null
    const blob = await withStore('fontBlobs', 'readonly', store => store.get(blobHash))
    return (blob instanceof Blob && blob.size > 0) ? blob : null
}

export async function hasFontBlob(blobHash) {
    if (!blobHash) return false
    const key = await withStore('fontBlobs', 'readonly', store => store.getKey(blobHash))
    return key !== undefined
}

export async function saveFontBlob(blobHash, blobOrBytes, mimeType = '') {
    if (!blobHash || !blobOrBytes) return
    let blob
    if (blobOrBytes instanceof Blob) {
        const resolved = mimeType || blobOrBytes.type || 'application/octet-stream'
        blob = blobOrBytes.type === resolved ? blobOrBytes : new Blob([blobOrBytes], { type: resolved })
    } else if (blobOrBytes instanceof Uint8Array || blobOrBytes instanceof ArrayBuffer) {
        const bytes = blobOrBytes instanceof Uint8Array ? blobOrBytes : new Uint8Array(blobOrBytes)
        const resolved = mimeType || (isFontBundleBytes(bytes) ? FONT_BUNDLE_MIME : detectFontMime(bytes))
        blob = new Blob([bytes], { type: resolved })
    } else {
        return
    }
    return withStore('fontBlobs', 'readwrite', store => store.put(blob, blobHash))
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
            kind: f.kind,
            blobHash: f.blobHash,
            blobSize: f.blobSize,
        }))
}

export async function getAllCoverBlobHashes() {
    return withStore('coverBlobs', 'readonly', store => store.getAllKeys())
}

export async function getCoverBlob(coverHash) {
    if (!coverHash) return null
    const blob = await withStore('coverBlobs', 'readonly', store => store.get(coverHash))
    return (blob instanceof Blob && blob.size > 0) ? blob : null
}

export async function hasCoverBlob(coverHash) {
    if (!coverHash) return false
    const key = await withStore('coverBlobs', 'readonly', store => store.getKey(coverHash))
    return key !== undefined
}

export async function saveCoverBlob(coverHash, blobOrBytes, mimeType = 'image/webp') {
    if (!coverHash || !blobOrBytes) return
    let blob
    if (blobOrBytes instanceof Blob) {
        const resolved = mimeType || blobOrBytes.type || 'image/webp'
        blob = blobOrBytes.type === resolved ? blobOrBytes : new Blob([blobOrBytes], { type: resolved })
    } else if (blobOrBytes instanceof Uint8Array || blobOrBytes instanceof ArrayBuffer) {
        const bytes = blobOrBytes instanceof Uint8Array ? blobOrBytes : new Uint8Array(blobOrBytes)
        blob = new Blob([bytes], { type: mimeType || 'image/webp' })
    } else {
        return
    }
    return withStore('coverBlobs', 'readwrite', store => store.put(blob, coverHash))
}

export async function deleteCoverBlob(coverHash) {
    if (!coverHash) return
    return withStore('coverBlobs', 'readwrite', store => store.delete(coverHash))
}

// -----------------------------------------------------------------------------
// Per-Device Settings & Group Config (Projected directly from `syncRecords`)
// -----------------------------------------------------------------------------

export async function getAllDeviceSettings() {
    const recs = await getSyncRecordsByPrefix('settings:')
    const out = []
    for (const r of recs) {
        const p = parseSyncKey(r.key)
        if (p?.kind !== 'settings') continue
        out.push({
            deviceId: p.deviceId,
            settings: r.value && typeof r.value === 'object' ? r.value : {},
            hlc: r.hlc,
        })
    }
    return out
}

export async function getDeviceSettingsRecord(deviceId) {
    if (!deviceId) return null
    const r = await getSyncRecord(`settings:${deviceId}`)
    return r ? { deviceId, settings: r.value && typeof r.value === 'object' ? r.value : {}, hlc: r.hlc } : null
}

export async function getGroupConfig() {
    const r = await getSyncRecord('group:config')
    return r ? { ...normalizeGroupConfigValue(r.value), hlc: r.hlc } : null
}

// -----------------------------------------------------------------------------
// Local Singleton Settings (Out-of-line keys in `settings` store)
// -----------------------------------------------------------------------------

export async function getSettings() {
    const [stored, themes, fonts] = await Promise.all([
        withStore('settings', 'readonly', store => store.get('reader')),
        getActiveThemes(),
        getAvailableCustomFonts(),
    ])
    const raw = { ...DEFAULT_SETTINGS, ...(stored || {}) }
    raw.customThemes = themes.map(({ id, name, bg, fg, pageMuted, menuBg, menuFg, menuMuted, menuActive, accent, accentMenu, ok, okText, error, errorText, syncConnected, syncOnline, syncOffline }) => ({
        id, name, bg, fg, pageMuted, menuBg, menuFg, menuMuted, menuActive, accent, accentMenu, ok, okText, error, errorText, syncConnected, syncOnline, syncOffline,
    }))
    raw.customFonts = fonts
    return raw
}

export async function saveSettings(settings) {
    const toStore = { ...settings }
    delete toStore.customThemes
    delete toStore.customFonts
    return withStore('settings', 'readwrite', store => store.put(toStore, 'reader'))
}

export async function getSyncSettings() {
    const stored = await withStore('settings', 'readonly', store => store.get('sync'))
    return { ...DEFAULT_SYNC_SETTINGS, ...(stored || {}) }
}

export async function saveSyncSettings(syncSettings) {
    return withStore('settings', 'readwrite', store => store.put(syncSettings, 'sync'))
}

export async function getGcState() {
    const stored = await withStore('settings', 'readonly', store => store.get('gcState'))
    return stored || null
}

export async function saveGcState(gcState) {
    return withStore('settings', 'readwrite', store => store.put(gcState, 'gcState'))
}
