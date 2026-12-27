import {
    getAllBookRecords,
    getBook,
    getBookByContentHash,
    saveBook,
    updateBookProgress,
    deleteBook,
    deleteBookRecordOnly,
    getBookFile,
    saveBookFile,
    deleteBookFile,
    getAllPositions,
    getPositionsForBook,
    getPosition,
    savePosition,
    deletePosition,
    rekeyBookPositionsAndBookmarks,
    getAllBookmarks,
    getBookmark,
    saveBookmark,
    deleteBookmark,
    getAllDeviceRecords,
    getAllPeers,
    getDeviceRecord,
    getPeer,
    saveDevice,
    deleteDevice,
    getAllThemeRecords,
    getThemeRecord,
    saveThemeRecord,
    deleteThemeRecord,
    getAllFontRecords,
    getFontRecord,
    saveFontRecord,
    deleteFontRecord,
    getFontBlobRecord,
    getFontBlob,
    hasFontBlob,
    saveFontBlob,
    deleteFontBlob,
    getAllFontBlobHashes,
    getAllDeviceSettings,
    getDeviceSettingsRecord,
    saveDeviceSettingsRecord,
    deleteDeviceSettingsRecord,
    getRawReaderSettings,
    saveSettings,
    getSyncSettings,
    saveSyncSettings,
    getGroupConfig,
    saveGroupConfig,
    getGcState,
    saveGcState,
    getSyncRecord,
    getAllSyncRecords,
    getSyncRecordsByPrefix,
    getSyncRecordsSinceSeq,
    getLatestSyncSeq,
    putSyncRecordsBatch,
    deleteSyncRecord,
    deleteSyncRecordsBatch,
    replaceSyncRecordsBatch,
    clearSyncRecords,
    getCoverBlob,
    hasCoverBlob,
    saveCoverBlob,
    deleteCoverBlob,
    getAllCoverBlobHashes,
} from './db.js'
import {
    PROTOCOL_VERSION,
    sha256Hex,
    hlcCompare,
    hlcTick,
    hlcMax,
    hlcIsZero,
    hlcTickMonotonic,
    mergeSyncRecord,
    computeLocalFilesHash,
    computeSyncStateHashes,
    Keys,
    parseSyncKey,
    isDeviceActive,
    normalizeDeleteState,
    isBookGloballyDeleted,
    deleteProposalKey,
    deriveInitialGroupId,
    genCompare,
    normalizeGcState,
    encodeGcState,
    encodeGcData,
    decodeGcDataWithMeta,
    computeGcStateHash,
    pruneRetiredSeenRows,
    mergeGcStateSameGen,
    recordSelfLocalWrite,
    advanceSelfSeenFromPeer,
    advanceGcFloor,
    computeCompactedFloor,
    isHlcAtOrBelowFloor,
    isPurgeableTombstone,
    bookContentHashFromKey,
    isBookAuxiliaryKey,
    isBlockedByPurgedBook,
    findBooksReadyForPurgeStep1,
    computeCompactionDeletes,
    normalizeThemeValue,
    normalizeFontValue,
    normalizeBookMetaValue,
    normalizePositionValue,
    normalizeBookmarkValue,
    normalizeGroupConfigValue,
    extractSyncableReaderSettings,
    reconcileBookActivePosition,
    FONT_BUNDLE_MIME,
    detectFontMime,
    decodeDataUrlToBytes,
    isFontBundleBytes,
    packLegacyCssWithDataUrls,
} from './sync-model.js'
import { GatewayNode, importEd25519Key } from './gw-transport.js'

const PAIRING_PREFIX = 'reader-pair:v2:'
const PAIRING_TTL_MS = 5 * 60 * 1000
const RECONNECT_INTERVAL_MS = 15 * 60 * 1000
const PROGRESS_DEBOUNCE_MS = 3_000
const SETTINGS_DEBOUNCE_MS = 2_000
const RECORD_BATCH_SIZE = 200

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

let wasmModulePromise = null
async function loadWasmModule() {
    if (!wasmModulePromise) {
        wasmModulePromise = (async () => {
            const mod = await import('../sync-wasm/pkg/ebookreader_sync_wasm.js')
            await mod.default()
            return mod
        })()
    }
    return wasmModulePromise
}

function toBase64Url(str) {
    const bytes = TEXT_ENCODER.encode(str)
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4)
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + pad)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return TEXT_DECODER.decode(bytes)
}

function randomSecretBase64Url(len = 16) {
    const buf = new Uint8Array(len)
    crypto.getRandomValues(buf)
    let bin = ''
    for (const b of buf) bin += String.fromCharCode(b)
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
    return diff === 0
}

function stripSeq(rec) {
    return { key: rec.key, hlc: rec.hlc, value: rec.value }
}

export function isOnMobileData() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection
    if (!conn) return false
    if (conn.type === 'cellular') return true
    if (conn.saveData) return true
    return false
}

export function guessDefaultDeviceName() {
    const ua = navigator.userAgent || ''
    let os = 'Device'
    if (/Android/i.test(ua)) os = 'Android'
    else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS'
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS'
    else if (/Windows/i.test(ua)) os = 'Windows'
    else if (/Linux/i.test(ua)) os = 'Linux'

    let browser = 'Browser'
    if (/Edg\//i.test(ua)) browser = 'Edge'
    else if (/Firefox\//i.test(ua)) browser = 'Firefox'
    else if (/Chrome\//i.test(ua)) browser = 'Chrome'
    else if (/Safari/i.test(ua)) browser = 'Safari'

    return `${os} · ${browser}`
}

export function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B'
    const units = ['B', 'KB', 'MB', 'GB']
    let idx = 0
    let val = bytes
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024
        idx++
    }
    return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

export function formatRelativeTime(ts) {
    if (!ts) return 'never'
    const diff = Date.now() - ts
    if (diff < 60_000) return 'just now'
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
    if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`
    return new Date(ts).toLocaleDateString()
}

export function parsePairingCode(raw) {
    const trimmed = (raw || '').replace(/\s+/g, '')
    if (!trimmed.startsWith(PAIRING_PREFIX)) {
        if (trimmed.startsWith('reader-pair:v1:')) {
            throw new Error(`This is a v1 sync code — please update the other device to sync v${PROTOCOL_VERSION}`)
        }
        throw new Error('Invalid sync code format')
    }
    let parsed
    try {
        parsed = JSON.parse(fromBase64Url(trimmed.slice(PAIRING_PREFIX.length)))
    } catch {
        throw new Error('Could not decode sync code')
    }
    if (!parsed || parsed.v !== PROTOCOL_VERSION || !parsed.id || !parsed.s) {
        throw new Error(`Incomplete or incompatible sync code (expected v${PROTOCOL_VERSION})`)
    }
    return {
        endpointId: String(parsed.id),
        relayUrl: parsed.r ? String(parsed.r) : '',
        secret: String(parsed.s),
        deviceName: parsed.n ? String(parsed.n) : 'Peer Device',
        deviceColor: parsed.c ? String(parsed.c) : '',
        isGateway: Boolean(parsed.g),
        customRelay: Boolean(parsed.cr),
        gatewayUrl: parsed.gwl ? String(parsed.gwl).trim() : (parsed.gw ? String(parsed.gw).trim() : ''),
        gatewayShared: Boolean(parsed.gw && !parsed.gwl),
    }
}

function normalizeRelayUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '')
}

/**
 * Compress a cover Blob or legacy data URL into a lightweight binary WebP/JPEG
 * thumbnail (~20-60 KB) and return `{ blob, bytes, mimeType, hash }` (SHA-256
 * of raw bytes, zero Base64 overhead).
 */
export async function compressCoverForSync(coverBlobOrDataUrl) {
    if (!coverBlobOrDataUrl) return null
    const isBlob = coverBlobOrDataUrl instanceof Blob
    const isDataUrl = typeof coverBlobOrDataUrl === 'string' && coverBlobOrDataUrl.startsWith('data:image/')
    if (!isBlob && !isDataUrl) return null

    let objectUrl = null
    try {
        const src = isBlob ? (objectUrl = URL.createObjectURL(coverBlobOrDataUrl)) : coverBlobOrDataUrl
        const img = new Image()
        await new Promise((resolve, reject) => {
            img.onload = resolve
            img.onerror = reject
            img.src = src
        })
        const maxH = 480
        const scale = img.naturalHeight > maxH ? maxH / img.naturalHeight : 1
        const w = Math.max(1, Math.round(img.naturalWidth * scale))
        const h = Math.max(1, Math.round(img.naturalHeight * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, w, h)

        const blob = await new Promise(resolve => {
            canvas.toBlob(b => {
                if (b && b.size > 0) resolve(b)
                else canvas.toBlob(resolve, 'image/jpeg', 0.82)
            }, 'image/webp', 0.82)
        })
        if (!blob) throw new Error('toBlob returned null')
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const hash = await sha256Hex(bytes)
        const mimeType = blob.type || 'image/jpeg'
        return { blob, bytes, mimeType, hash }
    } catch {
        try {
            if (isBlob) {
                const bytes = new Uint8Array(await coverBlobOrDataUrl.arrayBuffer())
                if (!bytes.byteLength) return null
                const mimeType = coverBlobOrDataUrl.type || 'image/jpeg'
                const hash = await sha256Hex(bytes)
                return { blob: coverBlobOrDataUrl, bytes, mimeType, hash }
            }
            const decoded = decodeDataUrlToBytes(coverBlobOrDataUrl)
            if (!decoded || !decoded.bytes.byteLength) return null
            const mimeType = decoded.mimeType || 'image/jpeg'
            const blob = new Blob([decoded.bytes], { type: mimeType })
            const hash = await sha256Hex(decoded.bytes)
            return { blob, bytes: decoded.bytes, mimeType, hash }
        } catch {
            return null
        }
    } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
}

export class SyncManager {
    settings = null
    sharedStunServers = ''
    sharedGatewayUrl = ''
    _selfDevice = null
    node = null
    _activeTransport = ''
    status = 'disabled' // disabled | starting | online | offline | error | paused-mobile | manual
    lastError = ''
    endpointId = ''
    relayUrl = ''
    onlinePeers = new Set()
    peerErrors = new Map() // deviceId -> protocol/auth error string
    peerRelayHints = new Map() // deviceId -> ephemeral local relayUrl hint (NOT synced!)
    peerAvailableFiles = new Map() // deviceId -> Set<contentHash>
    peerLocalFilesHash = new Map() // deviceId -> localFilesHash string
    peerLastRemoteSeq = new Map() // deviceId -> last persistent seq received from peer
    activePairing = null // { secret, expiresAt, code }
    syncingPeers = new Set()
    activeDownloads = 0
    activeUploads = 0
    activeTransfers = new Map()
    partialDownloads = new Map() // contentHash -> Uint8Array
    _transferSeq = 0
    _lastTransferEmit = 0
    positionPushTimers = new Map() // contentHash -> timeoutId
    settingsPushTimer = null
    reconnectTimer = null
    callbacks = {}
    _pendingProposals = new Map() // key -> proposal
    _pendingRejoin = null // { peerId, remoteGc, remoteRecords, remoteOnlyBooks, localOnlyBooks, isStaleRejoin }
    _justJoinedGroup = false
    gcState = normalizeGcState(null)
    _localChangeSeq = 0
    _unsyncedSeq = new Map() // entityKey -> latest local change seq
    _peerAckedSeq = new Map() // peerId -> Map<entityKey, seq>
    _syncQueue = Promise.resolve()

    constructor(callbacks = {}) {
        this.callbacks = callbacks
    }

    /**
     * Single serialized transaction queue for ALL syncRecords writes and
     * materialized-store projections (both local mutations and remote merges).
     */
    _withSyncLock(fn) {
        const run = this._syncQueue.then(fn, fn)
        this._syncQueue = run.catch(() => {})
        return run
    }

    async init() {
        this.settings = await getSyncSettings()
        this.gcState = normalizeGcState(await getGcState().catch(() => null))
        const sharedCfg = await getGroupConfig().catch(() => null)
        this.sharedStunServers = typeof sharedCfg?.stunServers === 'string'
            ? sharedCfg.stunServers.trim()
            : ''
        this.sharedGatewayUrl = typeof sharedCfg?.gatewayUrl === 'string'
            ? sharedCfg.gatewayUrl.trim()
            : ''
        let dirty = false
        if (this.settings.endpointId) {
            this.endpointId = this.settings.endpointId
        }
        if (!this.settings.deviceName) {
            this.settings.deviceName = guessDefaultDeviceName()
            dirty = true
        }
        if (!this.settings.syncMode) {
            this.settings.syncMode = this.settings.enabled ? 'on' : 'off'
            dirty = true
        }
        if (!this.settings.gwSyncMode) {
            this.settings.gwSyncMode = 'off'
            dirty = true
        }
        if (typeof this.settings.gatewayUrl !== 'string') {
            this.settings.gatewayUrl = ''
            dirty = true
        }
        if (!this.settings.uploadMode) {
            this.settings.uploadMode = 'wifi'
            dirty = true
        }
        if (dirty) await saveSyncSettings(this.settings)

        this._loadPeerCaches()
        await this.migrateLegacyCoversAndFontsIfNeeded()

        const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection
        conn?.addEventListener?.('change', () => {
            this._applyNetworkPolicy().catch(() => {})
        })

        window.addEventListener('online', () => {
            if (this.canSyncNow()) this.syncAllPeers()
        })
        document.addEventListener('visibilitychange', () => {
            if (!this.canSyncNow()) return
            if (document.visibilityState === 'visible') {
                this.syncAllPeers()
            } else {
                this.flushPendingPushes()
            }
        })

        await this._applyNetworkPolicy()
    }

    async migrateLegacyCoversAndFontsIfNeeded() {
        await this.migrateLegacyFontsIfNeeded()
        await this._migrateLegacyCoversIfNeeded()
    }

    async _encodeLegacyFontPayloadToBinary(kind, payload) {
        if (typeof payload !== 'string' || !payload) return null
        if (kind === 'css') {
            const { bytes } = packLegacyCssWithDataUrls(payload)
            return {
                bytes,
                blob: new Blob([bytes], { type: FONT_BUNDLE_MIME }),
                mimeType: FONT_BUNDLE_MIME,
            }
        }
        const decoded = decodeDataUrlToBytes(payload)
        if (!decoded || !decoded.bytes.byteLength) return null
        const mimeType = (decoded.mimeType && decoded.mimeType !== 'application/octet-stream')
            ? decoded.mimeType
            : detectFontMime(decoded.bytes)
        return {
            bytes: decoded.bytes,
            blob: new Blob([decoded.bytes], { type: mimeType }),
            mimeType,
        }
    }

    async migrateLegacyFontsIfNeeded() {
        const raw = await getRawReaderSettings()
        const now = Date.now()
        let fontsChanged = false

        // 1. Migrate legacy inline settings.customFonts (v3 -> v4) directly to binary fontBlobs
        if (raw && !raw._fontsMigrated) {
            const legacyFonts = Array.isArray(raw.customFonts) ? raw.customFonts : []
            for (const f of legacyFonts) {
                if (!f?.id) continue
                const payload = f.dataUrl || f.css
                if (!payload) continue
                const kind = f.dataUrl ? 'file' : 'css'
                const encoded = await this._encodeLegacyFontPayloadToBinary(kind, payload)
                if (!encoded) continue
                const blobHash = await sha256Hex(encoded.bytes)
                await saveFontBlob(blobHash, encoded.blob, encoded.mimeType)
                const existing = await getFontRecord(f.id)
                if (!existing) {
                    await saveFontRecord({
                        id: f.id,
                        name: f.name || 'Custom Font',
                        kind,
                        blobHash,
                        blobSize: encoded.bytes.byteLength,
                        hlc: { wall: now, counter: 0, node: this.endpointId || 'local' },
                        deleted: false,
                    })
                    fontsChanged = true
                }
            }
            await saveSettings({ ...raw, _fontsMigrated: true })
        }

        // 2. Migrate any existing Base64 string records in `fontBlobs` -> binary Blobs / ERFB bundles
        const allFonts = await getAllFontRecords()
        const syncEntries = []
        for (const f of allFonts) {
            if (!f?.id || f.deleted || !f.blobHash) continue
            const rec = await getFontBlobRecord(f.blobHash)
            if (!rec || rec.blob instanceof Blob || typeof rec.payload !== 'string') continue
            const encoded = await this._encodeLegacyFontPayloadToBinary(f.kind, rec.payload)
            if (!encoded) continue
            const newHash = await sha256Hex(encoded.bytes)
            await saveFontBlob(newHash, encoded.blob, encoded.mimeType)
            if (newHash !== f.blobHash || f.blobSize !== encoded.bytes.byteLength) {
                const updatedVal = normalizeFontValue({
                    ...f,
                    blobHash: newHash,
                    blobSize: encoded.bytes.byteLength,
                })
                syncEntries.push({ key: Keys.font(f.id), value: updatedVal })
                fontsChanged = true
            }
        }
        if (syncEntries.length > 0) {
            await this._putLocalRecords(syncEntries, { push: false })
        }

        // 3. Strip legacy `customFontDataUrl` / `customFontCSS` from `settings['reader']` & set `customFontId`
        const latestRaw = await getRawReaderSettings()
        if (latestRaw && (latestRaw.customFontDataUrl || latestRaw.customFontCSS)) {
            const activeFonts = (await getAllFontRecords()).filter(f => !f.deleted)
            const matched = activeFonts.find(f => f.name === latestRaw.customFontName)
            const nextRaw = { ...latestRaw }
            if (matched && !nextRaw.customFontId) {
                nextRaw.customFontId = matched.id
            }
            delete nextRaw.customFontDataUrl
            delete nextRaw.customFontCSS
            await saveSettings(nextRaw)
            fontsChanged = true
        }

        if (fontsChanged) {
            await this._gcLocalBlobs()
            this.callbacks.onThemesOrFontsChanged?.()
        }
    }

    async _migrateLegacyCoversIfNeeded() {
        const books = await getAllBookRecords()
        let changed = false
        const now = Date.now()
        for (const b of books) {
            const legacySrc = (typeof b.coverDataUrl === 'string' && b.coverDataUrl.startsWith('data:image/'))
                ? b.coverDataUrl
                : (b.coverBlob instanceof Blob && b.coverBlob.size > 0 ? b.coverBlob : null)
            if (!legacySrc && !('coverDataUrl' in b) && !('coverDataHash' in b) && !('coverBlob' in b)) continue

            let coverHash = b.coverHash || null
            if (legacySrc && (!coverHash || !(await hasCoverBlob(coverHash)))) {
                const compressed = await compressCoverForSync(legacySrc)
                if (compressed) {
                    if (!coverHash) coverHash = compressed.hash
                    await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
                    if (coverHash !== compressed.hash) {
                        await saveCoverBlob(coverHash, compressed.blob, compressed.mimeType)
                    }
                }
            }
            const next = { ...b }
            if (coverHash && !next.coverHash) {
                next.coverHash = coverHash
                if (!next.coverHlc?.wall && !next.coverHlc?.node) {
                    next.coverHlc = { wall: b.addedAt || now, counter: 0, node: this.endpointId || 'local' }
                }
            }
            delete next.coverDataUrl
            delete next.coverDataHash
            delete next.coverBlob
            await saveBook(next)
            changed = true
        }
        if (changed) {
            await this._gcLocalBlobs()
            this.callbacks.onLibraryChanged?.()
        }
    }

    get deviceId() {
        return this.endpointId || this.settings?.endpointId || ''
    }

    get deviceName() {
        return this._selfDevice?.name || this.settings?.deviceName || 'This device'
    }

    get deviceColor() {
        return this._selfDevice?.color ?? this.settings?.deviceColor ?? ''
    }

    get syncMode() {
        return this.settings?.syncMode || (this.settings?.enabled ? 'on' : 'off')
    }

    get gwSyncMode() {
        return this.settings?.gwSyncMode || 'off'
    }

    get gatewayUrl() {
        return (this.settings?.gatewayUrl || '').trim() || (this.sharedGatewayUrl || '').trim()
    }

    get uploadMode() {
        return this.settings?.uploadMode || 'wifi'
    }

    get isEnabled() {
        return this.syncMode !== 'off' || this.gwSyncMode !== 'off'
    }

    canP2pSyncNow() {
        if (this.syncMode === 'off') return false
        if (this.syncMode === 'manual') return Boolean(this._manualSyncRunning)
        if (this.syncMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    canGwSyncNow() {
        if (this.gwSyncMode === 'off' || !this.gatewayUrl) return false
        if (this.gwSyncMode === 'manual') return Boolean(this._manualSyncRunning)
        if (this.gwSyncMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    canSyncNow() {
        return this.canP2pSyncNow() || this.canGwSyncNow()
    }

    canUploadNow() {
        if (this.uploadMode === 'off') return false
        if (this.uploadMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    async _applyNetworkPolicy() {
        const wantP2p = this.canP2pSyncNow()
        const wantGw = this.canGwSyncNow()

        if (!wantP2p && !wantGw) {
            if (this.node) await this.stop()
            if (!this.isEnabled) {
                this._setStatus('disabled')
            } else if ((this.syncMode === 'manual' || this.gwSyncMode === 'manual') && !this._manualSyncRunning) {
                this._setStatus('manual')
            } else if ((this.syncMode === 'wifi' || this.gwSyncMode === 'wifi') && isOnMobileData()) {
                this._setStatus('paused-mobile')
            } else if (this.gwSyncMode !== 'off' && !this.gatewayUrl) {
                this._setStatus('error', 'Set Gateway Address in Advanced')
            } else {
                this._setStatus('disabled')
            }
            return
        }

        const targetTransport = wantP2p ? 'iroh' : 'gateway'
        if (this.node && this._activeTransport !== targetTransport) {
            await this.stop()
        }
        if (!this.node) {
            await this.start(targetTransport)
        } else {
            this.broadcastAvailableFiles().catch(() => {})
        }
    }

    async runManualSync(peerId = null) {
        if (this._manualSyncRunning) return false
        this._manualSyncRunning = true
        try {
            const targetTransport = this.canP2pSyncNow() ? 'iroh' : 'gateway'
            if (this.node && this._activeTransport !== targetTransport) {
                await this.stop()
            }
            await this.start(targetTransport)
            if (peerId) {
                return await this.syncWithPeer(peerId)
            }
            await this.syncAllPeers()
            return true
        } finally {
            this._manualSyncRunning = false
            if (!this.canSyncNow() && !this.activePairing && this.activeDownloads === 0 && this.activeUploads === 0) {
                await this.stop()
                if (this.syncMode === 'manual' || this.gwSyncMode === 'manual') {
                    this._setStatus('manual')
                }
            }
        }
    }

    _setStatus(status, error = '') {
        this.status = status
        this.lastError = error
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
    }

    getActiveTransfers() {
        return Array.from(this.activeTransfers.values())
    }

    _emitTransfers(force = false) {
        const now = Date.now()
        if (!force && now - this._lastTransferEmit < 120) return
        this._lastTransferEmit = now
        this.callbacks.onTransfersChange?.(this.getActiveTransfers())
    }

    isPeerConnected(peerId) {
        return Boolean(peerId && this.onlinePeers.has(peerId) && !this.peerErrors.has(peerId))
    }

    /**
     * Return the latest HLC wall timestamp observed/authored by `peer` in `gcState.seenMatrix`.
     */
    getPeerMatrixLastChangeAt(peer) {
        const devId = typeof peer === 'string' ? peer : peer?.deviceId
        const row = devId ? this.gcState?.seenMatrix?.[devId] : null
        let matrixMax = 0
        if (row && typeof row === 'object') {
            for (const hlc of Object.values(row)) {
                const w = Number(hlc?.wall) || 0
                if (w > matrixMax) matrixMax = w
            }
        }
        return matrixMax
    }

    /**
     * Return the newer of a peer's direct local `lastSeenAt` and the latest HLC
     * wall timestamp recorded for that peer in `gcState.seenMatrix`.
     */
    getPeerLastSeenAt(peer) {
        const direct = Number(peer?.lastSeenAt) || 0
        return Math.max(direct, this.getPeerMatrixLastChangeAt(peer))
    }

    getStatusSnapshot() {
        let onlineCount = 0
        for (const pid of this.onlinePeers) {
            if (!this.peerErrors.has(pid)) onlineCount++
        }
        return {
            enabled: this.isEnabled,
            syncMode: this.syncMode,
            gwSyncMode: this.gwSyncMode,
            gatewayUrl: this.gatewayUrl,
            transport: this._activeTransport || '',
            uploadMode: this.uploadMode,
            status: this.status,
            error: this.lastError,
            endpointId: this.endpointId,
            relayUrl: this.relayUrl,
            deviceName: this.deviceName,
            deviceColor: this.deviceColor,
            onlineCount,
            hasPeerError: this.peerErrors.size > 0,
            syncing: this.syncingPeers.size > 0,
            downloading: this.activeDownloads > 0,
            uploading: this.activeUploads > 0,
            hasUnsyncedLocal: this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0,
        }
    }

    async setEnabled(enabled) {
        await this.setSyncMode(enabled ? 'on' : 'off')
    }

    async setSyncMode(mode) {
        const normalized = (mode === 'manual' || mode === 'wifi' || mode === 'on') ? mode : 'off'
        const nextGwMode = normalized !== 'off' ? 'off' : this.gwSyncMode
        this.settings = {
            ...this.settings,
            syncMode: normalized,
            gwSyncMode: nextGwMode,
            enabled: normalized !== 'off' || nextGwMode !== 'off',
        }
        await saveSyncSettings(this.settings)
        await this._applyNetworkPolicy()
    }

    async setGwSyncMode(mode) {
        const normalized = (mode === 'manual' || mode === 'wifi' || mode === 'on') ? mode : 'off'
        const nextP2pMode = normalized !== 'off' ? 'off' : this.syncMode
        this.settings = {
            ...this.settings,
            syncMode: nextP2pMode,
            gwSyncMode: normalized,
            enabled: nextP2pMode !== 'off' || normalized !== 'off',
        }
        await saveSyncSettings(this.settings)
        await this._applyNetworkPolicy()
    }

    async setUploadMode(mode) {
        const normalized = (mode === 'off' || mode === 'wifi') ? mode : 'on'
        this.settings = { ...this.settings, uploadMode: normalized }
        await saveSyncSettings(this.settings)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        if (this.node) {
            this.broadcastAvailableFiles().catch(() => {})
        }
    }

    // -------------------------------------------------------------------------
    // Unified LWW-KV Write, Merge, and Materialized Store Projection
    // -------------------------------------------------------------------------

    /**
     * Write one or more local LWW-KV mutations atomically through `_withSyncLock`.
     * Each entry is `{ key, value, hlc? }`. If `hlc` is omitted, ticks from the
     * current `syncRecords[key].hlc`. Projects changes onto materialized stores.
     */
    async _putLocalRecords(entries, { push = false, entityKey = null, includePeerId = null } = {}) {
        if (!entries || !entries.length) return []
        const { written } = await this._withSyncLock(async () => {
            const now = Date.now()
            const nodeId = this.endpointId || 'local'
            let lastLocal = this.settings?.lastLocalHlc || null
            let lastLocalChanged = false
            let gcChanged = false
            const toWrite = []
            for (const item of entries) {
                if (!item?.key) continue
                const existing = await getSyncRecord(item.key)
                const hlc = item.hlc || hlcTickMonotonic(lastLocal, existing?.hlc, nodeId, now)
                const { record, changed } = mergeSyncRecord(existing, {
                    key: item.key,
                    hlc,
                    value: item.value,
                })
                if (changed && record) {
                    toWrite.push(record)
                    if (record.hlc?.node === nodeId) {
                        const nextLast = hlcMax(lastLocal, record.hlc)
                        if (!lastLocal || hlcCompare(nextLast, lastLocal) > 0) {
                            lastLocal = nextLast
                            lastLocalChanged = true
                        }
                    }
                    if (this.endpointId) {
                        const res = recordSelfLocalWrite(this.gcState, this.endpointId, record.hlc)
                        if (res.changed) {
                            this.gcState = res.state
                            gcChanged = true
                        }
                    }
                }
            }
            if (!toWrite.length) return { written: [] }
            const { written } = await putSyncRecordsBatch(toWrite)
            if (lastLocalChanged && this.settings) {
                this.settings = { ...this.settings, lastLocalHlc: lastLocal }
                await saveSyncSettings(this.settings)
            }
            if (gcChanged) {
                await saveGcState(encodeGcState(this.gcState))
            }
            await this._projectRecordsLocked(written, { sourcePeerId: null })
            return { written }
        })

        const wireRecords = written.map(stripSeq)
        if (push && wireRecords.length > 0) {
            if (entityKey) this._markUnsynced(entityKey)
            await this._pushRecordsToOnlinePeers(wireRecords, entityKey, { includePeerId })
        }
        return wireRecords
    }

    /**
     * Merge incoming remote SyncRecords through `_withSyncLock`, persist them,
     * project onto materialized stores, invoke `onPersisted`, then run side effects.
     */
    async _applyIncomingRecords(peerId, remoteRecords, { onPersisted = null } = {}) {
        if (!Array.isArray(remoteRecords) || remoteRecords.length === 0) {
            if (onPersisted) await onPersisted()
            return
        }

        const effects = await this._withSyncLock(async () => {
            const toWrite = []
            // Deduplicate batch by merging identical keys in-memory first
            const batchMap = new Map()
            for (const raw of remoteRecords) {
                if (!raw?.key || !raw?.hlc) continue
                const prev = batchMap.get(raw.key)
                if (!prev) {
                    batchMap.set(raw.key, raw)
                } else {
                    const m = mergeSyncRecord(prev, raw)
                    if (m.record) batchMap.set(raw.key, m.record)
                }
            }

            const myFloor = computeCompactedFloor(this.gcState, this.endpointId)

            // Collect purged book deletes across existing store + incoming batch
            const purgedDeletes = new Map()
            const existingAll = await getAllSyncRecords()
            const existingMap = new Map(existingAll.map(r => [r.key, r]))
            for (const r of existingAll) {
                const p = parseSyncKey(r.key)
                if (p?.kind === 'book' && p.field === 'delete' && r.value?.purged) {
                    purgedDeletes.set(p.contentHash, r)
                }
            }
            for (const rec of batchMap.values()) {
                const p = parseSyncKey(rec.key)
                if (p?.kind === 'book' && p.field === 'delete') {
                    const local = existingMap.get(rec.key) || null
                    const { record: winner } = mergeSyncRecord(local, rec)
                    if (winner?.value?.purged) purgedDeletes.set(p.contentHash, winner)
                    else purgedDeletes.delete(p.contentHash)
                }
            }

            for (const [key, remoteRec] of batchMap.entries()) {
                const localRec = existingMap.get(key) || null
                // Anti-resurrection guard: ignore absent keys at or below compactedFloor
                if (!localRec && isHlcAtOrBelowFloor(remoteRec.hlc, myFloor)) {
                    continue
                }
                // Purged-book auxiliary guard
                const ch = bookContentHashFromKey(key)
                if (ch && purgedDeletes.has(ch) && isBlockedByPurgedBook(remoteRec, purgedDeletes.get(ch))) {
                    continue
                }
                const { record, changed } = mergeSyncRecord(localRec, remoteRec)
                if (changed && record) {
                    toWrite.push(record)
                }
            }

            let eff = {
                libraryChanged: false,
                devicesChanged: false,
                themesOrFontsChanged: false,
                selfWasRemoved: false,
                coverHashesToFetch: [],
                fontBlobsToFetch: [],
                newProposals: [],
                autoAckEntries: [],
                newlyAddedPeers: [],
                positionSyncEvents: [],
            }

            if (toWrite.length > 0) {
                const { written } = await putSyncRecordsBatch(toWrite)
                eff = await this._projectRecordsLocked(written, { sourcePeerId: peerId })
            }
            return eff
        })

        if (onPersisted) await onPersisted()

        if (effects.selfWasRemoved) {
            console.warn('This device was removed from the sync group by another peer; disconnecting peers.')
            await this._handleSelfRemoved()
            return
        }

        for (const ev of effects.positionSyncEvents) {
            this.callbacks.onBookPositionSynced?.(ev)
        }

        if (effects.autoAckEntries.length > 0) {
            await this._putLocalRecords(effects.autoAckEntries, {
                push: true,
                includePeerId: peerId,
            }).catch(() => {})
        }

        if (effects.devicesChanged) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            if (effects.newlyAddedPeers.length) {
                const allPeers = await getAllPeers(this.endpointId)
                const hasOnlineGw = allPeers.some(p => p.isGateway && this.onlinePeers.has(p.deviceId))
                for (const item of effects.newlyAddedPeers) {
                    if (item.isGateway || !hasOnlineGw) {
                        this.syncWithPeer(item.deviceId).catch(() => {})
                    }
                }
            }
        }

        if (effects.libraryChanged) {
            this.callbacks.onLibraryChanged?.()
        }
        if (effects.themesOrFontsChanged) {
            this.callbacks.onThemesOrFontsChanged?.()
        }
        if (effects.newProposals.length > 0) {
            this.callbacks.onDeleteProposals?.(Array.from(this._pendingProposals.values()))
        }

        for (const coverHash of [...new Set(effects.coverHashesToFetch)]) {
            this._fetchCoverBlobFromPeer(peerId, coverHash).catch(() => {})
        }
        for (const blobHash of [...new Set(effects.fontBlobsToFetch)]) {
            this._fetchFontBlobFromPeer(peerId, blobHash).catch(() => {})
        }
    }

    async _handleSelfRemoved() {
        await this._withSyncLock(async () => {
            const peers = await getAllPeers(this.endpointId)
            for (const p of peers) {
                this.onlinePeers.delete(p.deviceId)
                this.peerAvailableFiles.delete(p.deviceId)
                this.node?.disconnect_peer(p.deviceId)
                // Mark old peers inactive locally so they aren't gossiped if user starts a new group
                await saveDevice({
                    ...p,
                    active: false,
                    removedAt: Math.max(Date.now(), (p.addedAt || 0) + 1),
                })
            }
        })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
    }

    /**
     * Project a list of newly-written `syncRecords` onto the UI's materialized
     * IndexedDB stores. Always runs inside `_withSyncLock`.
     */
    async _projectRecordsLocked(records, { sourcePeerId = null } = {}) {
        const effects = {
            libraryChanged: false,
            devicesChanged: false,
            themesOrFontsChanged: false,
            selfWasRemoved: false,
            coverHashesToFetch: [],
            fontBlobsToFetch: [],
            newProposals: [],
            autoAckEntries: [],
            newlyAddedPeers: [],
            positionSyncEvents: [],
        }

        const touchedDevices = new Set()
        const touchedBooks = new Set()
        const touchedPositionBooks = new Set()
        const touchedBookmarks = []
        const touchedThemes = []
        const touchedFonts = []
        const touchedSettings = []
        let touchedGroupConfig = null

        for (const rec of records) {
            const parsed = parseSyncKey(rec.key)
            if (!parsed) continue
            switch (parsed.kind) {
                case 'device':
                    touchedDevices.add(parsed.deviceId)
                    break
                case 'book':
                case 'bookDelAck':
                    touchedBooks.add(parsed.contentHash)
                    break
                case 'position':
                    touchedPositionBooks.add(parsed.contentHash)
                    if (rec.value?.deleted) {
                        await deletePosition(parsed.contentHash, parsed.deviceId)
                    } else {
                        await savePosition({
                            contentHash: parsed.contentHash,
                            deviceId: parsed.deviceId,
                            ...normalizePositionValue(rec.value),
                            hlc: rec.hlc,
                        })
                    }
                    effects.libraryChanged = true
                    break
                case 'bookmark':
                    touchedBookmarks.push({ parsed, rec })
                    break
                case 'theme':
                    touchedThemes.push({ parsed, rec })
                    break
                case 'font':
                    touchedFonts.push({ parsed, rec })
                    break
                case 'settings':
                    touchedSettings.push({ parsed, rec })
                    break
                case 'groupConfig':
                    touchedGroupConfig = rec
                    break
            }
        }

        // 1. Project Devices
        for (const deviceId of touchedDevices) {
            const existing = await getDeviceRecord(deviceId)
            const wasActive = isDeviceActive(existing)
            const [memberRec, profileRec, relayRec] = await Promise.all([
                getSyncRecord(Keys.devMember(deviceId)),
                getSyncRecord(Keys.devProfile(deviceId)),
                getSyncRecord(Keys.devRelay(deviceId)),
            ])

            const active = memberRec ? Boolean(memberRec.value?.active) : wasActive
            const memberWall = memberRec?.hlc?.wall || Date.now()
            const relayUrl = relayRec ? String(relayRec.value?.relayUrl || '') : (existing?.relayUrl || '')
            const next = {
                deviceId,
                active,
                addedAt: active ? Math.max(existing?.addedAt || 0, memberWall, (existing?.removedAt || 0) + 1) : (existing?.addedAt || 0),
                removedAt: active ? (existing?.removedAt || 0) : Math.max(existing?.removedAt || 0, memberWall, (existing?.addedAt || 0) + 1),
                name: profileRec?.value?.name || existing?.name || 'Paired Device',
                color: profileRec?.value?.color ?? existing?.color ?? '',
                profileHlc: profileRec?.hlc || existing?.profileHlc || { wall: 0, counter: 0, node: '' },
                relayUrl,
                relayUpdatedAt: relayUrl ? (relayRec?.hlc?.wall || existing?.relayUpdatedAt || 0) : 0,
                isGateway: profileRec ? Boolean(profileRec.value?.isGateway) : Boolean(existing?.isGateway),
                lastSeenAt: existing?.lastSeenAt || 0,
            }
            await saveDevice(next)
            effects.devicesChanged = true

            if (deviceId === this.endpointId) {
                this._selfDevice = next
                if (next.name !== this.settings.deviceName || (next.color || '') !== (this.settings.deviceColor || '')) {
                    this.settings = { ...this.settings, deviceName: next.name, deviceColor: next.color || '' }
                    await saveSyncSettings(this.settings)
                }
                if (wasActive && !active && sourcePeerId) {
                    effects.selfWasRemoved = true
                }
            } else if (!wasActive && active && sourcePeerId) {
                effects.newlyAddedPeers.push({ deviceId, isGateway: next.isGateway })
            } else if (wasActive && !active) {
                this.onlinePeers.delete(deviceId)
                this.peerAvailableFiles.delete(deviceId)
                this.node?.disconnect_peer(deviceId)
            }
        }

        // 2. Project Books (meta, completed, cover, delete, delack:*)
        for (const contentHash of touchedBooks) {
            const [existing, metaRec, compRec, coverRec, delRec, delAckRecs] = await Promise.all([
                getBookByContentHash(contentHash),
                getSyncRecord(Keys.bookMeta(contentHash)),
                getSyncRecord(Keys.bookCompleted(contentHash)),
                getSyncRecord(Keys.bookCover(contentHash)),
                getSyncRecord(Keys.bookDelete(contentHash)),
                getSyncRecordsByPrefix(`book:${contentHash}:delack:`),
            ])

            // Step-1 purged book tombstone: drop all auxiliary keys (<= delRec.hlc) & local book row
            if (delRec?.value?.purged) {
                const allRecs = await getAllSyncRecords()
                const auxKeys = allRecs
                    .filter(r => isBookAuxiliaryKey(r.key, contentHash) && hlcCompare(r.hlc, delRec.hlc) <= 0)
                    .map(r => r.key)
                if (auxKeys.length > 0) {
                    await deleteSyncRecordsBatch(auxKeys)
                }
                if (existing) {
                    await deleteBook(existing.id)
                    effects.libraryChanged = true
                }
                continue
            }

            const isNew = !existing
            const now = Date.now()
            const metaVal = metaRec ? normalizeBookMetaValue(metaRec.value) : null
            const coverHash = coverRec ? (coverRec.value?.coverHash || null) : (existing?.coverHash || null)

            // Reconstruct deleteState + ackedBy from delRec + delAckRecs
            let deleteState = null
            if (delRec?.value) {
                const proposedBy = delRec.value.proposedBy || ''
                const proposedAt = Number(delRec.value.proposedAt) || 0
                const cancelledAt = Number(delRec.value.cancelledAt) || 0
                const pKey = proposedAt > 0 ? `${proposedBy}:${proposedAt}` : ''
                const ackedBy = []
                if (pKey) {
                    if (proposedBy) ackedBy.push(proposedBy)
                    for (const ackRec of delAckRecs) {
                        const p = parseSyncKey(ackRec.key)
                        if (p?.kind === 'bookDelAck' && ackRec.value?.acked && ackRec.value?.proposalKey === pKey) {
                            ackedBy.push(p.deviceId)
                        }
                    }
                }
                deleteState = normalizeDeleteState({ proposedBy, proposedAt, cancelledAt, ackedBy })
            }

            const base = existing
                ? {
                    ...existing,
                    ...(metaVal ? {
                        title: metaVal.title || existing.title,
                        author: metaVal.author ?? existing.author,
                        fileName: metaVal.fileName || existing.fileName,
                        fileSize: metaVal.fileSize || existing.fileSize,
                        mimeType: metaVal.mimeType || existing.mimeType,
                        metaHlc: metaRec.hlc,
                    } : {}),
                    ...(compRec ? {
                        completed: Boolean(compRec.value?.completed),
                        completedHlc: compRec.hlc,
                    } : {}),
                    coverHash,
                    coverHlc: coverRec?.hlc || existing.coverHlc || { wall: 0, counter: 0, node: '' },
                    deleteState,
                }
                : {
                    id: contentHash,
                    contentHash,
                    title: metaVal?.title || 'Untitled',
                    author: metaVal?.author || '',
                    fileName: metaVal?.fileName || 'book.epub',
                    fileSize: metaVal?.fileSize || 0,
                    mimeType: metaVal?.mimeType || '',
                    addedAt: metaVal?.addedAt || now,
                    lastOpenedAt: metaVal?.addedAt || now,
                    metaHlc: metaRec?.hlc || { wall: now, counter: 0, node: '' },
                    completed: Boolean(compRec?.value?.completed),
                    completedHlc: compRec?.hlc || { wall: 0, counter: 0, node: '' },
                    coverHash,
                    coverHlc: coverRec?.hlc || { wall: 0, counter: 0, node: '' },
                    hasFile: false,
                    hiddenLocally: false,
                    deleteState,
                    progressFraction: 0,
                    lastCfi: null,
                    lastChapter: '',
                    locationLabel: '',
                    activeHlc: null,
                    activeSource: null,
                    positionHistory: [],
                    syncNoticeShownAt: 0,
                    dismissedDeleteProposals: {},
                }

            // Handle global deletion proposals
            const activeDelete = isBookGloballyDeleted(base)
            if (activeDelete && base.deleteState) {
                const key = deleteProposalKey(base.deleteState)
                const alreadyAcked = this.endpointId && (base.deleteState.ackedBy || []).includes(this.endpointId)
                if (isNew && sourcePeerId) {
                    // Brand-new book already globally deleted: keep hidden & auto-ack
                    base.hiddenLocally = true
                    if (this.endpointId && !alreadyAcked) {
                        effects.autoAckEntries.push({
                            key: Keys.bookDelAck(contentHash, this.endpointId),
                            value: { proposalKey: key, acked: true },
                        })
                    }
                } else if (base.hiddenLocally) {
                    if (this.endpointId && !alreadyAcked) {
                        effects.autoAckEntries.push({
                            key: Keys.bookDelAck(contentHash, this.endpointId),
                            value: { proposalKey: key, acked: true },
                        })
                    }
                } else if (
                    sourcePeerId
                    && base.deleteState.proposedBy !== this.endpointId
                    && !base.dismissedDeleteProposals?.[key]
                    && !this._pendingProposals.has(key)
                ) {
                    const proposer = await getDeviceRecord(base.deleteState.proposedBy)
                    const proposal = {
                        contentHash,
                        bookId: base.id,
                        title: base.title,
                        author: base.author,
                        hasFile: Boolean(base.hasFile),
                        deviceId: base.deleteState.proposedBy,
                        deviceName: proposer?.name || 'another device',
                        proposedAt: base.deleteState.proposedAt,
                        key,
                    }
                    this._pendingProposals.set(key, proposal)
                    effects.newProposals.push(proposal)
                }
            }

            await saveBook(base)
            if (isNew) touchedPositionBooks.add(contentHash)
            effects.libraryChanged = true

            if (sourcePeerId && !base.hiddenLocally && coverHash && !(await hasCoverBlob(coverHash))) {
                effects.coverHashesToFetch.push(coverHash)
            }
        }

        // 3. Reconcile active reading position for touched books
        const maxPos = this.callbacks.getMaxPositionHistory
            ? this.callbacks.getMaxPositionHistory()
            : undefined
        for (const contentHash of touchedPositionBooks) {
            const book = await getBookByContentHash(contentHash)
            if (!book) continue
            const allPos = await getPositionsForBook(contentHash)
            const rec = reconcileBookActivePosition(book, allPos, {
                myDeviceId: this.endpointId,
                now: Date.now(),
                maxPositionHistory: maxPos,
            })
            if (rec.changed && rec.bookPatch) {
                await updateBookProgress(book.id, rec.bookPatch)
                effects.libraryChanged = true
            }
            if (rec.positionChanged && rec.appliedFrom && sourcePeerId) {
                const dev = await getDeviceRecord(rec.appliedFrom.deviceId)
                effects.positionSyncEvents.push({
                    bookId: book.id,
                    contentHash: book.contentHash,
                    title: book.title,
                    appliedFrom: {
                        ...rec.appliedFrom,
                        deviceName: dev?.name || 'another device',
                    },
                    displacedPosition: rec.displacedPosition,
                })
            }
        }

        // 4. Project Bookmarks
        for (const { parsed, rec } of touchedBookmarks) {
            await saveBookmark({
                contentHash: parsed.contentHash,
                cfi: parsed.cfi,
                ...normalizeBookmarkValue(rec.value),
                hlc: rec.hlc,
            })
            effects.libraryChanged = true
        }

        // 5. Project Themes
        for (const { parsed, rec } of touchedThemes) {
            await saveThemeRecord({
                id: parsed.id,
                ...normalizeThemeValue(rec.value),
                hlc: rec.hlc,
            })
            effects.themesOrFontsChanged = true
        }

        // 6. Project Fonts
        for (const { parsed, rec } of touchedFonts) {
            const val = normalizeFontValue(rec.value)
            await saveFontRecord({
                id: parsed.id,
                ...val,
                hlc: rec.hlc,
            })
            effects.themesOrFontsChanged = true
            if (sourcePeerId && !val.deleted && val.blobHash && !(await hasFontBlob(val.blobHash))) {
                effects.fontBlobsToFetch.push(val.blobHash)
            }
        }

        // 7. Project Per-Device Settings
        for (const { parsed, rec } of touchedSettings) {
            await saveDeviceSettingsRecord({
                deviceId: parsed.deviceId,
                settings: rec.value && typeof rec.value === 'object' ? rec.value : {},
                hlc: rec.hlc,
            })
        }

        // 8. Project Group Config
        if (touchedGroupConfig) {
            const val = normalizeGroupConfigValue(touchedGroupConfig.value)
            await saveGroupConfig({ ...val, hlc: touchedGroupConfig.hlc })
            this.sharedStunServers = val.stunServers
            const prevGw = this.sharedGatewayUrl
            this.sharedGatewayUrl = val.gatewayUrl
            effects.devicesChanged = true
            if (sourcePeerId && this.gwSyncMode !== 'off' && !(this.settings?.gatewayUrl || '').trim() && this.sharedGatewayUrl !== prevGw) {
                this.stop().then(() => this._applyNetworkPolicy()).catch(() => {})
            }
        }

        return effects
    }

    /**
     * Backfill `syncRecords` and `coverBlobs` from existing materialized IndexedDB
     * stores (seamless upgrade from Sync v8 / DB v3).
     */
    async _backfillSyncRecordsIfNeeded() {
        await this._withSyncLock(async () => {
            const [devices, books, positions, bookmarks, themes, fonts, deviceSettings, groupConfig, existingRecords] = await Promise.all([
                getAllDeviceRecords(),
                getAllBookRecords(),
                getAllPositions(),
                getAllBookmarks(),
                getAllThemeRecords(),
                getAllFontRecords(),
                getAllDeviceSettings(),
                getGroupConfig(),
                getAllSyncRecords(),
            ])

            const existingByKey = new Map(existingRecords.map(r => [r.key, r]))
            const toInsert = []
            const now = Date.now()
            const myId = this.endpointId || 'local'

            const seedIfMissing = (key, hlc, value) => {
                if (existingByKey.has(key)) return
                const rec = { key, hlc, value }
                existingByKey.set(key, rec)
                toInsert.push(rec)
            }

            // 1. Devices
            for (const d of devices) {
                if (!d?.deviceId) continue
                const active = isDeviceActive(d)
                const memberWall = Math.max(d.addedAt || 0, d.removedAt || 0, 1)
                seedIfMissing(
                    Keys.devMember(d.deviceId),
                    { wall: memberWall, counter: 0, node: d.deviceId },
                    { active },
                )
                seedIfMissing(
                    Keys.devProfile(d.deviceId),
                    d.profileHlc?.wall || d.profileHlc?.node
                        ? d.profileHlc
                        : { wall: d.addedAt || now, counter: 0, node: d.deviceId },
                    {
                        name: d.name || 'Paired Device',
                        color: d.color || '',
                        isGateway: Boolean(d.isGateway),
                    },
                )
                const relayUrl = d.relayUrl || ''
                if (relayUrl || d.deviceId === this.endpointId) {
                    seedIfMissing(
                        Keys.devRelay(d.deviceId),
                        { wall: relayUrl ? (d.relayUpdatedAt || d.addedAt || now) : now, counter: 0, node: d.deviceId },
                        { relayUrl },
                    )
                }
            }

            // 2. Books + CoverBlobs
            for (const b of books) {
                if (!b?.contentHash) continue
                const ch = b.contentHash
                seedIfMissing(
                    Keys.bookMeta(ch),
                    b.metaHlc || { wall: b.addedAt || now, counter: 0, node: myId },
                    normalizeBookMetaValue(b),
                )
                if (b.completed || b.completedHlc?.wall > 0 || b.completedHlc?.node) {
                    seedIfMissing(
                        Keys.bookCompleted(ch),
                        b.completedHlc || { wall: b.lastOpenedAt || now, counter: 0, node: myId },
                        { completed: Boolean(b.completed) },
                    )
                }
                let coverHash = b.coverHash || null
                const legacyCover = b.coverDataUrl || b.coverBlob || null
                if (legacyCover && (!coverHash || !(await hasCoverBlob(coverHash)))) {
                    const compressed = await compressCoverForSync(legacyCover)
                    if (compressed) {
                        if (!coverHash) coverHash = compressed.hash
                        await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
                        if (coverHash !== compressed.hash) {
                            await saveCoverBlob(coverHash, compressed.blob, compressed.mimeType)
                        }
                    }
                }
                if (coverHash || b.coverHlc?.wall > 0 || b.coverHlc?.node) {
                    seedIfMissing(
                        Keys.bookCover(ch),
                        b.coverHlc?.wall || b.coverHlc?.node
                            ? b.coverHlc
                            : { wall: b.addedAt || now, counter: 0, node: myId },
                        { coverHash },
                    )
                }
                const ds = normalizeDeleteState(b.deleteState)
                if (ds) {
                    const delWall = Math.max(ds.proposedAt, ds.cancelledAt, 1)
                    seedIfMissing(
                        Keys.bookDelete(ch),
                        { wall: delWall, counter: 0, node: ds.proposedBy || myId },
                        {
                            proposedBy: ds.proposedBy,
                            proposedAt: ds.proposedAt,
                            cancelledAt: ds.cancelledAt,
                        },
                    )
                    if (ds.proposedAt > 0) {
                        const pKey = deleteProposalKey(ds)
                        for (const ackDev of ds.ackedBy) {
                            seedIfMissing(
                                Keys.bookDelAck(ch, ackDev),
                                { wall: ds.proposedAt, counter: 0, node: ackDev },
                                { proposalKey: pKey, acked: true },
                            )
                        }
                    }
                }
            }

            // 3. Positions
            for (const p of positions) {
                if (!p?.contentHash || !p?.deviceId || !p?.cfi) continue
                seedIfMissing(
                    Keys.position(p.contentHash, p.deviceId),
                    p.hlc || { wall: p.readAt || now, counter: 0, node: p.deviceId },
                    normalizePositionValue(p),
                )
            }

            // 4. Bookmarks
            for (const bm of bookmarks) {
                if (!bm?.contentHash || !bm?.cfi) continue
                seedIfMissing(
                    Keys.bookmark(bm.contentHash, bm.cfi),
                    bm.hlc || { wall: bm.createdAt || now, counter: 0, node: myId },
                    normalizeBookmarkValue(bm),
                )
            }

            // 5. Themes
            for (const t of themes) {
                if (!t?.id) continue
                seedIfMissing(
                    Keys.theme(t.id),
                    t.hlc || { wall: now, counter: 0, node: myId },
                    normalizeThemeValue(t),
                )
            }

            // 6. Fonts
            for (const f of fonts) {
                if (!f?.id) continue
                seedIfMissing(
                    Keys.font(f.id),
                    f.hlc || { wall: now, counter: 0, node: myId },
                    normalizeFontValue(f),
                )
            }

            // 7. Device Settings
            for (const ds of deviceSettings) {
                if (!ds?.deviceId) continue
                seedIfMissing(
                    Keys.settings(ds.deviceId),
                    ds.hlc || { wall: now, counter: 0, node: ds.deviceId },
                    ds.settings || {},
                )
            }

            // 8. Group Config
            if (groupConfig?.hlc) {
                seedIfMissing(
                    Keys.groupConfig(),
                    groupConfig.hlc,
                    normalizeGroupConfigValue(groupConfig),
                )
            }

            if (toInsert.length > 0) {
                await putSyncRecordsBatch(toInsert)
            }

            await this._ensureGcStateInitializedLocked()
        })
    }

    async _ensureGcStateInitializedLocked() {
        const allRecords = await getAllSyncRecords()
        const activeIds = []
        for (const r of allRecords) {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'device' && p.field === 'member' && r.value?.active) {
                activeIds.push(p.deviceId)
            }
        }

        let gcChanged = false
        if (!this.gcState.groupId && activeIds.length > 1) {
            const derived = await deriveInitialGroupId(activeIds)
            if (derived) {
                this.gcState = normalizeGcState({
                    ...this.gcState,
                    groupId: derived,
                    gen: 1,
                    genId: '',
                })
                gcChanged = true
            }
        }

        let lastLocal = this.settings?.lastLocalHlc || null
        let lastLocalChanged = false
        for (const r of allRecords) {
            if (!r?.hlc?.node || hlcIsZero(r.hlc)) continue
            if (r.hlc.node === this.endpointId) {
                const nextLast = hlcMax(lastLocal, r.hlc)
                if (!lastLocal || hlcCompare(nextLast, lastLocal) > 0) {
                    lastLocal = nextLast
                    lastLocalChanged = true
                }
            }
            if (this.endpointId) {
                const res = recordSelfLocalWrite(this.gcState, this.endpointId, r.hlc)
                if (res.changed) {
                    this.gcState = res.state
                    gcChanged = true
                }
            }
        }

        if (gcChanged) {
            await saveGcState(encodeGcState(this.gcState))
        }
        let settingsDirty = lastLocalChanged
        const nextSettings = { ...(this.settings || {}) }
        if (lastLocalChanged) nextSettings.lastLocalHlc = lastLocal
        if (this.gcState.groupId) {
            if (nextSettings.lastGroupId !== this.gcState.groupId
                || nextSettings.lastGroupGen !== this.gcState.gen
                || nextSettings.lastGroupGenId !== this.gcState.genId) {
                nextSettings.lastGroupId = this.gcState.groupId
                nextSettings.lastGroupGen = this.gcState.gen
                nextSettings.lastGroupGenId = this.gcState.genId
                settingsDirty = true
            }
        }
        if (settingsDirty && this.settings) {
            this.settings = nextSettings
            await saveSyncSettings(this.settings)
        }
    }

    async _ensureGroupIdForPairingLocked() {
        if (!this.gcState.groupId) {
            const bytes = new Uint8Array(16)
            crypto.getRandomValues(bytes)
            const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
            this.gcState = normalizeGcState({
                ...this.gcState,
                groupId: hex,
                gen: 1,
                genId: '',
            })
            await saveGcState(encodeGcState(this.gcState))
            this.settings = {
                ...this.settings,
                lastGroupId: hex,
                lastGroupGen: 1,
                lastGroupGenId: '',
            }
            await saveSyncSettings(this.settings)
        }
        return this.gcState.groupId
    }

    _gcHeaderSummary() {
        return {
            groupId: this.gcState.groupId || '',
            gen: this.gcState.gen || 1,
            genId: this.gcState.genId || '',
        }
    }

    /**
     * Run causal-stability compaction inside `_withSyncLock`:
     * - Advances `gcFloor` from `seenMatrix` across all active devices.
     * - Step 1: marks fully-acked stable deleted books as `{ purged: true }`.
     * - Step 2: deletes purged books' auxiliary keys & all stable single-key tombstones.
     */
    async _runCompactionLocked() {
        if (!this.endpointId || !this.gcState.groupId) return { step1Written: [], deletedCount: 0 }
        let allRecords = await getAllSyncRecords()
        const activeIds = []
        const retiredIds = []
        for (const r of allRecords) {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'device' && p.field === 'member') {
                if (r.value?.active) activeIds.push(p.deviceId)
                else retiredIds.push(p.deviceId)
            }
        }
        if (!activeIds.length) return { step1Written: [], deletedCount: 0 }

        const pruned = pruneRetiredSeenRows(this.gcState, retiredIds, this.endpointId)
        this.gcState = pruned.state

        const { state: nextGc, stable, changed: floorChanged } = advanceGcFloor(this.gcState, activeIds)
        this.gcState = nextGc

        // Step 1: mark eligible deleted books as `{ purged: true }`
        const readyBooks = findBooksReadyForPurgeStep1(allRecords, activeIds, stable)
        const step1ToWrite = []
        let lastLocal = this.settings?.lastLocalHlc || null
        let lastLocalChanged = false
        const now = Date.now()
        for (const { contentHash, deleteRecord } of readyBooks) {
            let maxBookHlc = deleteRecord.hlc
            for (const r of allRecords) {
                if (bookContentHashFromKey(r.key) === contentHash && hlcCompare(r.hlc, maxBookHlc) > 0) {
                    maxBookHlc = r.hlc
                }
            }
            const hlc = hlcTickMonotonic(lastLocal, maxBookHlc, this.endpointId, now)
            const rec = {
                key: Keys.bookDelete(contentHash),
                hlc,
                value: { ...(deleteRecord.value || {}), purged: true },
            }
            step1ToWrite.push(rec)
            lastLocal = hlcMax(lastLocal, hlc)
            lastLocalChanged = true
            this.gcState = recordSelfLocalWrite(this.gcState, this.endpointId, hlc).state
        }

        let step1Written = []
        if (step1ToWrite.length > 0) {
            const res = await putSyncRecordsBatch(step1ToWrite)
            step1Written = res.written
            if (lastLocalChanged && this.settings) {
                this.settings = { ...this.settings, lastLocalHlc: lastLocal }
                await saveSyncSettings(this.settings)
            }
            allRecords = await getAllSyncRecords()
        }

        // Step 2: delete purged auxiliary keys & stable single-key tombstones
        const toDelete = computeCompactionDeletes(allRecords, this.gcState.gcFloor)
        let deletedCount = 0
        if (toDelete.length > 0) {
            deletedCount = await deleteSyncRecordsBatch(toDelete)
            await this._cleanupMaterializedDeletedKeysLocked(toDelete)
        }

        if (pruned.changed || floorChanged || step1Written.length > 0 || deletedCount > 0) {
            await saveGcState(encodeGcState(this.gcState))
        }
        await this._pruneStalePeerStateLocked(activeIds)

        return { step1Written: step1Written.map(stripSeq), deletedCount }
    }

    /**
     * Clear cached `lastSeenAt` and local peer caches for peers that are no longer
     * active and no longer present in `gcState.seenMatrix`.
     */
    async _pruneStalePeerStateLocked(activeIds = []) {
        const keep = new Set(activeIds)
        if (this.endpointId) keep.add(this.endpointId)
        for (const devId of Object.keys(this.gcState?.seenMatrix || {})) {
            keep.add(devId)
        }

        const allDevs = await getAllDeviceRecords()
        for (const d of allDevs) {
            if (!d?.deviceId || keep.has(d.deviceId)) continue
            if (d.lastSeenAt) {
                await saveDevice({ ...d, lastSeenAt: 0 })
            }
        }

        let cacheDirty = false
        for (const map of [this.peerLocalFilesHash, this.peerAvailableFiles, this.peerLastRemoteSeq, this.peerRelayHints]) {
            for (const pid of [...map.keys()]) {
                if (!keep.has(pid)) {
                    map.delete(pid)
                    cacheDirty = true
                }
            }
        }
        if (cacheDirty) this._savePeerCaches()
    }

    async _cleanupMaterializedDeletedKeysLocked(deletedKeys) {
        const purgedBooks = new Set()
        for (const key of deletedKeys) {
            const p = parseSyncKey(key)
            if (!p) continue
            if (p.kind === 'bookmark') {
                await deleteBookmark(p.contentHash, p.cfi)
            } else if (p.kind === 'theme') {
                await deleteThemeRecord(p.id)
            } else if (p.kind === 'font') {
                await deleteFontRecord(p.id)
            } else if (p.kind === 'position') {
                await deletePosition(p.contentHash, p.deviceId)
            } else if (p.kind === 'book' && (p.field === 'delete' || p.field === 'meta')) {
                purgedBooks.add(p.contentHash)
            } else if (p.kind === 'device' && p.field === 'member') {
                await deleteDevice(p.deviceId)
            } else if (p.kind === 'settings') {
                await deleteDeviceSettingsRecord(p.deviceId)
            }
        }
        for (const ch of purgedBooks) {
            const metaRec = await getSyncRecord(Keys.bookMeta(ch))
            if (!metaRec) {
                const book = await getBookByContentHash(ch)
                if (book) await deleteBook(book.id)
            }
        }
    }

    async _gcLocalBlobs() {
        try {
            const [books, fonts, coverHashes, fontHashes] = await Promise.all([
                getAllBookRecords(),
                getAllFontRecords(),
                getAllCoverBlobHashes(),
                getAllFontBlobHashes(),
            ])
            const liveCovers = new Set()
            for (const b of books) {
                if (b && !b.hiddenLocally && b.coverHash) liveCovers.add(b.coverHash)
            }
            for (const ch of coverHashes) {
                if (!liveCovers.has(ch)) await deleteCoverBlob(ch)
            }
            const liveFonts = new Set()
            for (const f of fonts) {
                if (f && !f.deleted && f.blobHash) liveFonts.add(f.blobHash)
            }
            for (const fh of fontHashes) {
                if (!liveFonts.has(fh)) await deleteFontBlob(fh)
            }
        } catch (err) {
            console.debug('Local blob GC skipped:', err)
        }
    }

    async getCompactionStatus() {
        const [allRecords, allDevices] = await Promise.all([
            getAllSyncRecords(),
            getAllDeviceRecords(),
        ])
        const activeDevices = []
        let tombstoneCount = 0
        let retiredDeviceCount = 0
        for (const r of allRecords) {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'device' && p.field === 'member') {
                if (r.value?.active) activeDevices.push(p.deviceId)
                else {
                    retiredDeviceCount += 1
                    tombstoneCount += 1
                }
            } else if (isPurgeableTombstone(r)) {
                tombstoneCount += 1
            } else if (p?.kind === 'book' && p.field === 'delete') {
                const prop = Number(r.value?.proposedAt) || 0
                const canc = Number(r.value?.cancelledAt) || 0
                if (prop > 0 && prop > canc) tombstoneCount += 1
            }
        }

        // Identify active peers that are behind our seen vector (blocking automatic compaction)
        const devMap = new Map(allDevices.map(d => [d.deviceId, d]))
        const selfSeen = this.gcState.seenMatrix[this.endpointId] || {}
        const blockingPeers = []
        if (tombstoneCount > retiredDeviceCount) {
            for (const devId of activeDevices) {
                if (devId === this.endpointId) continue
                const peerRow = this.gcState.seenMatrix[devId] || {}
                let behind = false
                for (const [origin, sHlc] of Object.entries(selfSeen)) {
                    const pHlc = peerRow[origin]
                    if (!pHlc || hlcCompare(pHlc, sHlc) < 0) {
                        behind = true
                        break
                    }
                }
                if (behind) {
                    const dev = devMap.get(devId)
                    blockingPeers.push({
                        deviceId: devId,
                        name: dev?.name || 'Paired Device',
                        lastSeenAt: this.getPeerLastSeenAt(dev || { deviceId: devId }),
                    })
                }
            }
        }

        return {
            groupId: this.gcState.groupId || '',
            gen: this.gcState.gen || 1,
            tombstoneCount,
            retiredDeviceCount,
            blockingPeers,
        }
    }

    /**
     * Explicit Generation Rollover (triggered from Sync Settings "Compact & Clear History").
     * Purges all tombstones, hidden globally-deleted books, retired devices, and old gcFloor,
     * bumping `(gen, genId)` so online peers and gateways roll over cleanly.
     */
    async rollGeneration() {
        const result = await this._withSyncLock(async () => {
            await this._ensureGroupIdForPairingLocked()
            const groupId = this.gcState.groupId
            const newGen = (this.gcState.gen || 1) + 1
            const newGenId = `${this.endpointId || 'local'}:${Date.now()}`

            const [allRecords, allBooks] = await Promise.all([
                getAllSyncRecords(),
                getAllBookRecords(),
            ])
            const bookByHash = new Map(allBooks.map(b => [b.contentHash, b]))

            const retiredDevices = new Set()
            const purgeBooks = new Set()
            for (const r of allRecords) {
                const p = parseSyncKey(r.key)
                if (!p) continue
                if (p.kind === 'device' && p.field === 'member' && !r.value?.active) {
                    retiredDevices.add(p.deviceId)
                } else if (p.kind === 'book' && p.field === 'delete') {
                    const prop = Number(r.value?.proposedAt) || 0
                    const canc = Number(r.value?.cancelledAt) || 0
                    const localBook = bookByHash.get(p.contentHash)
                    if (r.value?.purged || (prop > 0 && prop > canc && (!localBook || localBook.hiddenLocally))) {
                        purgeBooks.add(p.contentHash)
                    }
                }
            }

            const toDelete = []
            for (const r of allRecords) {
                const p = parseSyncKey(r.key)
                if (!p) continue
                if (isPurgeableTombstone(r)) {
                    toDelete.push(r.key)
                    continue
                }
                const ch = bookContentHashFromKey(r.key)
                if (ch && purgeBooks.has(ch)) {
                    toDelete.push(r.key)
                    continue
                }
                if ((p.kind === 'device' || p.kind === 'settings') && retiredDevices.has(p.deviceId)) {
                    toDelete.push(r.key)
                    continue
                }
            }

            if (toDelete.length > 0) {
                await deleteSyncRecordsBatch(toDelete)
                await this._cleanupMaterializedDeletedKeysLocked(toDelete)
            }

            // Reset gcState for the new generation
            const selfRow = {}
            const lastLocal = this.settings?.lastLocalHlc
            if (lastLocal && !hlcIsZero(lastLocal) && lastLocal.node) {
                selfRow[lastLocal.node] = lastLocal
            }
            this.gcState = normalizeGcState({
                groupId,
                gen: newGen,
                genId: newGenId,
                seenMatrix: this.endpointId && Object.keys(selfRow).length ? { [this.endpointId]: selfRow } : {},
                gcFloor: {},
            })
            await saveGcState(encodeGcState(this.gcState))

            const latestSeq = await getLatestSyncSeq()
            this.settings = {
                ...this.settings,
                lastGroupId: groupId,
                lastGroupGen: newGen,
                lastGroupGenId: newGenId,
                lastSyncedSeq: latestSeq,
            }
            await saveSyncSettings(this.settings)

            // Stamp surviving books with the new generation
            const remainingBooks = await getAllBookRecords()
            for (const b of remainingBooks) {
                if (b?.contentHash && !b.hiddenLocally) {
                    if (b.syncedGroupId !== groupId || b.syncedGen !== newGen) {
                        await updateBookProgress(b.id, { syncedGroupId: groupId, syncedGen: newGen })
                    }
                }
            }

            // Clear per-peer delta seq cache & stale caches for retired devices
            this.peerLastRemoteSeq.clear()
            const activeAfterRoll = (await getAllDeviceRecords())
                .filter(d => d?.deviceId && isDeviceActive(d))
                .map(d => d.deviceId)
            await this._pruneStalePeerStateLocked(activeAfterRoll)
            this._savePeerCaches()

            return { gen: newGen, purgedCount: toDelete.length }
        })

        await this._gcLocalBlobs()
        this.callbacks.onLibraryChanged?.()
        this.callbacks.onThemesOrFontsChanged?.()
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        if (this.node) {
            this.syncAllPeers().catch(() => {})
        }
        return result
    }

    async _ensureSelfDeviceRecord({ reactivate = false } = {}) {
        if (!this.endpointId) return null
        const effectiveRelay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')

        const entries = []
        const [memberRec, profileRec, relayRec] = await Promise.all([
            getSyncRecord(Keys.devMember(this.endpointId)),
            getSyncRecord(Keys.devProfile(this.endpointId)),
            getSyncRecord(Keys.devRelay(this.endpointId)),
        ])

        if (!memberRec || (reactivate && !memberRec.value?.active)) {
            entries.push({
                key: Keys.devMember(this.endpointId),
                value: { active: true },
            })
        }
        if (!profileRec) {
            entries.push({
                key: Keys.devProfile(this.endpointId),
                value: {
                    name: this.settings.deviceName || guessDefaultDeviceName(),
                    color: this.settings.deviceColor || '',
                    isGateway: false,
                },
            })
        }
        if (!relayRec || (relayRec.value?.relayUrl || '') !== effectiveRelay) {
            entries.push({
                key: Keys.devRelay(this.endpointId),
                value: { relayUrl: effectiveRelay },
            })
        }

        if (entries.length > 0) {
            await this._putLocalRecords(entries, { push: Boolean(this.node) })
        }

        const selfDev = await getDeviceRecord(this.endpointId)
        this._selfDevice = selfDev
        if (selfDev && (selfDev.name !== this.settings.deviceName || (selfDev.color || '') !== (this.settings.deviceColor || ''))) {
            this.settings = { ...this.settings, deviceName: selfDev.name, deviceColor: selfDev.color || '' }
            await saveSyncSettings(this.settings)
        }
        return selfDev
    }

    async updateDeviceProfile(targetDeviceId, { name, color }) {
        if (!targetDeviceId) return null
        const existing = await getDeviceRecord(targetDeviceId)
        if (!existing) return null
        const nextName = name !== undefined ? (name.trim() || existing.name || 'Device') : existing.name
        const nextColor = color !== undefined ? color.trim() : (existing.color || '')
        if (nextName === existing.name && nextColor === (existing.color || '')) return existing

        await this._putLocalRecords([{
            key: Keys.devProfile(targetDeviceId),
            value: {
                name: nextName,
                color: nextColor,
                isGateway: Boolean(existing.isGateway),
            },
        }], { push: true, entityKey: `dev:${targetDeviceId}` })

        const updated = await getDeviceRecord(targetDeviceId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this.callbacks.onLibraryChanged?.()
        return updated
    }

    async updateConfig({ deviceName, deviceColor, relayUrl, gatewayUrl, stunServers }) {
        const relayChanged = relayUrl !== undefined && relayUrl.trim() !== (this.settings.relayUrl || '').trim()
        const gwChanged = gatewayUrl !== undefined && gatewayUrl.trim() !== (this.settings.gatewayUrl || '').trim()
        if (relayUrl !== undefined) {
            this.settings = { ...this.settings, relayUrl: relayUrl.trim() }
            await saveSyncSettings(this.settings)
        }
        if (gatewayUrl !== undefined) {
            this.settings = { ...this.settings, gatewayUrl: gatewayUrl.trim() }
            await saveSyncSettings(this.settings)
        }
        if (stunServers !== undefined) {
            this.settings = { ...this.settings, stunServers: stunServers.trim() }
            await saveSyncSettings(this.settings)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }

        if (deviceName !== undefined || deviceColor !== undefined) {
            if (this.endpointId) {
                await this.updateDeviceProfile(this.endpointId, {
                    ...(deviceName !== undefined ? { name: deviceName.trim() || guessDefaultDeviceName() } : {}),
                    ...(deviceColor !== undefined ? { color: deviceColor.trim() } : {}),
                })
            } else {
                this.settings = {
                    ...this.settings,
                    ...(deviceName !== undefined ? { deviceName: deviceName.trim() || guessDefaultDeviceName() } : {}),
                    ...(deviceColor !== undefined ? { color: deviceColor.trim() } : {}),
                }
                await saveSyncSettings(this.settings)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }

        if ((relayChanged && this._activeTransport === 'iroh') || (gwChanged && this.gwSyncMode !== 'off')) {
            await this.stop()
            await this._applyNetworkPolicy()
        }
    }

    // -------------------------------------------------------------------------
    // Synced Themes, Fonts, Group Config & Per-Device Settings API
    // -------------------------------------------------------------------------

    async deleteDevicePositionForBook(contentHash, deviceId) {
        if (!contentHash || !deviceId) return
        await deletePosition(contentHash, deviceId)
        await this._putLocalRecords([{
            key: Keys.position(contentHash, deviceId),
            value: normalizePositionValue({ deleted: true }),
        }], { push: Boolean(this.node), entityKey: Keys.position(contentHash, deviceId) })
    }

    async saveAndSyncTheme(themeObj) {
        if (!themeObj?.id) return null
        const val = normalizeThemeValue({ ...themeObj, deleted: false })
        await this._putLocalRecords([{
            key: Keys.theme(themeObj.id),
            value: val,
        }], { push: true, entityKey: `theme:${themeObj.id}` })
        return getThemeRecord(themeObj.id)
    }

    async deleteAndSyncTheme(themeId) {
        if (!themeId) return
        const existing = await getThemeRecord(themeId)
        if (!existing) return
        const val = normalizeThemeValue({ ...existing, deleted: true })
        await this._putLocalRecords([{
            key: Keys.theme(themeId),
            value: val,
        }], { push: true, entityKey: `theme:${themeId}` })
    }

    async saveAndSyncFont({ id, name, kind, bytes, blob, mimeType }) {
        const rawBytes = bytes instanceof Uint8Array
            ? bytes
            : (blob instanceof Blob ? new Uint8Array(await blob.arrayBuffer()) : null)
        if (!rawBytes || rawBytes.byteLength === 0) return null
        const resolvedMime = mimeType
            || (kind === 'css' ? FONT_BUNDLE_MIME : detectFontMime(rawBytes))
        const fontBlob = blob instanceof Blob ? blob : new Blob([rawBytes], { type: resolvedMime })
        const blobHash = await sha256Hex(rawBytes)
        await saveFontBlob(blobHash, fontBlob, resolvedMime)

        const all = await getAllFontRecords()
        const fontId = id || Date.now().toString(36)
        const entries = []
        for (const existing of all) {
            if (!existing.deleted && existing.name === name && existing.id !== fontId) {
                entries.push({
                    key: Keys.font(existing.id),
                    value: normalizeFontValue({ ...existing, deleted: true }),
                })
            }
        }
        entries.push({
            key: Keys.font(fontId),
            value: normalizeFontValue({
                name: name || 'Custom Font',
                kind: kind === 'css' ? 'css' : 'file',
                blobHash,
                blobSize: rawBytes.byteLength,
                deleted: false,
            }),
        })
        await this._putLocalRecords(entries, { push: true, entityKey: `font:${fontId}` })
        return getFontRecord(fontId)
    }

    async deleteAndSyncFont(fontId) {
        if (!fontId) return
        const existing = await getFontRecord(fontId)
        if (!existing) return
        await this._putLocalRecords([{
            key: Keys.font(fontId),
            value: normalizeFontValue({ ...existing, deleted: true }),
        }], { push: true, entityKey: `font:${fontId}` })
    }

    notifyLocalReaderSettingsChanged(readerSettings) {
        if (!this.endpointId) return
        if (this.settingsPushTimer) clearTimeout(this.settingsPushTimer)
        this.settingsPushTimer = setTimeout(() => {
            this.settingsPushTimer = null
            this._saveAndPushLocalSettings(readerSettings).catch(() => {})
        }, SETTINGS_DEBOUNCE_MS)
    }

    async _saveAndPushLocalSettings(readerSettings) {
        if (!this.endpointId) return
        const syncable = extractSyncableReaderSettings(readerSettings)
        await this._putLocalRecords([{
            key: Keys.settings(this.endpointId),
            value: syncable,
        }], { push: true, entityKey: `settings:${this.endpointId}` })
    }

    async setSharedStunServers(stunServers) {
        const value = String(stunServers || '').trim()
        const existing = await getGroupConfig().catch(() => null)
        const nextVal = normalizeGroupConfigValue({
            stunServers: value,
            gatewayUrl: typeof existing?.gatewayUrl === 'string' ? existing.gatewayUrl : this.sharedGatewayUrl,
        })
        await this._putLocalRecords([{
            key: Keys.groupConfig(),
            value: nextVal,
        }], { push: true, entityKey: 'groupConfig' })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        return getGroupConfig()
    }

    async setSharedGatewayUrl(gatewayUrl) {
        const value = String(gatewayUrl || '').trim()
        const existing = await getGroupConfig().catch(() => null)
        const prevEffective = this.gatewayUrl
        const nextVal = normalizeGroupConfigValue({
            stunServers: typeof existing?.stunServers === 'string' ? existing.stunServers : this.sharedStunServers,
            gatewayUrl: value,
        })
        await this._putLocalRecords([{
            key: Keys.groupConfig(),
            value: nextVal,
        }], { push: true, entityKey: 'groupConfig' })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        if (this.gwSyncMode !== 'off' && this.gatewayUrl !== prevEffective) {
            await this.stop()
            await this._applyNetworkPolicy()
        }
        return getGroupConfig()
    }

    // -------------------------------------------------------------------------
    // Node Lifecycle
    // -------------------------------------------------------------------------

    async start(preferredTransport = null) {
        if (this.node) return
        if (this._startPromise) return this._startPromise
        this._startPromise = this._startImpl(preferredTransport).finally(() => {
            this._startPromise = null
        })
        return this._startPromise
    }

    async _startImpl(preferredTransport = null) {
        if (this.node) return
        this._setStatus('starting')
        const transport = preferredTransport
            || (this.canP2pSyncNow() ? 'iroh' : (this.canGwSyncNow() ? 'gateway' : (this.syncMode !== 'off' ? 'iroh' : 'gateway')))

        if (transport === 'gateway') {
            try {
                if (!this.gatewayUrl) {
                    throw new Error('Gateway address is not configured')
                }
                if (!Array.isArray(this.settings.secretKey) || this.settings.secretKey.length !== 32) {
                    const bytes = new Uint8Array(32)
                    crypto.getRandomValues(bytes)
                    this.settings = { ...this.settings, secretKey: Array.from(bytes) }
                    await saveSyncSettings(this.settings)
                }
                const secretBytes = new Uint8Array(this.settings.secretKey)
                const { privateKey, endpointId } = await importEd25519Key(secretBytes)
                this.endpointId = endpointId
                if (this.settings.endpointId !== this.endpointId) {
                    this.settings = { ...this.settings, endpointId: this.endpointId }
                    await saveSyncSettings(this.settings)
                }

                const node = new GatewayNode(this.endpointId, privateKey, this.gatewayUrl)
                this.node = node
                this._activeTransport = 'gateway'
                this.relayUrl = ''

                await this.ensureLocalBooksIndexed()
                await this._backfillSyncRecordsIfNeeded()
                await this._ensureSelfDeviceRecord()

                node.set_on_incoming_stream((peerId, headerJson, body, responder) => {
                    this._handleIncomingStream(peerId, headerJson, body, responder).catch(err => {
                        console.warn('Incoming gateway sync stream error:', err)
                    })
                })
                node.set_on_peer_status((peerId, online) => {
                    if (online) this.onlinePeers.add(peerId)
                    else this.onlinePeers.delete(peerId)
                    this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                })

                const connected = await node.wait_online(10_000)
                this.relayUrl = ''
                await this._ensureSelfDeviceRecord()
                this._setStatus(connected ? 'online' : 'offline')

                const rawSettings = await getRawReaderSettings()
                if (rawSettings && !(await getSyncRecord(Keys.settings(this.endpointId)))) {
                    await this._putLocalRecords([{
                        key: Keys.settings(this.endpointId),
                        value: extractSyncableReaderSettings(rawSettings),
                    }])
                }

                await this._emitPendingDeleteProposals()
                this._startReconnectLoop()
                this.syncAllPeers()
            } catch (err) {
                console.error('Failed to start gateway sync node:', err)
                this._activeTransport = ''
                this._setStatus('error', err?.message || String(err))
            }
            return
        }

        try {
            const mod = await loadWasmModule()
            if (!Array.isArray(this.settings.secretKey) || this.settings.secretKey.length !== 32) {
                const bytes = new Uint8Array(32)
                crypto.getRandomValues(bytes)
                this.settings = { ...this.settings, secretKey: Array.from(bytes) }
                await saveSyncSettings(this.settings)
            }
            const secretBytes = new Uint8Array(this.settings.secretKey)
            const customRelay = this.settings.relayUrl?.trim() || null
            const node = await mod.SyncNode.create(secretBytes, customRelay)
            this.node = node
            this._activeTransport = 'iroh'
            this.endpointId = node.endpoint_id()
            if (this.settings.endpointId !== this.endpointId) {
                this.settings = { ...this.settings, endpointId: this.endpointId }
                await saveSyncSettings(this.settings)
            }

            await this.ensureLocalBooksIndexed()
            await this._backfillSyncRecordsIfNeeded()
            await this._ensureSelfDeviceRecord()

            node.set_on_incoming_stream((peerId, headerJson, body, responder) => {
                this._handleIncomingStream(peerId, headerJson, body, responder).catch(err => {
                    console.warn('Incoming sync stream error:', err)
                })
            })
            node.set_on_peer_status((peerId, online) => {
                if (online) this.onlinePeers.add(peerId)
                else this.onlinePeers.delete(peerId)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            })

            const relay = await Promise.race([
                node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 10_000)),
            ])
            this.relayUrl = relay || node.relay_url() || this.settings.relayUrl || ''
            await this._ensureSelfDeviceRecord()
            this._setStatus(this.relayUrl ? 'online' : 'offline')

            const rawSettings = await getRawReaderSettings()
            if (rawSettings && !(await getSyncRecord(Keys.settings(this.endpointId)))) {
                await this._putLocalRecords([{
                    key: Keys.settings(this.endpointId),
                    value: extractSyncableReaderSettings(rawSettings),
                }])
            }

            await this._emitPendingDeleteProposals()
            this._startReconnectLoop()
            this.syncAllPeers()
        } catch (err) {
            console.error('Failed to start Iroh sync node:', err)
            this._setStatus('error', err?.message || String(err))
        }
    }

    async stop() {
        this.cancelPairingSession()
        if (this.reconnectTimer) {
            clearInterval(this.reconnectTimer)
            this.reconnectTimer = null
        }
        for (const timer of this.positionPushTimers.values()) clearTimeout(timer)
        this.positionPushTimers.clear()
        if (this.settingsPushTimer) {
            clearTimeout(this.settingsPushTimer)
            this.settingsPushTimer = null
        }
        this.onlinePeers.clear()
        this.peerErrors.clear()
        this.syncingPeers.clear()

        if (this.node) {
            const n = this.node
            this.node = null
            this._activeTransport = ''
            try { await n.close() } catch { /* ignore */ }
        }
        this.relayUrl = ''
        this._setStatus('disabled')
    }

    _startReconnectLoop() {
        if (this.reconnectTimer) clearInterval(this.reconnectTimer)
        this.reconnectTimer = setInterval(() => {
            if (!this.node || document.visibilityState !== 'visible') return
            if (this._activeTransport === 'gateway') {
                if (!this.node.is_connected?.()) {
                    this.node.wait_online(8_000).then(ok => {
                        if (ok) {
                            this._setStatus('online')
                            this.syncAllPeers({ onlyOffline: true })
                        }
                    }).catch(() => {})
                } else {
                    this.syncAllPeers({ onlyOffline: true })
                }
                return
            }
            const r = this.node.relay_url()
            if (r && r !== this.relayUrl) {
                this.relayUrl = r
                this._ensureSelfDeviceRecord().catch(() => {})
                this._setStatus('online')
            }
            this.syncAllPeers({ onlyOffline: true })
        }, RECONNECT_INTERVAL_MS)
    }

    async ensureLocalBooksIndexed() {
        const books = await getAllBookRecords()
        const now = Date.now()
        let updatedAny = false

        for (const book of books) {
            const updates = {}
            let dirty = false
            const oldHash = book.contentHash || book.id

            if (!book.contentHash) {
                const fileBlob = await getBookFile(book.id)
                if (fileBlob) {
                    try {
                        const buf = await fileBlob.arrayBuffer()
                        const hash = await sha256Hex(buf)
                        updates.contentHash = hash
                        updates.fileSize = fileBlob.size
                        updates.mimeType = fileBlob.type || ''
                        updates.hasFile = true
                        await rekeyBookPositionsAndBookmarks(oldHash, hash)
                        dirty = true
                    } catch (err) {
                        console.warn('Could not hash book:', book.title, err)
                    }
                }
            }

            const contentHash = updates.contentHash || book.contentHash || book.id

            const legacyCover = book.coverDataUrl || book.coverBlob || null
            if (legacyCover && !book.coverHash) {
                const compressed = await compressCoverForSync(legacyCover)
                if (compressed) {
                    await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
                    updates.coverHash = compressed.hash
                    updates.coverHlc = (book.coverHlc?.wall || book.coverHlc?.node)
                        ? book.coverHlc
                        : { wall: book.addedAt || now, counter: 0, node: this.endpointId || 'local' }
                    dirty = true
                }
            } else if (legacyCover && book.coverHash && !(await hasCoverBlob(book.coverHash))) {
                const compressed = await compressCoverForSync(legacyCover)
                if (compressed) {
                    await saveCoverBlob(book.coverHash, compressed.blob, compressed.mimeType)
                    if (compressed.hash !== book.coverHash) {
                        await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
                    }
                    dirty = true
                }
            }

            if (!book.metaHlc) {
                updates.metaHlc = { wall: book.addedAt || now, counter: 0, node: this.endpointId || 'local' }
                dirty = true
            }
            if (!book.completedHlc) {
                updates.completedHlc = book.completed
                    ? { wall: book.lastOpenedAt || now, counter: 0, node: this.endpointId || 'local' }
                    : { wall: 0, counter: 0, node: '' }
                dirty = true
            }
            if (!book.coverHlc) {
                updates.coverHlc = { wall: 0, counter: 0, node: '' }
                dirty = true
            }

            if (this.endpointId) {
                const legacyPos = await getPosition(contentHash, 'local')
                if (legacyPos) {
                    const existingSelf = await getPosition(contentHash, this.endpointId)
                    if (!existingSelf || hlcCompare(legacyPos.hlc, existingSelf.hlc) > 0) {
                        await savePosition({
                            ...legacyPos,
                            deviceId: this.endpointId,
                            hlc: legacyPos.hlc
                                ? { ...legacyPos.hlc, node: this.endpointId }
                                : { wall: legacyPos.readAt || now, counter: 0, node: this.endpointId },
                        })
                    }
                    await deletePosition(contentHash, 'local')
                    await deleteSyncRecord(Keys.position(contentHash, 'local'))
                    if (book.activeSource?.type === 'local' && book.activeSource.deviceId === 'local') {
                        updates.activeSource = { ...book.activeSource, deviceId: this.endpointId }
                        dirty = true
                    }
                } else if (book.lastCfi && book.activeSource?.type !== 'synced') {
                    const allPos = await getPositionsForBook(contentHash)
                    if (allPos.length === 0) {
                        const ts = book.lastOpenedAt || book.addedAt || now
                        const hlc = { wall: ts, counter: 0, node: this.endpointId }
                        await savePosition({
                            contentHash,
                            deviceId: this.endpointId,
                            cfi: book.lastCfi,
                            fraction: book.progressFraction || 0,
                            chapter: book.lastChapter || '',
                            locationLabel: book.locationLabel || '',
                            readAt: ts,
                            hlc,
                        })
                        updates.activeHlc = hlc
                        updates.activeSource = { type: 'local', deviceId: this.endpointId, updatedAt: ts }
                        dirty = true
                    }
                }
            }

            if (dirty) {
                await updateBookProgress(book.id, updates)
                updatedAny = true
            }
        }

        // Deduplicate any legacy books sharing the same contentHash
        const refreshed = await getAllBookRecords()
        const byHash = new Map()
        for (const b of refreshed) {
            if (!b.contentHash) continue
            let list = byHash.get(b.contentHash)
            if (!list) { list = []; byHash.set(b.contentHash, list) }
            list.push(b)
        }
        for (const [, dups] of byHash) {
            if (dups.length <= 1) continue
            dups.sort((a, b) => {
                const scoreA = (a.hasFile ? 4 : 0) + (a.id === a.contentHash ? 2 : 0) + (!a.hiddenLocally ? 1 : 0)
                const scoreB = (b.hasFile ? 4 : 0) + (b.id === b.contentHash ? 2 : 0) + (!b.hiddenLocally ? 1 : 0)
                return scoreB - scoreA
            })
            const keeper = dups[0]
            for (let i = 1; i < dups.length; i++) {
                const dup = dups[i]
                if (!keeper.hasFile && dup.hasFile) {
                    const blob = await getBookFile(dup.id)
                    if (blob) {
                        await saveBookFile(keeper.id, blob)
                        keeper.hasFile = true
                    }
                }
                if (!keeper.coverHash && dup.coverHash) {
                    keeper.coverHash = dup.coverHash
                    keeper.coverHlc = dup.coverHlc
                }
                await deleteBookFile(dup.id)
                await deleteBookRecordOnly(dup.id)
            }
            await saveBook(keeper)
            updatedAny = true
        }

        if (updatedAny) this.callbacks.onLibraryChanged?.()
    }

    async _emitPendingDeleteProposals() {
        const books = await getAllBookRecords()
        let foundAny = false
        for (const b of books) {
            if (!b?.contentHash || b.hiddenLocally || !isBookGloballyDeleted(b)) continue
            const ds = normalizeDeleteState(b.deleteState)
            if (!ds || ds.proposedBy === this.endpointId) continue
            const key = deleteProposalKey(ds)
            if (!key || b.dismissedDeleteProposals?.[key] || this._pendingProposals.has(key)) continue
            const proposer = await getDeviceRecord(ds.proposedBy)
            this._pendingProposals.set(key, {
                contentHash: b.contentHash,
                bookId: b.id,
                title: b.title,
                author: b.author,
                hasFile: Boolean(b.hasFile),
                deviceId: ds.proposedBy,
                deviceName: proposer?.name || 'another device',
                proposedAt: ds.proposedAt,
                key,
            })
            foundAny = true
        }
        if (foundAny) {
            this.callbacks.onDeleteProposals?.(Array.from(this._pendingProposals.values()))
        }
    }

    async prepareNewBookMetadata(file, coverBlobOrDataUrl) {
        const buf = await file.arrayBuffer()
        const contentHash = await sha256Hex(buf)
        let coverHash = null
        let coverHlc = { wall: 0, counter: 0, node: '' }
        const now = Date.now()
        if (coverBlobOrDataUrl) {
            const compressed = await compressCoverForSync(coverBlobOrDataUrl)
            if (compressed) {
                coverHash = compressed.hash
                coverHlc = { wall: now, counter: 0, node: this.endpointId || 'local' }
                await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
            }
        }
        return {
            contentHash,
            fileSize: file.size,
            mimeType: file.type || '',
            coverHash,
            coverHlc,
            metaHlc: { wall: now, counter: 0, node: this.endpointId || 'local' },
            completedHlc: { wall: 0, counter: 0, node: '' },
        }
    }

    // -------------------------------------------------------------------------
    // Pairing (Protocol v9)
    // -------------------------------------------------------------------------

    async startPairingSession() {
        if (!this.isEnabled) {
            throw new Error('Enable P2P Sync or GW Sync first to show a pairing code')
        }
        if (!this.node) {
            await this.start()
        }
        if (!this.node) throw new Error(this.lastError || 'Sync node could not start')

        // NEVER copy GatewayNode's WebSocket URL into this.relayUrl!
        if (this._activeTransport !== 'gateway' && !this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) {
                this._setStatus('online')
            }
        }
        await this._ensureSelfDeviceRecord({ reactivate: true })
        await this._withSyncLock(() => this._ensureGroupIdForPairingLocked())

        const secret = randomSecretBase64Url(16)
        const expiresAt = Date.now() + PAIRING_TTL_MS
        const localGw = (this.settings.gatewayUrl || '').trim()
        const sharedGw = (this.sharedGatewayUrl || '').trim()
        const payload = {
            v: PROTOCOL_VERSION,
            id: this.endpointId,
            r: this._activeTransport === 'gateway' ? '' : (this.relayUrl || ''),
            s: secret,
            n: this.deviceName,
            ...(this.deviceColor ? { c: this.deviceColor } : {}),
            ...(this.settings.relayUrl?.trim() ? { cr: true } : {}),
            ...(localGw ? { gwl: localGw } : (sharedGw ? { gw: sharedGw } : {})),
        }
        const code = PAIRING_PREFIX + toBase64Url(JSON.stringify(payload))
        this.activePairing = { secret, expiresAt, code }
        return { code, expiresAt, endpointId: this.endpointId, relayUrl: this.relayUrl }
    }

    cancelPairingSession() {
        this.activePairing = null
    }

    _serializeDeviceWire(dev) {
        return {
            deviceId: dev.deviceId,
            name: dev.name || 'Paired Device',
            color: dev.color || '',
            relayUrl: dev.relayUrl || '',
            isGateway: Boolean(dev.isGateway),
        }
    }

    async _recordPairedDevice(deviceId, info, { push = true } = {}) {
        const relayUrl = info?.relayUrl || ''
        if (relayUrl) this.peerRelayHints.set(deviceId, relayUrl)
        const entries = [
            { key: Keys.devMember(deviceId), value: { active: true } },
            {
                key: Keys.devProfile(deviceId),
                value: {
                    name: info?.name || 'Paired Device',
                    color: info?.color || '',
                    isGateway: Boolean(info?.isGateway),
                },
            },
        ]
        // Only seed relay if no record exists yet (owning device remains authoritative)
        if (!(await getSyncRecord(Keys.devRelay(deviceId))) && relayUrl) {
            entries.push({
                key: Keys.devRelay(deviceId),
                hlc: { wall: Date.now(), counter: 0, node: deviceId },
                value: { relayUrl },
            })
        }
        await this._putLocalRecords(entries, { push })
        const peer = await getDeviceRecord(deviceId)
        if (peer) {
            await saveDevice({ ...peer, lastSeenAt: Date.now() })
        }
        return getDeviceRecord(deviceId)
    }

    async pairWithCode(rawCode, { confirmRelaySwitch } = {}) {
        const ticket = parsePairingCode(rawCode)

        const ticketRelay = (ticket.relayUrl || '').trim()
        const currentRelay = (this.settings.relayUrl || '').trim()
        if (ticket.customRelay && ticketRelay) {
            let shouldAdopt = false
            if (!currentRelay) {
                shouldAdopt = true
            } else if (normalizeRelayUrl(currentRelay) !== normalizeRelayUrl(ticketRelay)) {
                shouldAdopt = confirmRelaySwitch
                    ? Boolean(await confirmRelaySwitch(currentRelay, ticketRelay))
                    : false
            }
            if (shouldAdopt) {
                this.settings = { ...this.settings, relayUrl: ticketRelay }
                await saveSyncSettings(this.settings)
                if (this.node) await this.stop()
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }

        if (ticket.gatewayUrl) {
            if (ticket.gatewayShared) {
                if (!this.sharedGatewayUrl) {
                    this.sharedGatewayUrl = ticket.gatewayUrl
                    const existing = await getGroupConfig().catch(() => null)
                    await saveGroupConfig({
                        stunServers: typeof existing?.stunServers === 'string' ? existing.stunServers.trim() : this.sharedStunServers,
                        gatewayUrl: ticket.gatewayUrl,
                        hlc: existing?.hlc || { wall: 0, counter: 0, node: '' },
                    })
                    this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                }
            } else if (!(this.settings.gatewayUrl || '').trim()) {
                this.settings = { ...this.settings, gatewayUrl: ticket.gatewayUrl }
                await saveSyncSettings(this.settings)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }

        if (!this.isEnabled) {
            throw new Error('Enable P2P Sync or GW Sync first to pair with another device')
        }
        if (!this.node) {
            await this.start()
        }
        if (!this.node) throw new Error(this.lastError || 'Sync node could not start')
        if (ticket.endpointId === this.endpointId) {
            throw new Error('Cannot pair a device with itself')
        }

        if (this._activeTransport !== 'gateway' && !this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) this._setStatus('online')
        }
        const selfDev = await this._ensureSelfDeviceRecord({ reactivate: true })
        const hadNoGroup = !this.gcState.groupId

        if (this._activeTransport === 'gateway') {
            const gwId = this.node.gateway_endpoint_id?.() || ''
            if (gwId && ticket.endpointId !== gwId) {
                const knownGw = await getDeviceRecord(gwId)
                const isPairedWithGw = isDeviceActive(knownGw)
                let gwResp
                if (isPairedWithGw) {
                    gwResp = await this.node.send_rpc(
                        gwId,
                        null,
                        JSON.stringify({
                            type: 'PAIR_WITH_CODE',
                            v: PROTOCOL_VERSION,
                            code: rawCode.trim(),
                        }),
                        null,
                    )
                } else {
                    gwResp = await this.node.send_rpc(
                        gwId,
                        null,
                        JSON.stringify({
                            type: 'PAIR_REQUEST',
                            v: PROTOCOL_VERSION,
                            targetId: ticket.endpointId,
                            secret: ticket.secret,
                            device: this._serializeDeviceWire(selfDev),
                            ...this._gcHeaderSummary(),
                        }),
                        null,
                    )
                }
                const gwHeader = JSON.parse(gwResp.headerJson)
                if (!gwHeader.ok) {
                    throw new Error(gwHeader.error || 'Gateway pairing failed')
                }
                if (hadNoGroup) this._justJoinedGroup = true
                if (gwHeader.gateway?.deviceId) {
                    await this._recordPairedDevice(gwHeader.gateway.deviceId, {
                        ...gwHeader.gateway,
                        isGateway: true,
                    }, { push: false })
                }
                const remoteDev = gwHeader.device || {}
                const peerId = remoteDev.deviceId || ticket.endpointId
                const peer = await this._recordPairedDevice(peerId, {
                    name: remoteDev.name || ticket.deviceName || 'Paired Device',
                    color: remoteDev.color || ticket.deviceColor || '',
                    relayUrl: remoteDev.relayUrl || ticket.relayUrl || '',
                    isGateway: Boolean(remoteDev.isGateway || ticket.isGateway),
                }, { push: false })
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this.syncWithPeer(gwId).catch(() => {})
                return peer
            }
        }

        const resp = await this.node.send_rpc(
            ticket.endpointId,
            ticket.relayUrl || null,
            JSON.stringify({
                type: 'PAIR_REQUEST',
                v: PROTOCOL_VERSION,
                secret: ticket.secret,
                device: this._serializeDeviceWire(selfDev),
                ...this._gcHeaderSummary(),
            }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok) {
            throw new Error(header.error || 'Pairing rejected')
        }

        if (hadNoGroup) this._justJoinedGroup = true
        const remoteDev = header.device || {}
        const peer = await this._recordPairedDevice(ticket.endpointId, {
            name: remoteDev.name || ticket.deviceName || 'Paired Device',
            color: remoteDev.color || ticket.deviceColor || '',
            relayUrl: remoteDev.relayUrl || ticket.relayUrl || '',
            isGateway: Boolean(remoteDev.isGateway || ticket.isGateway),
        }, { push: !hadNoGroup })

        this.onlinePeers.add(peer.deviceId)
        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this.syncWithPeer(peer.deviceId).catch(err => console.warn('Initial sync failed:', err))
        return peer
    }

    async removePeer(deviceId) {
        await this._putLocalRecords([{
            key: Keys.devMember(deviceId),
            value: { active: false },
        }], { push: true, entityKey: `dev:${deviceId}` })

        this.onlinePeers.delete(deviceId)
        this.peerErrors.delete(deviceId)
        this.peerAvailableFiles.delete(deviceId)
        this.peerRelayHints.delete(deviceId)
        this.node?.disconnect_peer(deviceId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
    }

    async removeSelf() {
        const peers = await getAllPeers(this.endpointId)
        if (this.node && this.endpointId && peers.length > 0) {
            const existing = await getSyncRecord(Keys.devMember(this.endpointId))
            const tombstone = {
                key: Keys.devMember(this.endpointId),
                hlc: hlcTickMonotonic(this.settings?.lastLocalHlc, existing?.hlc, this.endpointId, Date.now()),
                value: { active: false },
            }
            const payload = JSON.stringify({
                type: 'SYNC_PATCH',
                v: PROTOCOL_VERSION,
                ...this._gcHeaderSummary(),
                records: [tombstone],
            })
            await Promise.allSettled(
                peers.map(peer => this.node.send_rpc(
                    peer.deviceId,
                    this._relayHintForPeer(peer),
                    payload,
                    null,
                )),
            )
        }

        const prevGroupId = this.gcState.groupId || this.settings?.lastGroupId || ''
        const prevGroupGen = this.gcState.groupId ? (this.gcState.gen || 1) : (this.settings?.lastGroupGen || 1)
        const prevGroupGenId = this.gcState.groupId ? (this.gcState.genId || '') : (this.settings?.lastGroupGenId || '')

        await this._withSyncLock(async () => {
            // Preserve best-effort provenance on synced books so later rejoin can classify them
            if (prevGroupId) {
                const [books, syncRecs] = await Promise.all([
                    getAllBookRecords(),
                    getAllSyncRecords(),
                ])
                const syncedHashes = new Set()
                for (const r of syncRecs) {
                    const p = parseSyncKey(r.key)
                    if (p?.kind === 'book' && p.field === 'meta') syncedHashes.add(p.contentHash)
                }
                for (const b of books) {
                    if (b?.contentHash && syncedHashes.has(b.contentHash)) {
                        await updateBookProgress(b.id, {
                            syncedGroupId: prevGroupId,
                            syncedGen: prevGroupGen,
                        })
                    }
                }
            }

            for (const peer of peers) {
                await deleteDevice(peer.deviceId)
                this.onlinePeers.delete(peer.deviceId)
                this.peerAvailableFiles.delete(peer.deviceId)
                this.peerLocalFilesHash.delete(peer.deviceId)
                this.peerLastRemoteSeq.delete(peer.deviceId)
                this.peerRelayHints.delete(peer.deviceId)
                this.node?.disconnect_peer(peer.deviceId)
            }
            const oldEndpointId = this.endpointId || this.settings?.endpointId || ''
            if (oldEndpointId) await deleteDevice(oldEndpointId)
            await clearSyncRecords()
            this.gcState = normalizeGcState(null)
            await saveGcState(encodeGcState(this.gcState))
        })
        this._savePeerCaches()
        this._pendingRejoin = null
        this._justJoinedGroup = false

        if (this.node) await this.stop()
        this.settings = {
            ...this.settings,
            enabled: false,
            syncMode: 'off',
            gwSyncMode: 'off',
            secretKey: null,
            endpointId: '',
            lastGroupId: prevGroupId,
            lastGroupGen: prevGroupGen,
            lastGroupGenId: prevGroupGenId,
            lastSyncedSeq: 0,
            lastLocalHlc: null,
        }
        await saveSyncSettings(this.settings)
        this._selfDevice = null
        this.endpointId = ''
        this.relayUrl = ''
        this._setStatus('disabled')
    }

    _relayHintForPeer(peer) {
        if (!peer) return null
        return this.peerRelayHints.get(peer.deviceId) || peer.relayUrl || null
    }

    // -------------------------------------------------------------------------
    // Incoming Stream Dispatch (Protocol v9)
    // -------------------------------------------------------------------------

    async _handleIncomingStream(peerId, headerJson, body, responder) {
        let msg
        try {
            msg = JSON.parse(headerJson)
        } catch {
            await responder.reply(JSON.stringify({ ok: false, error: 'Malformed JSON' }), null)
            return
        }

        if (msg.v !== PROTOCOL_VERSION) {
            const incomingV = msg.v || msg.protocolVersion || 1
            const errMsg = incomingV < PROTOCOL_VERSION
                ? `Needs update to sync v${PROTOCOL_VERSION}`
                : `Protocol v${incomingV} — please update this device`
            this.peerErrors.set(peerId, errMsg)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            const replyErr = incomingV < PROTOCOL_VERSION
                ? `Protocol v${PROTOCOL_VERSION} required (yours is v${incomingV}) — please update this device`
                : `Peer is on protocol v${PROTOCOL_VERSION} (yours is v${incomingV}) — please update peer`
            await responder.reply(JSON.stringify({ ok: false, error: replyErr }), null)
            return
        }

        if (msg.type === 'PAIR_REQUEST') {
            await this._handlePairRequest(peerId, msg, responder)
            return
        }

        const peer = await getPeer(peerId)
        if (!peer) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Untrusted peer' }), null)
            this.node?.disconnect_peer(peerId)
            return
        }

        // Update purely local ephemeral transport hints (NEVER mutate synced CRDT records here!)
        if (typeof msg.relay === 'string' && msg.relay) {
            this.peerRelayHints.set(peerId, msg.relay)
        }
        await this._withSyncLock(async () => {
            const fresh = await getPeer(peerId)
            if (fresh) {
                await saveDevice({ ...fresh, lastSeenAt: Date.now() })
            }
        })

        switch (msg.type) {
            case 'SYNC_HELLO':
                await this._handleSyncHello(peerId, msg, responder)
                break
            case 'GET_GC_STATE':
                await this._handleGetGcState(peerId, msg, responder)
                break
            case 'SYNC_BUCKETS':
                await this._handleSyncBuckets(msg, responder)
                break
            case 'GET_RECORDS':
                await this._handleGetRecords(msg, responder)
                break
            case 'SYNC_PATCH':
                await this._handleSyncPatch(peerId, msg, responder)
                break
            case 'GET_LOCAL_FILES':
                await this._handleGetLocalFiles(responder)
                break
            case 'GET_BLOB':
                await this._handleGetBlob(peerId, msg, responder)
                break
            case 'WEBRTC_GET_BOOK':
                await this._handleWebRtcGetBook(peerId, msg, responder)
                break
            default:
                await responder.reply(JSON.stringify({ ok: false, error: `Unknown message type: ${msg.type}` }), null)
        }
    }

    async _handlePairRequest(peerId, msg, responder) {
        const actualPeerId = (typeof msg.forDeviceId === 'string' && msg.forDeviceId) ? msg.forDeviceId : peerId
        const session = this.activePairing
        if (!session || Date.now() > session.expiresAt) {
            this.activePairing = null
            await responder.reply(JSON.stringify({
                type: 'PAIR_ACCEPT',
                v: PROTOCOL_VERSION,
                ok: false,
                error: 'Pairing code expired — generate a new one on the other device',
            }), null)
            return
        }
        if (!constantTimeEqual(msg.secret || '', session.secret)) {
            await responder.reply(JSON.stringify({
                type: 'PAIR_ACCEPT',
                v: PROTOCOL_VERSION,
                ok: false,
                error: 'Invalid pairing secret',
            }), null)
            return
        }

        this.activePairing = null
        const remoteDev = msg.device || {}
        const peer = await this._recordPairedDevice(actualPeerId, {
            name: remoteDev.name || 'Paired Device',
            color: remoteDev.color || '',
            relayUrl: remoteDev.relayUrl || '',
            isGateway: Boolean(remoteDev.isGateway),
        }, { push: true })
        this.onlinePeers.add(actualPeerId)

        const selfDev = await this._ensureSelfDeviceRecord({ reactivate: true })
        await this._withSyncLock(() => this._ensureGroupIdForPairingLocked())
        await responder.reply(JSON.stringify({
            type: 'PAIR_ACCEPT',
            v: PROTOCOL_VERSION,
            ok: true,
            device: this._serializeDeviceWire(selfDev),
            ...this._gcHeaderSummary(),
        }), null)

        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        setTimeout(() => {
            this.syncWithPeer(peerId).catch(err => console.warn('Post-pair sync failed:', err))
        }, 300)
    }

    async _localFileHashes() {
        if (!this.canUploadNow()) return []
        const books = await getAllBookRecords()
        return books.filter(b => b.contentHash && b.hasFile && !b.hiddenLocally).map(b => b.contentHash)
    }

    async _loadSyncSnapshot() {
        const [records, seq] = await Promise.all([
            getAllSyncRecords(),
            getLatestSyncSeq(),
        ])
        const hashes = await computeSyncStateHashes(records)
        const byKey = new Map(records.map(r => [r.key, r]))
        return { records, byKey, seq, ...hashes }
    }

    async _handleGetLocalFiles(responder) {
        const localFileHashes = await this._localFileHashes()
        const files = await computeLocalFilesHash(localFileHashes)
        await responder.reply(JSON.stringify({
            ok: true,
            v: PROTOCOL_VERSION,
            files,
            localFileHashes,
        }), null)
    }

    _loadPeerCaches() {
        try {
            const raw = localStorage.getItem('foliate-sync-peer-cache-v9')
            if (!raw) return
            const parsed = JSON.parse(raw)
            if (parsed?.files && typeof parsed.files === 'object') {
                for (const [pid, entry] of Object.entries(parsed.files)) {
                    if (entry && typeof entry.hash === 'string' && Array.isArray(entry.list)) {
                        this.peerLocalFilesHash.set(pid, entry.hash)
                        this.peerAvailableFiles.set(pid, new Set(entry.list))
                    }
                }
            }
            if (parsed?.seqs && typeof parsed.seqs === 'object') {
                for (const [pid, seq] of Object.entries(parsed.seqs)) {
                    if (typeof seq === 'number' && Number.isFinite(seq)) {
                        this.peerLastRemoteSeq.set(pid, seq)
                    }
                }
            }
        } catch { /* ignore */ }
    }

    _savePeerCaches() {
        try {
            const files = {}
            for (const [pid, hash] of this.peerLocalFilesHash.entries()) {
                const set = this.peerAvailableFiles.get(pid)
                files[pid] = { hash, list: set ? Array.from(set) : [] }
            }
            const seqs = {}
            for (const [pid, seq] of this.peerLastRemoteSeq.entries()) {
                seqs[pid] = seq
            }
            localStorage.setItem('foliate-sync-peer-cache-v9', JSON.stringify({ files, seqs }))
        } catch { /* ignore */ }
    }

    async _syncPeerLocalFiles(peerId, relayHint, remoteHash) {
        const h = typeof remoteHash === 'string' ? remoteHash : ''
        if (!h) {
            this.peerAvailableFiles.set(peerId, new Set())
            this.peerLocalFilesHash.set(peerId, '')
            this._savePeerCaches()
            return
        }
        if (this.peerLocalFilesHash.get(peerId) === h && this.peerAvailableFiles.has(peerId)) {
            return
        }
        if (!this.node) return
        try {
            const resp = await this.node.send_rpc(
                peerId,
                relayHint || null,
                JSON.stringify({ type: 'GET_LOCAL_FILES', v: PROTOCOL_VERSION }),
                null,
            )
            const hdr = JSON.parse(resp.headerJson)
            if (hdr.ok && Array.isArray(hdr.localFileHashes)) {
                this.peerAvailableFiles.set(peerId, new Set(hdr.localFileHashes))
                this.peerLocalFilesHash.set(peerId, typeof hdr.files === 'string' ? hdr.files : h)
                this._savePeerCaches()
            }
        } catch (err) {
            console.warn(`Failed to fetch local file list from ${peerId}:`, err?.message || err)
        }
    }

    async _handleSyncHello(peerId, msg, responder) {
        if (typeof msg.files === 'string') {
            const remoteHash = msg.files
            if (remoteHash !== this.peerLocalFilesHash.get(peerId)) {
                const relayHint = msg.relay || null
                this._syncPeerLocalFiles(peerId, relayHint, remoteHash).catch(() => {})
            }
        }

        const remoteGcObj = msg.gc && typeof msg.gc === 'object' ? msg.gc : null
        const remoteGcId = typeof remoteGcObj?.id === 'string' ? remoteGcObj.id : ''
        let gcMatches = false
        let step1Push = []
        let compactedAny = false

        await this._withSyncLock(async () => {
            if (remoteGcId) {
                const curHash = await computeGcStateHash(this.gcState)
                if (remoteGcId === curHash) {
                    gcMatches = true
                    if (this.gcState.groupId) {
                        const remoteGc = decodeGcDataWithMeta(remoteGcObj, this.gcState)
                        const merged = mergeGcStateSameGen(this.gcState, remoteGc, this.endpointId)
                        if (merged.changed) {
                            this.gcState = merged.state
                            await saveGcState(encodeGcState(this.gcState))
                        }
                        const comp = await this._runCompactionLocked()
                        step1Push = comp.step1Written
                        compactedAny = comp.deletedCount > 0
                    }
                }
            }
        })

        const [localFileHashes, snap, localGcHash] = await Promise.all([
            this._localFileHashes(),
            this._loadSyncSnapshot(),
            computeGcStateHash(this.gcState),
        ])
        const files = await computeLocalFilesHash(localFileHashes)
        const sameGen = Boolean(gcMatches && this.gcState.groupId)
        const gcData = (gcMatches && localGcHash === remoteGcId) ? encodeGcData(this.gcState) : {}
        const relay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')

        let deltaRecords = null
        if (sameGen && typeof msg.since === 'number' && Number.isFinite(msg.since) && msg.since >= 0 && msg.since < snap.seq) {
            const { records, overflow } = await getSyncRecordsSinceSeq(msg.since, RECORD_BATCH_SIZE)
            if (!overflow && records.length > 0) {
                deltaRecords = records.map(stripSeq)
            }
        }

        await responder.reply(JSON.stringify({
            type: 'SYNC_HELLO_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            ...(relay ? { relay } : {}),
            root: snap.rootHash,
            files,
            seq: snap.seq,
            gc: { id: localGcHash, ...gcData },
            ...(deltaRecords ? { deltaRecords } : {}),
        }), null)

        if (compactedAny) {
            this._gcLocalBlobs().catch(() => {})
            this.callbacks.onLibraryChanged?.()
            this.callbacks.onThemesOrFontsChanged?.()
        }
        if (step1Push.length > 0) {
            this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
        }
    }

    async _handleGetGcState(peerId, msg, responder) {
        const remoteGc = msg.gcState ? normalizeGcState(msg.gcState) : null
        let triggerCatchUp = false
        let step1Push = []
        let compactedAny = false

        await this._withSyncLock(async () => {
            if (remoteGc && remoteGc.groupId) {
                if (this.gcState.groupId && this.gcState.groupId === remoteGc.groupId) {
                    const gcmp = genCompare(this.gcState, remoteGc)
                    if (gcmp === 0) {
                        const merged = mergeGcStateSameGen(this.gcState, remoteGc, this.endpointId)
                        if (merged.changed) {
                            this.gcState = merged.state
                            await saveGcState(encodeGcState(this.gcState))
                        }
                        const comp = await this._runCompactionLocked()
                        step1Push = comp.step1Written
                        compactedAny = comp.deletedCount > 0
                    } else if (gcmp < 0) {
                        triggerCatchUp = true
                    }
                } else if (!this.gcState.groupId) {
                    triggerCatchUp = true
                }
            }
        })

        const [snap, localGcHash] = await Promise.all([
            this._loadSyncSnapshot(),
            computeGcStateHash(this.gcState),
        ])

        const sameGen = Boolean(
            remoteGc
            && this.gcState.groupId
            && remoteGc.groupId === this.gcState.groupId
            && genCompare(this.gcState, remoteGc) === 0,
        )

        let deltaRecords = null
        if (sameGen && typeof msg.since === 'number' && Number.isFinite(msg.since) && msg.since >= 0 && msg.since < snap.seq) {
            const { records, overflow } = await getSyncRecordsSinceSeq(msg.since, RECORD_BATCH_SIZE)
            if (!overflow && records.length > 0) {
                deltaRecords = records.map(stripSeq)
            }
        }

        await responder.reply(JSON.stringify({
            type: 'GET_GC_STATE_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            root: snap.rootHash,
            seq: snap.seq,
            gc: { id: localGcHash },
            gcState: encodeGcState(this.gcState),
            ...(deltaRecords ? { deltaRecords } : {}),
        }), null)

        if (compactedAny) {
            this._gcLocalBlobs().catch(() => {})
            this.callbacks.onLibraryChanged?.()
            this.callbacks.onThemesOrFontsChanged?.()
        }
        if (step1Push.length > 0) {
            this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
        }
        if (triggerCatchUp && !this._pendingRejoin) {
            setTimeout(() => {
                this.syncWithPeer(peerId).catch(() => {})
            }, 100)
        }
    }

    async _handleSyncBuckets(msg, responder) {
        const peerBuckets = Array.isArray(msg.bucketHashes) ? msg.bucketHashes : []
        const snap = await this._loadSyncSnapshot()
        const diffBuckets = {}
        for (let i = 0; i < snap.bucketHashes.length; i++) {
            const peerH = typeof peerBuckets[i] === 'string' ? peerBuckets[i] : ''
            if (snap.bucketHashes[i] !== peerH) {
                diffBuckets[i] = snap.buckets[i]
            }
        }
        await responder.reply(JSON.stringify({
            type: 'SYNC_BUCKETS_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            diffBuckets,
        }), null)
    }

    async _handleGetRecords(msg, responder) {
        const keys = Array.isArray(msg.keys) ? msg.keys.slice(0, RECORD_BATCH_SIZE) : []
        const records = []
        for (const k of keys) {
            if (typeof k !== 'string') continue
            const rec = await getSyncRecord(k)
            if (rec) records.push(stripSeq(rec))
        }
        await responder.reply(JSON.stringify({
            type: 'GET_RECORDS_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            records,
        }), null)
    }

    async _handleSyncPatch(peerId, msg, responder) {
        if (this._pendingRejoin) {
            await responder.reply(JSON.stringify({
                ok: false,
                v: PROTOCOL_VERSION,
                genMismatch: true,
                ...this._gcHeaderSummary(),
                error: 'Peer is awaiting reconciliation',
            }), null)
            return
        }
        const remoteGroupId = typeof msg.groupId === 'string' ? msg.groupId.trim() : ''
        const remoteGen = { gen: Number(msg.gen) || 1, genId: typeof msg.genId === 'string' ? msg.genId : '' }
        if (this.gcState.groupId && remoteGroupId) {
            if (remoteGroupId !== this.gcState.groupId || genCompare(this.gcState, remoteGen) !== 0) {
                await responder.reply(JSON.stringify({
                    ok: false,
                    v: PROTOCOL_VERSION,
                    genMismatch: true,
                    ...this._gcHeaderSummary(),
                    error: 'Sync generation mismatch',
                }), null)
                if (remoteGroupId === this.gcState.groupId && genCompare(this.gcState, remoteGen) < 0) {
                    setTimeout(() => { this.syncWithPeer(peerId).catch(() => {}) }, 100)
                }
                return
            }
        }
        const records = Array.isArray(msg.records) ? msg.records : []
        await this._applyIncomingRecords(peerId, records, {
            onPersisted: () => responder.reply(JSON.stringify({ ok: true, v: PROTOCOL_VERSION }), null),
        })
    }

    // -------------------------------------------------------------------------
    // Unified Content-Addressed Binary Blob Handler (`GET_BLOB`)
    // -------------------------------------------------------------------------

    async _handleGetBlob(peerId, msg, responder) {
        const kind = msg.kind
        const hash = msg.hash
        if (!kind || !hash) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Missing kind or hash' }), null)
            return
        }

        if (kind === 'cover') {
            const rec = await getCoverBlob(hash)
            if (!rec?.blob) {
                await responder.reply(JSON.stringify({ ok: false, error: 'Cover not found' }), null)
                return
            }
            const bytes = new Uint8Array(await rec.blob.arrayBuffer())
            await responder.reply(JSON.stringify({
                ok: true,
                v: PROTOCOL_VERSION,
                kind: 'cover',
                hash,
                mimeType: rec.mimeType || rec.blob.type || 'image/webp',
            }), bytes)
            return
        }

        if (kind === 'font') {
            const rec = await getFontBlob(hash)
            if (!rec || (!rec.blob && !rec.legacyPayload)) {
                await responder.reply(JSON.stringify({ ok: false, error: 'Font blob not found' }), null)
                return
            }
            const bytes = rec.blob
                ? new Uint8Array(await rec.blob.arrayBuffer())
                : TEXT_ENCODER.encode(rec.legacyPayload)
            await responder.reply(JSON.stringify({
                ok: true,
                v: PROTOCOL_VERSION,
                kind: 'font',
                hash,
                blobSize: bytes.byteLength,
            }), bytes)
            return
        }

        if (kind === 'book') {
            await this._handleGetBookBlob(peerId, msg, responder)
            return
        }

        await responder.reply(JSON.stringify({ ok: false, error: `Unknown blob kind: ${kind}` }), null)
    }

    async _handleGetBookBlob(peerId, msg, responder) {
        if (!this.canUploadNow()) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Uploads disabled on this device' }), null)
            return
        }
        const contentHash = msg.hash
        const book = await getBookByContentHash(contentHash)
        const fileBlob = book ? await getBookFile(book.id) : null
        if (!book || !book.hasFile || !fileBlob) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Not downloaded on remote device' }), null)
            return
        }
        const peer = await getPeer(peerId)
        const transferId = ++this._transferSeq
        this.activeUploads++
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'upload',
            transport: 'Iroh',
            title: book.title || book.fileName || 'Book',
            peerName: peer?.name || 'Peer',
            received: 0,
            total: book.fileSize || fileBlob.size || 0,
        })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._emitTransfers(true)
        try {
            const buf = await fileBlob.arrayBuffer()
            const bytes = new Uint8Array(buf)
            const reqOffset = Number(msg.offset) || 0
            const offset = reqOffset > 0 && reqOffset <= bytes.byteLength ? reqOffset : 0
            const slice = offset > 0 ? bytes.subarray(offset) : bytes
            const curInit = this.activeTransfers.get(transferId)
            if (curInit) {
                curInit.received = offset
                curInit.total = bytes.byteLength
                this._emitTransfers(true)
            }
            await responder.reply(JSON.stringify({
                ok: true,
                v: PROTOCOL_VERSION,
                kind: 'book',
                hash: book.contentHash,
                fileName: book.fileName || 'book.epub',
                fileSize: bytes.byteLength,
                offset,
                mimeType: book.mimeType || fileBlob.type || '',
            }), slice, (sent, _total) => {
                const cur = this.activeTransfers.get(transferId)
                if (cur) {
                    cur.received = offset + sent
                    cur.total = bytes.byteLength
                    this._emitTransfers(false)
                }
            })
        } finally {
            this.activeTransfers.delete(transferId)
            this.activeUploads = Math.max(0, this.activeUploads - 1)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            this._emitTransfers(true)
        }
    }

    // -------------------------------------------------------------------------
    // WebRTC Book Transfer
    // -------------------------------------------------------------------------

    get webrtcEnabled() {
        try {
            return localStorage.getItem('foliate-sync-webrtc') !== 'false'
        } catch {
            return true
        }
    }

    setWebRtcEnabled(enabled) {
        try {
            localStorage.setItem('foliate-sync-webrtc', enabled ? 'true' : 'false')
        } catch {}
    }

    _waitForIceGathering(pc, timeoutMs = 3000) {
        if (pc.iceGatheringState === 'complete') return Promise.resolve()
        return new Promise(resolve => {
            let done = false
            const finish = () => {
                if (done) return
                done = true
                clearTimeout(timer)
                pc.removeEventListener('icegatheringstatechange', onState)
                pc.removeEventListener('icecandidate', onCand)
                resolve()
            }
            const onState = () => {
                if (pc.iceGatheringState === 'complete') finish()
            }
            const onCand = e => {
                if (!e.candidate) finish()
            }
            const timer = setTimeout(finish, timeoutMs)
            pc.addEventListener('icegatheringstatechange', onState)
            pc.addEventListener('icecandidate', onCand)
        })
    }

    getIceServers() {
        const localRaw = (this.settings.stunServers || '').trim()
        const raw = localRaw || (this.sharedStunServers || '').trim()
        if (!raw) {
            return [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun.cloudflare.com:3478' },
            ]
        }
        if (raw.toLowerCase() === 'none') return []
        return raw
            .split(/[\s,]+/)
            .map(s => s.trim())
            .filter(Boolean)
            .map(urls => ({ urls }))
    }

    async _handleWebRtcGetBook(peerId, msg, responder) {
        if (this._activeTransport === 'gateway' || !this.webrtcEnabled || typeof RTCPeerConnection === 'undefined' || !msg?.sdp) {
            await responder.reply(JSON.stringify({ ok: false, fallback: true, error: 'WebRTC unavailable' }), null)
            return
        }
        if (!this.canUploadNow()) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Uploads disabled on this device' }), null)
            return
        }
        const book = await getBookByContentHash(msg.contentHash)
        const fileBlob = book ? await getBookFile(book.id) : null
        if (!book || !book.hasFile || !fileBlob) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Not downloaded on remote device' }), null)
            return
        }

        const peer = await getPeer(peerId)
        const buf = await fileBlob.arrayBuffer()
        const bytes = new Uint8Array(buf)
        const reqOffset = Number(msg.offset) || 0
        const offset = reqOffset > 0 && reqOffset <= bytes.byteLength ? reqOffset : 0
        const slice = offset > 0 ? bytes.subarray(offset) : bytes

        const pc = new RTCPeerConnection({ iceServers: this.getIceServers() })
        let finished = false
        let transferId = null
        const cleanup = () => {
            if (finished) return
            finished = true
            clearTimeout(idleTimer)
            if (transferId != null) {
                this.activeTransfers.delete(transferId)
                this.activeUploads = Math.max(0, this.activeUploads - 1)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this._emitTransfers(true)
                transferId = null
            }
            try { pc.close() } catch {}
        }
        const idleTimer = setTimeout(cleanup, 15000)

        pc.ondatachannel = ev => {
            const dc = ev.channel
            dc.binaryType = 'arraybuffer'
            dc.bufferedAmountLowThreshold = 256 * 1024
            const sendAll = async () => {
                clearTimeout(idleTimer)
                transferId = ++this._transferSeq
                this.activeUploads++
                this.activeTransfers.set(transferId, {
                    id: transferId,
                    direction: 'upload',
                    transport: 'WebRTC',
                    title: book.title || book.fileName || 'Book',
                    peerName: peer?.name || 'Peer',
                    received: offset,
                    total: bytes.byteLength,
                })
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this._emitTransfers(true)

                const CHUNK = 16 * 1024
                const HIGH_WATER = 256 * 1024
                try {
                    for (let pos = 0; pos < slice.byteLength; pos += CHUNK) {
                        if (finished || dc.readyState !== 'open') break
                        if (dc.bufferedAmount > HIGH_WATER) {
                            await new Promise(resolve => {
                                const onLow = () => {
                                    dc.removeEventListener('bufferedamountlow', onLow)
                                    dc.removeEventListener('close', onLow)
                                    resolve()
                                }
                                dc.addEventListener('bufferedamountlow', onLow)
                                dc.addEventListener('close', onLow)
                            })
                        }
                        if (finished || dc.readyState !== 'open') break
                        const end = Math.min(pos + CHUNK, slice.byteLength)
                        dc.send(slice.subarray(pos, end))
                        const cur = this.activeTransfers.get(transferId)
                        if (cur) {
                            cur.received = offset + end
                            this._emitTransfers(false)
                        }
                    }
                    while (!finished && dc.readyState === 'open' && dc.bufferedAmount > 0) {
                        await new Promise(r => setTimeout(r, 25))
                    }
                } catch {}
                try { dc.close() } catch {}
                cleanup()
            }
            if (dc.readyState === 'open') sendAll()
            else dc.onopen = sendAll
            dc.onclose = cleanup
            dc.onerror = cleanup
        }
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') cleanup()
        }

        try {
            await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp })
            const answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)
            await this._waitForIceGathering(pc, 3000)
            await responder.reply(JSON.stringify({
                ok: true,
                v: PROTOCOL_VERSION,
                contentHash: book.contentHash,
                fileName: book.fileName || 'book.epub',
                fileSize: bytes.byteLength,
                offset,
                mimeType: book.mimeType || fileBlob.type || '',
                sdp: pc.localDescription?.sdp || answer.sdp,
            }), null)
        } catch (err) {
            cleanup()
            await responder.reply(JSON.stringify({ ok: false, fallback: true, error: String(err?.message || err) }), null)
        }
    }

    async _downloadBookViaWebRTC(peer, contentHash, reqOffset, onProgress) {
        if (this._activeTransport === 'gateway' || !this.webrtcEnabled || typeof RTCPeerConnection === 'undefined') return null
        const pc = new RTCPeerConnection({ iceServers: this.getIceServers() })
        const dc = pc.createDataChannel('book', { ordered: true })
        dc.binaryType = 'arraybuffer'

        try {
            const offer = await pc.createOffer()
            await pc.setLocalDescription(offer)
            await this._waitForIceGathering(pc, 3000)
            const offerSdp = pc.localDescription?.sdp || offer.sdp

            const rawResp = await this.node.send_rpc(
                peer.deviceId,
                this._relayHintForPeer(peer),
                JSON.stringify({
                    type: 'WEBRTC_GET_BOOK',
                    v: PROTOCOL_VERSION,
                    contentHash,
                    offset: reqOffset,
                    sdp: offerSdp,
                }),
                null,
            )
            const header = JSON.parse(rawResp.headerJson)
            if (!header.ok) {
                try { pc.close() } catch {}
                if (header.fallback || /Unknown message type/i.test(header.error || '')) return null
                return { headerJson: rawResp.headerJson, body: new Uint8Array(0), complete: true }
            }
            if (!header.sdp) {
                try { pc.close() } catch {}
                return null
            }

            const expectedBytes = Math.max(0, (Number(header.fileSize) || 0) - (Number(header.offset) || 0))
            await pc.setRemoteDescription({ type: 'answer', sdp: header.sdp })

            const body = await new Promise((resolve, reject) => {
                const chunks = []
                let received = 0
                let settled = false
                const finish = (err, data) => {
                    if (settled) return
                    settled = true
                    clearTimeout(connectTimer)
                    try { dc.close() } catch {}
                    try { pc.close() } catch {}
                    if (err) reject(err)
                    else resolve(data)
                }
                const assemble = () => {
                    const out = new Uint8Array(received)
                    let pos = 0
                    for (const c of chunks) {
                        out.set(c, pos)
                        pos += c.byteLength
                    }
                    return out
                }
                const connectTimer = setTimeout(() => {
                    finish(new Error(`WebRTC connect timeout (ice=${pc.iceConnectionState}, conn=${pc.connectionState})`))
                }, 7000)

                dc.onopen = () => {
                    clearTimeout(connectTimer)
                    if (expectedBytes === 0) finish(null, new Uint8Array(0))
                }
                dc.onmessage = ev => {
                    clearTimeout(connectTimer)
                    const arr = ev.data instanceof ArrayBuffer
                        ? new Uint8Array(ev.data)
                        : new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
                    chunks.push(arr)
                    received += arr.byteLength
                    onProgress?.(received, expectedBytes)
                    if (expectedBytes > 0 && received >= expectedBytes) {
                        finish(null, assemble())
                    }
                }
                dc.onclose = () => {
                    if (expectedBytes > 0 && received >= expectedBytes) {
                        finish(null, assemble())
                    } else if (received > 0) {
                        finish(null, { partial: true, data: assemble() })
                    } else {
                        finish(new Error('WebRTC channel closed before transfer'))
                    }
                }
                dc.onerror = () => finish(new Error('WebRTC channel error'))
                pc.onconnectionstatechange = () => {
                    if (pc.connectionState === 'failed') finish(new Error('WebRTC connection failed'))
                }
            })

            if (body && body.partial) {
                return {
                    headerJson: rawResp.headerJson,
                    body: body.data,
                    complete: false,
                    error: 'WebRTC transfer interrupted (partial progress saved)',
                }
            }
            return { headerJson: rawResp.headerJson, body, complete: true }
        } catch (err) {
            try { pc.close() } catch {}
            console.info('[Sync] WebRTC download unavailable, falling back to Iroh:', err?.message || err)
            return null
        }
    }

    // -------------------------------------------------------------------------
    // Outgoing Sync (1-RTT Hello -> 64-Bucket Merkle Diff -> Chunked Transfer)
    // -------------------------------------------------------------------------

    _targetPeersForBroadcast(peers) {
        const online = peers.filter(p => this.isPeerConnected(p.deviceId))
        const onlineGateways = online.filter(p => p.isGateway)
        return onlineGateways.length > 0 ? onlineGateways : online
    }

    async syncAllPeers({ onlyOffline = false } = {}) {
        if (!this.node) return
        const peers = await getAllPeers(this.endpointId)
        if (!peers.length) return

        const gateways = peers.filter(p => p.isGateway)
        const regularPeers = peers.filter(p => !p.isGateway)

        if (gateways.length > 0) {
            const gatewaysToTry = gateways.filter(p => !onlyOffline || !this.isPeerConnected(p.deviceId))
            if (gatewaysToTry.length > 0) {
                await Promise.allSettled(gatewaysToTry.map(p => this.syncWithPeer(p.deviceId)))
            }
            if (this._activeTransport === 'gateway' || gateways.some(p => this.isPeerConnected(p.deviceId))) return
        }

        if (this._activeTransport === 'gateway') return

        const othersToTry = regularPeers.filter(p => !onlyOffline || !this.isPeerConnected(p.deviceId))
        if (othersToTry.length > 0) {
            await Promise.allSettled(othersToTry.map(p => this.syncWithPeer(p.deviceId)))
        }
    }

    async syncWithPeer(peerId, { _isFollowUp = false } = {}) {
        if (!this.node || this.syncingPeers.has(peerId) || this._pendingRejoin) return false
        const peer = await getPeer(peerId)
        if (!peer) return false

        const seqAtStart = this._localChangeSeq
        this.syncingPeers.add(peerId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        let triggerFollowUp = false

        try {
            this.peerErrors.delete(peerId)
            const relayHint = this._relayHintForPeer(peer)
            const localGcAtStart = this.gcState
            const localGcData = encodeGcData(localGcAtStart)
            const [localFileHashes, initialSnap, localGcHash] = await Promise.all([
                this._localFileHashes(),
                this._loadSyncSnapshot(),
                computeGcStateHash(localGcAtStart),
            ])
            let snap = initialSnap
            const files = await computeLocalFilesHash(localFileHashes)
            const since = this.peerLastRemoteSeq.has(peerId)
                ? this.peerLastRemoteSeq.get(peerId)
                : null
            const relay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')

            // 1. 1-RTT SYNC_HELLO (gc.id hashes static header; {base,floor,seen} folded into gc)
            const helloResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'SYNC_HELLO',
                    v: PROTOCOL_VERSION,
                    ...(relay ? { relay } : {}),
                    root: snap.rootHash,
                    files,
                    gc: { id: localGcHash, ...localGcData },
                    ...(since !== null ? { since } : {}),
                }),
                null,
            )
            const helloAck = JSON.parse(helloResp.headerJson)
            if (!helloAck.ok) {
                const rawErr = helloAck.error || 'SYNC_HELLO rejected'
                this.peerErrors.set(peerId, rawErr)
                throw new Error(rawErr)
            }
            this.peerErrors.delete(peerId)

            // Update ephemeral local connection hint & lastSeenAt (never touches syncRecords!)
            if (typeof helloAck.relay === 'string' && helloAck.relay) {
                this.peerRelayHints.set(peerId, helloAck.relay)
            }
            await this._withSyncLock(async () => {
                const freshPeer = await getDeviceRecord(peerId)
                if (freshPeer) await saveDevice({ ...freshPeer, lastSeenAt: Date.now() })
            })

            let remoteRootHash = typeof helloAck.root === 'string' ? helloAck.root : ''
            let remoteSeq = typeof helloAck.seq === 'number' ? helloAck.seq : null
            let remoteDeltaRecords = Array.isArray(helloAck.deltaRecords) ? helloAck.deltaRecords : null
            let remoteGc = null

            const ackGcObj = helloAck.gc && typeof helloAck.gc === 'object' ? helloAck.gc : null
            if (typeof ackGcObj?.id === 'string' && ackGcObj.id && ackGcObj.id === localGcHash) {
                remoteGc = decodeGcDataWithMeta(ackGcObj, localGcAtStart)
            } else {
                const gcResp = await this.node.send_rpc(
                    peerId,
                    relayHint,
                    JSON.stringify({
                        type: 'GET_GC_STATE',
                        v: PROTOCOL_VERSION,
                        gcState: encodeGcState(this.gcState),
                        ...(since !== null ? { since } : {}),
                    }),
                    null,
                )
                const gcAck = JSON.parse(gcResp.headerJson)
                if (!gcAck.ok) throw new Error(gcAck.error || 'GET_GC_STATE failed')
                remoteGc = gcAck.gcState ? normalizeGcState(gcAck.gcState) : null
                if (typeof gcAck.root === 'string' && gcAck.root) {
                    remoteRootHash = gcAck.root
                }
                if (typeof gcAck.seq === 'number') {
                    remoteSeq = gcAck.seq
                }
                if (Array.isArray(gcAck.deltaRecords) && gcAck.deltaRecords.length > 0) {
                    remoteDeltaRecords = gcAck.deltaRecords
                }
            }

            // Check generation / group alignment BEFORE exchanging or merging any records
            if (remoteGc && remoteGc.groupId) {
                if (!this.gcState.groupId) {
                    const prevGid = this.settings?.lastGroupId || ''
                    const prevGen = {
                        gen: this.settings?.lastGroupGen || 1,
                        genId: this.settings?.lastGroupGenId || '',
                    }
                    const isStaleRejoin = Boolean(
                        prevGid && prevGid === remoteGc.groupId && genCompare(prevGen, remoteGc) <= 0,
                    )
                    this._justJoinedGroup = false
                    await this._catchUpOrReconcileFromPeer(peerId, relayHint, remoteGc, { isStaleRejoin })
                    return true
                }
                if (this.gcState.groupId === remoteGc.groupId) {
                    const gcmp = genCompare(this.gcState, remoteGc)
                    if (gcmp < 0) {
                        await this._catchUpOrReconcileFromPeer(peerId, relayHint, remoteGc, { isStaleRejoin: true })
                        return true
                    }
                    if (gcmp > 0) {
                        // Peer is behind our generation; wait for it to catch up from us
                        return true
                    }
                }
            } else if (this.gcState.groupId && (!remoteGc || !remoteGc.groupId)) {
                // Brand-new peer has not adopted our groupId yet; let it run reconciliation first
                return true
            }

            // Same generation: merge remote gcState & run local compaction
            let step1Push = []
            let compactedAny = false
            if (remoteGc && remoteGc.groupId && this.gcState.groupId === remoteGc.groupId) {
                await this._withSyncLock(async () => {
                    const merged = mergeGcStateSameGen(this.gcState, remoteGc, this.endpointId)
                    if (merged.changed) {
                        this.gcState = merged.state
                        await saveGcState(encodeGcState(this.gcState))
                    }
                    const comp = await this._runCompactionLocked()
                    step1Push = comp.step1Written
                    compactedAny = comp.deletedCount > 0
                })
                if (compactedAny || step1Push.length > 0) {
                    snap = await this._loadSyncSnapshot()
                }
            }

            if (remoteSeq !== null) {
                this.peerLastRemoteSeq.set(peerId, remoteSeq)
                this._savePeerCaches()
            }
            if (Array.isArray(remoteDeltaRecords) && remoteDeltaRecords.length > 0) {
                await this._applyIncomingRecords(peerId, remoteDeltaRecords)
                snap = await this._loadSyncSnapshot()
            }
            if (typeof helloAck.files === 'string') {
                await this._syncPeerLocalFiles(peerId, relayHint, helloAck.files)
            }

            // Fast path: identical rootHash -> FULL CONVERGENCE in 1 RTT!
            if (remoteRootHash && remoteRootHash === snap.rootHash) {
                if (remoteGc && remoteGc.groupId && this.gcState.groupId === remoteGc.groupId) {
                    await this._withSyncLock(async () => {
                        const adv = advanceSelfSeenFromPeer(this.gcState, this.endpointId, peerId, remoteGc)
                        if (adv.changed) {
                            this.gcState = adv.state
                            await saveGcState(encodeGcState(this.gcState))
                        }
                        if (this.settings && snap.seq > (this.settings.lastSyncedSeq || 0)) {
                            this.settings = { ...this.settings, lastSyncedSeq: snap.seq }
                            await saveSyncSettings(this.settings)
                        }
                        const comp = await this._runCompactionLocked()
                        if (comp.step1Written.length > 0) step1Push.push(...comp.step1Written)
                        if (comp.deletedCount > 0) compactedAny = true
                    })
                }
                if (compactedAny) {
                    this._gcLocalBlobs().catch(() => {})
                    this.callbacks.onLibraryChanged?.()
                    this.callbacks.onThemesOrFontsChanged?.()
                }
                if (step1Push.length > 0) {
                    this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
                }
                this._markPeerAckedUpTo(peerId, seqAtStart)
                this._fetchMissingAssetsFromPeer(peerId).catch(() => {})
                return true
            }

            // 2. 64-Bucket Merkle diff (SYNC_BUCKETS)
            const bucketsResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'SYNC_BUCKETS',
                    v: PROTOCOL_VERSION,
                    bucketHashes: snap.bucketHashes,
                }),
                null,
            )
            const bucketsAck = JSON.parse(bucketsResp.headerJson)
            if (!bucketsAck.ok) throw new Error(bucketsAck.error || 'SYNC_BUCKETS failed')

            const peerCompactedFloor = remoteGc ? computeCompactedFloor(remoteGc, peerId) : {}
            const diffBuckets = bucketsAck.diffBuckets || {}
            const wantKeys = []
            const pushRecords = []
            const localCompactedDeletes = []

            for (const [idxStr, peerKeyMap] of Object.entries(diffBuckets)) {
                const idx = Number(idxStr)
                if (!Number.isInteger(idx) || idx < 0 || idx >= snap.buckets.length) continue
                const ourKeyMap = snap.buckets[idx] || {}
                const peerMap = peerKeyMap && typeof peerKeyMap === 'object' ? peerKeyMap : {}
                const allKeys = new Set([...Object.keys(ourKeyMap), ...Object.keys(peerMap)])
                for (const k of allKeys) {
                    const ourH = ourKeyMap[k]
                    const peerH = peerMap[k]
                    if (ourH === peerH) continue
                    if (peerH) wantKeys.push(k)
                    if (ourH) {
                        const rec = snap.byKey.get(k)
                        if (rec) {
                            if (!peerH && isHlcAtOrBelowFloor(rec.hlc, peerCompactedFloor)) {
                                localCompactedDeletes.push(k)
                            } else {
                                pushRecords.push(stripSeq(rec))
                            }
                        }
                    }
                }
            }

            // Drop any orphan auxiliary keys (e.g. offline reading position) for books whose meta was just compacted away
            const compactedBooks = new Set()
            for (const k of localCompactedDeletes) {
                const p = parseSyncKey(k)
                if (p?.kind === 'book' && p.field === 'meta') compactedBooks.add(p.contentHash)
            }
            if (compactedBooks.size > 0) {
                for (let i = pushRecords.length - 1; i >= 0; i--) {
                    const ch = bookContentHashFromKey(pushRecords[i].key)
                    if (ch && compactedBooks.has(ch)) {
                        localCompactedDeletes.push(pushRecords[i].key)
                        pushRecords.splice(i, 1)
                    }
                }
            }

            if (localCompactedDeletes.length > 0) {
                await this._withSyncLock(async () => {
                    await deleteSyncRecordsBatch(localCompactedDeletes)
                    await this._cleanupMaterializedDeletedKeysLocked(localCompactedDeletes)
                })
                compactedAny = true
            }

            // 3. Pull missing/differing records from peer in bounded chunks, then apply atomically
            const pulledRecords = []
            for (let i = 0; i < wantKeys.length; i += RECORD_BATCH_SIZE) {
                const chunk = wantKeys.slice(i, i + RECORD_BATCH_SIZE)
                const getResp = await this.node.send_rpc(
                    peerId,
                    relayHint,
                    JSON.stringify({
                        type: 'GET_RECORDS',
                        v: PROTOCOL_VERSION,
                        keys: chunk,
                    }),
                    null,
                )
                const getAck = JSON.parse(getResp.headerJson)
                if (!getAck.ok) throw new Error(getAck.error || 'GET_RECORDS failed')
                if (Array.isArray(getAck.records) && getAck.records.length > 0) {
                    pulledRecords.push(...getAck.records)
                }
            }
            if (pulledRecords.length > 0) {
                await this._applyIncomingRecords(peerId, pulledRecords)
            }

            // 4. Push our differing records to peer in bounded chunks
            for (let i = 0; i < pushRecords.length; i += RECORD_BATCH_SIZE) {
                const chunk = pushRecords.slice(i, i + RECORD_BATCH_SIZE)
                const patchResp = await this.node.send_rpc(
                    peerId,
                    relayHint,
                    JSON.stringify({
                        type: 'SYNC_PATCH',
                        v: PROTOCOL_VERSION,
                        ...this._gcHeaderSummary(),
                        records: chunk,
                    }),
                    null,
                )
                const patchAck = JSON.parse(patchResp.headerJson)
                if (!patchAck.ok) {
                    if (patchAck.genMismatch) break
                    throw new Error(patchAck.error || 'SYNC_PATCH failed')
                }
            }

            if (compactedAny) {
                this._gcLocalBlobs().catch(() => {})
                this.callbacks.onLibraryChanged?.()
                this.callbacks.onThemesOrFontsChanged?.()
            }
            if (step1Push.length > 0) {
                this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
            }

            // Follow-up 1-RTT SYNC_HELLO to confirm rootHash match and advance seenMatrix
            if (!_isFollowUp && (pulledRecords.length > 0 || pushRecords.length > 0 || localCompactedDeletes.length > 0)) {
                triggerFollowUp = true
            }

            this._markPeerAckedUpTo(peerId, seqAtStart)
            this._fetchMissingAssetsFromPeer(peerId).catch(() => {})
            return true
        } catch (err) {
            if (!this.peerErrors.has(peerId)) {
                console.debug(`Sync with ${peer.name} skipped/failed:`, err)
            } else {
                console.warn(`Sync with ${peer.name} rejected:`, err?.message || err)
            }
            return false
        } finally {
            this.syncingPeers.delete(peerId)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            if (triggerFollowUp && !this._pendingRejoin) {
                this.syncWithPeer(peerId, { _isFollowUp: true }).catch(() => {})
            }
        }
    }

    // -------------------------------------------------------------------------
    // Generation Snapshot Catch-Up & Interactive Rejoin Reconciliation
    // -------------------------------------------------------------------------

    async _fetchFullSnapshotFromPeer(peerId, relayHint) {
        const bucketsResp = await this.node.send_rpc(
            peerId,
            relayHint,
            JSON.stringify({
                type: 'SYNC_BUCKETS',
                v: PROTOCOL_VERSION,
                bucketHashes: new Array(64).fill(''),
            }),
            null,
        )
        const bucketsAck = JSON.parse(bucketsResp.headerJson)
        if (!bucketsAck.ok) throw new Error(bucketsAck.error || 'Snapshot SYNC_BUCKETS failed')

        const allKeys = []
        for (const keyMap of Object.values(bucketsAck.diffBuckets || {})) {
            if (keyMap && typeof keyMap === 'object') {
                allKeys.push(...Object.keys(keyMap))
            }
        }
        const records = []
        for (let i = 0; i < allKeys.length; i += RECORD_BATCH_SIZE) {
            const chunk = allKeys.slice(i, i + RECORD_BATCH_SIZE)
            const getResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'GET_RECORDS',
                    v: PROTOCOL_VERSION,
                    keys: chunk,
                }),
                null,
            )
            const getAck = JSON.parse(getResp.headerJson)
            if (!getAck.ok) throw new Error(getAck.error || 'Snapshot GET_RECORDS failed')
            if (Array.isArray(getAck.records)) {
                records.push(...getAck.records)
            }
        }
        return records
    }

    async _catchUpOrReconcileFromPeer(peerId, relayHint, remoteGc, { isStaleRejoin = false } = {}) {
        const remoteRecords = await this._fetchFullSnapshotFromPeer(peerId, relayHint)

        // Extract live (non-deleted) books from remote snapshot
        const remoteDeleted = new Set()
        const remoteMeta = new Map()
        for (const r of remoteRecords) {
            const p = parseSyncKey(r.key)
            if (!p || p.kind !== 'book') continue
            if (p.field === 'delete') {
                const prop = Number(r.value?.proposedAt) || 0
                const canc = Number(r.value?.cancelledAt) || 0
                if (r.value?.purged || (prop > 0 && prop > canc)) {
                    remoteDeleted.add(p.contentHash)
                }
            } else if (p.field === 'meta') {
                remoteMeta.set(p.contentHash, normalizeBookMetaValue(r.value))
            }
        }
        const remoteBooks = new Map()
        for (const [ch, meta] of remoteMeta.entries()) {
            if (!remoteDeleted.has(ch)) remoteBooks.set(ch, meta)
        }

        const [localBooksAll, localSyncRecords] = await Promise.all([
            getAllBookRecords(),
            getAllSyncRecords(),
        ])
        const localSyncMap = new Map(localSyncRecords.map(r => [r.key, r]))
        const localLiveBooks = localBooksAll.filter(b => b?.contentHash && !b.hiddenLocally && !isBookGloballyDeleted(b))
        const localHashSet = new Set(localLiveBooks.map(b => b.contentHash))

        const remoteOnlyBooks = []
        for (const [ch, meta] of remoteBooks.entries()) {
            if (!localHashSet.has(ch)) {
                remoteOnlyBooks.push({
                    contentHash: ch,
                    title: meta.title || 'Untitled',
                    author: meta.author || '',
                })
            }
        }

        const lastSyncedSeq = this.settings?.lastSyncedSeq || 0
        const localOnlyBooks = []
        for (const b of localLiveBooks) {
            if (remoteBooks.has(b.contentHash)) continue
            const metaRec = localSyncMap.get(Keys.bookMeta(b.contentHash))
            const wasPreviouslySynced = Boolean(
                isStaleRejoin && (
                    (b.syncedGroupId === remoteGc.groupId && (b.syncedGen || 0) <= remoteGc.gen)
                    || (metaRec && lastSyncedSeq > 0 && (metaRec.seq || 0) <= lastSyncedSeq)
                ),
            )
            localOnlyBooks.push({
                contentHash: b.contentHash,
                bookId: b.id,
                title: b.title || 'Untitled',
                author: b.author || '',
                hasFile: Boolean(b.hasFile),
                previouslySynced: wasPreviouslySynced,
                defaultKeep: !wasPreviouslySynced,
            })
        }

        const session = {
            peerId,
            remoteGc,
            remoteRecords,
            remoteBooks,
            remoteOnlyBooks,
            localOnlyBooks,
            isStaleRejoin,
            fromGen: this.gcState.groupId ? (this.gcState.gen || 1) : (this.settings?.lastGroupGen || 0),
        }

        // Silent fast path: no local-only books to decide on, or brand-new device pairing into an empty group
        if (localOnlyBooks.length === 0) {
            await this._commitReconciliation(session, [])
            return
        }
        if (!isStaleRejoin && remoteBooks.size === 0) {
            await this._commitReconciliation(session, localOnlyBooks.map(b => b.contentHash))
            return
        }

        this._pendingRejoin = session
        if (this.callbacks.onRejoinReconcile) {
            this.callbacks.onRejoinReconcile({
                isStaleRejoin,
                fromGen: session.fromGen,
                toGen: remoteGc.gen,
                remoteOnlyBooks,
                localOnlyBooks,
            })
        } else {
            // Fallback if no UI handler is attached: apply default selections
            const defaults = localOnlyBooks.filter(b => b.defaultKeep).map(b => b.contentHash)
            await this.resolveRejoinReconciliation(defaults)
        }
    }

    async resolveRejoinReconciliation(keepContentHashes = []) {
        const session = this._pendingRejoin
        this._pendingRejoin = null
        if (!session) return
        await this._commitReconciliation(session, keepContentHashes)
    }

    async _commitReconciliation(session, keepContentHashes = []) {
        const { peerId, remoteGc, remoteRecords, remoteBooks, localOnlyBooks, isStaleRejoin } = session
        const keepSet = new Set(keepContentHashes || [])
        const survivingBookHashes = new Set([...remoteBooks.keys(), ...keepSet])

        await this._withSyncLock(async () => {
            const now = Date.now()
            const myId = this.endpointId || 'local'
            const lastSyncedSeq = this.settings?.lastSyncedSeq || 0
            let lastLocal = this.settings?.lastLocalHlc || null

            const tickLocal = keyHlc => {
                const h = hlcTickMonotonic(lastLocal, keyHlc, myId, now)
                lastLocal = hlcMax(lastLocal, h)
                return h
            }

            // 1. Capture genuine offline edits before replacing syncRecords
            const prevSyncRecords = await getAllSyncRecords()
            const peerCompactedFloor = computeCompactedFloor(remoteGc, peerId)
            const stashedRecords = []
            for (const r of prevSyncRecords) {
                if (isStaleRejoin) {
                    if (isHlcAtOrBelowFloor(r.hlc, peerCompactedFloor)) continue
                    if (lastSyncedSeq > 0) {
                        if ((r.seq || 0) <= lastSyncedSeq) continue
                    } else {
                        // After removeSelf(), only keep records authored by this device's new/local identity
                        const node = r.hlc?.node || ''
                        if (node !== myId && node !== 'local') continue
                    }
                }
                const p = parseSyncKey(r.key)
                if (!p) continue
                if (p.kind === 'position' || p.kind === 'bookmark') {
                    if (survivingBookHashes.has(p.contentHash)) stashedRecords.push(r)
                } else if (p.kind === 'book' && p.field === 'completed') {
                    if (survivingBookHashes.has(p.contentHash)) stashedRecords.push(r)
                } else if (p.kind === 'theme' || p.kind === 'font') {
                    if (!r.value?.deleted) stashedRecords.push(r)
                } else if (p.kind === 'settings' && p.deviceId === myId) {
                    stashedRecords.push(r)
                }
            }

            // 2. Delete unchecked local-only books locally (never pushed -> zero resurrection)
            for (const item of localOnlyBooks) {
                if (!keepSet.has(item.contentHash)) {
                    await deleteBook(item.bookId)
                }
            }

            // 3. Build authoritative record map starting from remote snapshot
            const finalMap = new Map()
            for (const r of remoteRecords) {
                if (r?.key && r?.hlc) finalMap.set(r.key, stripSeq(r))
            }

            // Ensure our own device records exist in the new generation
            const selfMemberKey = Keys.devMember(myId)
            if (!finalMap.has(selfMemberKey) || !finalMap.get(selfMemberKey).value?.active) {
                finalMap.set(selfMemberKey, {
                    key: selfMemberKey,
                    hlc: tickLocal(finalMap.get(selfMemberKey)?.hlc),
                    value: { active: true },
                })
            }
            const selfProfileKey = Keys.devProfile(myId)
            if (!finalMap.has(selfProfileKey)) {
                finalMap.set(selfProfileKey, {
                    key: selfProfileKey,
                    hlc: tickLocal(null),
                    value: {
                        name: this.settings?.deviceName || guessDefaultDeviceName(),
                        color: this.settings?.deviceColor || '',
                        isGateway: false,
                    },
                })
            }
            const selfRelayKey = Keys.devRelay(myId)
            const effectiveRelay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')
            if (!finalMap.has(selfRelayKey)) {
                finalMap.set(selfRelayKey, {
                    key: selfRelayKey,
                    hlc: tickLocal(null),
                    value: { relayUrl: effectiveRelay },
                })
            }

            // 4. Add checked local-only books with fresh monotonic HLCs in the new generation
            for (const item of localOnlyBooks) {
                if (!keepSet.has(item.contentHash)) continue
                const book = await getBookByContentHash(item.contentHash)
                if (!book) continue
                const ch = book.contentHash
                finalMap.set(Keys.bookMeta(ch), {
                    key: Keys.bookMeta(ch),
                    hlc: tickLocal(book.metaHlc),
                    value: normalizeBookMetaValue(book),
                })
                if (book.completed) {
                    finalMap.set(Keys.bookCompleted(ch), {
                        key: Keys.bookCompleted(ch),
                        hlc: tickLocal(book.completedHlc),
                        value: { completed: true },
                    })
                }
                let coverHash = book.coverHash || null
                const legacyCover = book.coverDataUrl || book.coverBlob || null
                if (legacyCover && (!coverHash || !(await hasCoverBlob(coverHash)))) {
                    const compressed = await compressCoverForSync(legacyCover)
                    if (compressed) {
                        coverHash = compressed.hash
                        await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
                    }
                }
                if (coverHash) {
                    finalMap.set(Keys.bookCover(ch), {
                        key: Keys.bookCover(ch),
                        hlc: tickLocal(book.coverHlc),
                        value: { coverHash },
                    })
                }
                const positions = await getPositionsForBook(ch)
                for (const pos of positions) {
                    if (!pos?.cfi || !pos?.deviceId) continue
                    const pk = Keys.position(ch, pos.deviceId)
                    finalMap.set(pk, {
                        key: pk,
                        hlc: tickLocal(pos.hlc),
                        value: normalizePositionValue(pos),
                    })
                }
                const allBms = await getAllBookmarks()
                for (const bm of allBms) {
                    if (bm?.contentHash === ch && bm.cfi && !bm.deleted) {
                        const bk = Keys.bookmark(ch, bm.cfi)
                        finalMap.set(bk, {
                            key: bk,
                            hlc: tickLocal(bm.hlc),
                            value: normalizeBookmarkValue(bm),
                        })
                    }
                }
            }

            // 5. Re-merge stashed offline edits (re-stamped with monotonic HLC if needed)
            for (const st of stashedRecords) {
                const existing = finalMap.get(st.key) || null
                const candidate = {
                    key: st.key,
                    hlc: isStaleRejoin ? tickLocal(existing?.hlc || st.hlc) : (existing ? st.hlc : tickLocal(st.hlc)),
                    value: st.value,
                }
                const { record, changed } = mergeSyncRecord(existing, candidate)
                if (changed && record) {
                    finalMap.set(record.key, record)
                }
            }

            // 6. Atomically replace syncRecords
            const finalList = Array.from(finalMap.values())
            const { seq: newSeq, written } = await replaceSyncRecordsBatch(finalList)

            // 7. Clean up materialized IndexedDB items dropped by the snapshot
            const allBooksNow = await getAllBookRecords()
            for (const b of allBooksNow) {
                if (b?.contentHash && !finalMap.has(Keys.bookMeta(b.contentHash))) {
                    await deleteBook(b.id)
                }
            }
            const allBmsNow = await getAllBookmarks()
            for (const bm of allBmsNow) {
                if (bm?.contentHash && bm.cfi && !finalMap.has(Keys.bookmark(bm.contentHash, bm.cfi))) {
                    await deleteBookmark(bm.contentHash, bm.cfi)
                }
            }
            const allThemesNow = await getAllThemeRecords()
            for (const t of allThemesNow) {
                if (t?.id && !finalMap.has(Keys.theme(t.id))) {
                    await deleteThemeRecord(t.id)
                }
            }
            const allFontsNow = await getAllFontRecords()
            for (const f of allFontsNow) {
                if (f?.id && !finalMap.has(Keys.font(f.id))) {
                    await deleteFontRecord(f.id)
                }
            }
            const allDevsNow = await getAllDeviceRecords()
            for (const d of allDevsNow) {
                if (d?.deviceId && d.deviceId !== myId && !finalMap.has(Keys.devMember(d.deviceId))) {
                    await deleteDevice(d.deviceId)
                }
            }

            // 8. Project all snapshot records onto materialized IndexedDB stores
            await this._projectRecordsLocked(written, { sourcePeerId: peerId })

            // Stamp surviving books with the new group/gen provenance
            const postBooks = await getAllBookRecords()
            for (const b of postBooks) {
                if (b?.contentHash && !b.hiddenLocally) {
                    if (b.syncedGroupId !== remoteGc.groupId || b.syncedGen !== remoteGc.gen) {
                        await updateBookProgress(b.id, {
                            syncedGroupId: remoteGc.groupId,
                            syncedGen: remoteGc.gen,
                        })
                    }
                }
            }

            // 9. Adopt remote generation & gcState
            let nextGc = normalizeGcState({
                groupId: remoteGc.groupId,
                gen: remoteGc.gen,
                genId: remoteGc.genId,
                seenMatrix: remoteGc.seenMatrix,
                gcFloor: remoteGc.gcFloor,
            })
            nextGc = advanceSelfSeenFromPeer(nextGc, myId, peerId, remoteGc).state
            for (const rec of finalList) {
                if (rec.hlc?.node === myId) {
                    nextGc = recordSelfLocalWrite(nextGc, myId, rec.hlc).state
                }
            }
            this.gcState = nextGc
            await saveGcState(encodeGcState(this.gcState))

            this.settings = {
                ...this.settings,
                lastLocalHlc: lastLocal,
                lastGroupId: remoteGc.groupId,
                lastGroupGen: remoteGc.gen,
                lastGroupGenId: remoteGc.genId,
                lastSyncedSeq: newSeq,
            }
            await saveSyncSettings(this.settings)
            this.peerLastRemoteSeq.delete(peerId)
            this._savePeerCaches()
        })

        await this._gcLocalBlobs()
        this.callbacks.onLibraryChanged?.()
        this.callbacks.onThemesOrFontsChanged?.()
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        // Follow up with a normal sync to push kept local books & fetch missing covers/fonts
        this.syncWithPeer(peerId).catch(() => {})
    }

    // -------------------------------------------------------------------------
    // Content-Addressed Asset Fetching (Covers & Fonts)
    // -------------------------------------------------------------------------

    async _fetchMissingAssetsFromPeer(peerId) {
        if (!this.node || !peerId) return
        const [books, fonts] = await Promise.all([
            getAllBookRecords(),
            getAllFontRecords(),
        ])
        const missingCovers = new Set()
        for (const b of books) {
            if (!b?.contentHash || b.hiddenLocally || !b.coverHash) continue
            if (!(await hasCoverBlob(b.coverHash))) {
                missingCovers.add(b.coverHash)
            }
        }
        for (const coverHash of missingCovers) {
            this._fetchCoverBlobFromPeer(peerId, coverHash).catch(() => {})
        }

        const missingFonts = new Set()
        for (const f of fonts) {
            if (f && !f.deleted && f.blobHash && !(await hasFontBlob(f.blobHash))) {
                missingFonts.add(f.blobHash)
            }
        }
        for (const blobHash of missingFonts) {
            this._fetchFontBlobFromPeer(peerId, blobHash).catch(() => {})
        }
    }

    async _fetchCoverBlobFromPeer(peerId, coverHash) {
        if (!this.node || !coverHash) return
        if (await hasCoverBlob(coverHash)) return
        const peer = await getPeer(peerId)
        const resp = await this.node.send_rpc(
            peerId,
            this._relayHintForPeer(peer),
            JSON.stringify({ type: 'GET_BLOB', v: PROTOCOL_VERSION, kind: 'cover', hash: coverHash }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok || !resp.body || resp.body.length === 0) return

        const actualHash = await sha256Hex(resp.body)
        if (actualHash !== coverHash) {
            console.warn(`Cover blob hash mismatch for ${coverHash} (got ${actualHash})`)
            return
        }
        const mimeType = header.mimeType || 'image/webp'
        await saveCoverBlob(coverHash, new Blob([resp.body], { type: mimeType }), mimeType)
        this.callbacks.onLibraryChanged?.()
    }

    async _fetchFontBlobFromPeer(peerId, blobHash) {
        if (!this.node || !blobHash) return
        if (await hasFontBlob(blobHash)) return
        const peer = await getPeer(peerId)
        const resp = await this.node.send_rpc(
            peerId,
            this._relayHintForPeer(peer),
            JSON.stringify({ type: 'GET_BLOB', v: PROTOCOL_VERSION, kind: 'font', hash: blobHash }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok || !resp.body || resp.body.length === 0) return

        const actualHash = await sha256Hex(resp.body)
        if (actualHash !== blobHash) {
            console.warn(`Font blob hash mismatch for ${blobHash} (got ${actualHash})`)
            return
        }
        const mimeType = isFontBundleBytes(resp.body) ? FONT_BUNDLE_MIME : detectFontMime(resp.body)
        await saveFontBlob(blobHash, new Blob([resp.body], { type: mimeType }), mimeType)
        this.callbacks.onThemesOrFontsChanged?.()
    }

    // -------------------------------------------------------------------------
    // Incremental Live Pushes (`SYNC_PATCH`)
    // -------------------------------------------------------------------------

    _markUnsynced(entityKey) {
        const wasUnsynced = this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0
        this._unsyncedSeq.set(entityKey, ++this._localChangeSeq)
        if (!wasUnsynced) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
    }

    _recordPeerAck(peerId, entityKey, seq) {
        let map = this._peerAckedSeq.get(peerId)
        if (!map) {
            map = new Map()
            this._peerAckedSeq.set(peerId, map)
        }
        if ((map.get(entityKey) || 0) < seq) map.set(entityKey, seq)
    }

    _markPeerAckedUpTo(peerId, maxSeq) {
        for (const [k, seq] of this._unsyncedSeq.entries()) {
            if (seq <= maxSeq) this._recordPeerAck(peerId, k, seq)
        }
        this._checkAnyPeerHasAllUnsynced()
    }

    _checkAnyPeerHasAllUnsynced() {
        if (this._unsyncedSeq.size === 0) return true
        for (const ackedMap of this._peerAckedSeq.values()) {
            let hasAll = true
            for (const [k, seq] of this._unsyncedSeq.entries()) {
                if ((ackedMap.get(k) || 0) < seq) { hasAll = false; break }
            }
            if (hasAll) {
                this._unsyncedSeq.clear()
                this._peerAckedSeq.clear()
                return true
            }
        }
        return false
    }

    async _pushRecordsToOnlinePeers(records, entityKey = null, { includePeerId = null } = {}) {
        if (!this.node || !Array.isArray(records) || records.length === 0) return []
        const seq = entityKey ? (this._unsyncedSeq.get(entityKey) || this._localChangeSeq) : null
        const peers = await getAllPeers(this.endpointId)
        const targets = [...this._targetPeersForBroadcast(peers)]
        if (includePeerId && !targets.some(p => p.deviceId === includePeerId)) {
            const extra = peers.find(p => p.deviceId === includePeerId)
            if (extra) targets.push(extra)
        }
        if (!targets.length) return []

        const deliveredSet = new Set()
        for (let i = 0; i < records.length; i += RECORD_BATCH_SIZE) {
            const chunk = records.slice(i, i + RECORD_BATCH_SIZE)
            const payload = JSON.stringify({
                type: 'SYNC_PATCH',
                v: PROTOCOL_VERSION,
                ...this._gcHeaderSummary(),
                records: chunk,
            })
            const results = await Promise.allSettled(targets.map(peer =>
                this.node.send_rpc(peer.deviceId, this._relayHintForPeer(peer), payload, null)
                    .then(() => peer.deviceId),
            ))
            for (const r of results) {
                if (r.status === 'fulfilled') deliveredSet.add(r.value)
            }
        }

        const deliveredPeerIds = Array.from(deliveredSet)
        if (entityKey && deliveredPeerIds.length > 0) {
            for (const pid of deliveredPeerIds) this._recordPeerAck(pid, entityKey, seq)
            if (this._checkAnyPeerHasAllUnsynced()) {
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }
        return deliveredPeerIds
    }

    notifyPositionChanged(contentHash, { immediate = false } = {}) {
        if (!contentHash) return
        const key = `pos:${contentHash}`
        this._markUnsynced(key)
        const existing = this.positionPushTimers.get(contentHash)
        if (existing) clearTimeout(existing)

        const doPush = async () => {
            const devId = this.endpointId || 'local'
            const pos = await getPosition(contentHash, devId)
            if (!pos) return
            await this._putLocalRecords([{
                key: Keys.position(contentHash, devId),
                hlc: pos.hlc,
                value: normalizePositionValue(pos),
            }], { push: Boolean(this.node), entityKey: key })
        }

        if (immediate) {
            this.positionPushTimers.delete(contentHash)
            doPush().catch(() => {})
        } else {
            const timer = setTimeout(() => {
                this.positionPushTimers.delete(contentHash)
                doPush().catch(() => {})
            }, PROGRESS_DEBOUNCE_MS)
            this.positionPushTimers.set(contentHash, timer)
        }
    }

    notifyBookMetaChanged(bookId) {
        if (!bookId) return
        const key = `book:${bookId}`
        this._markUnsynced(key)
        ;(async () => {
            const book = await getBook(bookId)
            if (!book?.contentHash) return
            const ch = book.contentHash
            const entries = [
                {
                    key: Keys.bookMeta(ch),
                    hlc: book.metaHlc,
                    value: normalizeBookMetaValue(book),
                },
            ]
            if (book.completed || book.completedHlc?.wall > 0 || book.completedHlc?.node) {
                entries.push({
                    key: Keys.bookCompleted(ch),
                    hlc: book.completedHlc,
                    value: { completed: Boolean(book.completed) },
                })
            }
            const legacyCover = book.coverDataUrl || book.coverBlob || null
            if (book.coverHash && legacyCover && !(await hasCoverBlob(book.coverHash))) {
                const compressed = await compressCoverForSync(legacyCover)
                if (compressed) {
                    await saveCoverBlob(book.coverHash, compressed.blob, compressed.mimeType)
                    if (compressed.hash !== book.coverHash) {
                        await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
                    }
                }
            }
            if (book.coverHash || book.coverHlc?.wall > 0 || book.coverHlc?.node) {
                entries.push({
                    key: Keys.bookCover(ch),
                    hlc: book.coverHlc,
                    value: { coverHash: book.coverHash || null },
                })
            }
            const ds = normalizeDeleteState(book.deleteState)
            if (ds) {
                entries.push({
                    key: Keys.bookDelete(ch),
                    value: {
                        proposedBy: ds.proposedBy,
                        proposedAt: ds.proposedAt,
                        cancelledAt: ds.cancelledAt,
                    },
                })
            }
            await this._putLocalRecords(entries, { push: Boolean(this.node), entityKey: key })
        })().catch(() => {})
    }

    notifyBookmarkChanged(contentHash, cfi) {
        if (!contentHash || !cfi) return
        const key = `bm:${contentHash}:${cfi}`
        this._markUnsynced(key)
        ;(async () => {
            const bm = await getBookmark(contentHash, cfi)
            if (!bm) return
            await this._putLocalRecords([{
                key: Keys.bookmark(contentHash, cfi),
                hlc: bm.hlc,
                value: normalizeBookmarkValue(bm),
            }], { push: Boolean(this.node), entityKey: key })
        })().catch(() => {})
    }

    flushPendingPushes() {
        for (const [contentHash, timer] of this.positionPushTimers.entries()) {
            clearTimeout(timer)
            this.positionPushTimers.delete(contentHash)
            this.notifyPositionChanged(contentHash, { immediate: true })
        }
        if (this.settingsPushTimer) {
            clearTimeout(this.settingsPushTimer)
            this.settingsPushTimer = null
            getRawReaderSettings().then(raw => {
                if (raw) return this._saveAndPushLocalSettings(raw)
            }).catch(() => {})
        }
    }

    async broadcastAvailableFiles() {
        if (!this.node) return
        const [localFileHashes, snap] = await Promise.all([
            this._localFileHashes(),
            this._loadSyncSnapshot(),
        ])
        const files = await computeLocalFilesHash(localFileHashes)
        const relay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')
        const peers = await getAllPeers(this.endpointId)
        for (const peer of this._targetPeersForBroadcast(peers)) {
            this.node.send_rpc(
                peer.deviceId,
                this._relayHintForPeer(peer),
                JSON.stringify({
                    type: 'SYNC_HELLO',
                    v: PROTOCOL_VERSION,
                    ...(relay ? { relay } : {}),
                    root: snap.rootHash,
                    files,
                }),
                null,
            ).catch(() => {})
        }
    }

    isBookAvailableOnAnyPeer(contentHash) {
        if (!contentHash) return false
        for (const hashes of this.peerAvailableFiles.values()) {
            if (hashes.has(contentHash)) return true
        }
        return false
    }

    async undeleteBook(book) {
        if (!book?.id) return
        const ch = book.contentHash || book.id
        const ds = normalizeDeleteState(book.deleteState)
        await updateBookProgress(book.id, { hiddenLocally: false })
        if (ds && ds.proposedAt > ds.cancelledAt) {
            await this._putLocalRecords([{
                key: Keys.bookDelete(ch),
                value: {
                    proposedBy: ds.proposedBy,
                    proposedAt: ds.proposedAt,
                    cancelledAt: Math.max(Date.now(), ds.proposedAt + 1),
                },
            }], { push: true, entityKey: `book:${ch}` })
        }
        this.broadcastAvailableFiles().catch(() => {})
    }

    async findPeersWithBook(contentHash) {
        const peers = await getAllPeers(this.endpointId)
        return peers.map(p => ({
            ...p,
            online: this.isPeerConnected(p.deviceId),
            hasBook: this.peerAvailableFiles.get(p.deviceId)?.has(contentHash) || false,
        }))
    }

    async downloadBookFromPeer(contentHash, { onProgress } = {}) {
        if (!this.node) throw new Error('Sync is not active')
        const candidates = await this.findPeersWithBook(contentHash)
        const ordered = [
            ...candidates.filter(p => p.isGateway && p.online && p.hasBook),
            ...candidates.filter(p => p.isGateway && p.online && !p.hasBook),
            ...candidates.filter(p => p.isGateway && !p.online),
            ...candidates.filter(p => !p.isGateway && p.online && p.hasBook),
            ...candidates.filter(p => !p.isGateway && p.online && !p.hasBook),
            ...candidates.filter(p => !p.isGateway && !p.online),
        ]
        if (!ordered.length) throw new Error('No paired devices available')

        let lastErr = null
        let reachedAnyPeer = false
        const localBook = await getBookByContentHash(contentHash)
        const transferId = ++this._transferSeq
        this.activeDownloads++
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'download',
            title: localBook?.title || localBook?.fileName || 'Book',
            peerName: ordered[0]?.name || 'Peer',
            received: 0,
            total: localBook?.fileSize || 0,
        })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._emitTransfers(true)
        try {
            for (const peer of ordered) {
                const existing = this.partialDownloads.get(contentHash) || null
                const reqOffset = existing ? existing.byteLength : 0
                const entry = this.activeTransfers.get(transferId)
                if (entry) {
                    entry.peerName = peer.name || 'Peer'
                    entry.received = reqOffset
                    this._emitTransfers(true)
                }
                try {
                    const makeProgress = transport => (received, total) => {
                        const cur = this.activeTransfers.get(transferId)
                        const absReceived = reqOffset + received
                        const absTotal = total > 0 ? reqOffset + total : (cur?.total || 0)
                        if (cur) {
                            cur.transport = transport
                            cur.received = absReceived
                            if (absTotal > 0) cur.total = absTotal
                            this._emitTransfers(false)
                        }
                        onProgress?.(absReceived, absTotal, transport, peer.name || 'Peer')
                    }
                    let resp = await this._downloadBookViaWebRTC(peer, contentHash, reqOffset, makeProgress('WebRTC'))
                    if (!resp) {
                        resp = await this.node.download_blob(
                            peer.deviceId,
                            this._relayHintForPeer(peer),
                            JSON.stringify({
                                type: 'GET_BLOB',
                                v: PROTOCOL_VERSION,
                                kind: 'book',
                                hash: contentHash,
                                offset: reqOffset,
                            }),
                            makeProgress(this._activeTransport === 'gateway' ? 'Gateway' : 'Iroh'),
                        )
                    }
                    reachedAnyPeer = true
                    const header = JSON.parse(resp.headerJson)
                    if (!header.ok) {
                        lastErr = new Error(`${peer.name} doesn't have this book downloaded`)
                        continue
                    }
                    const respOffset = Number(header.offset) || 0
                    const chunk = resp.body
                    let combined
                    if (existing && respOffset > 0 && respOffset === existing.byteLength) {
                        combined = new Uint8Array(existing.byteLength + chunk.byteLength)
                        combined.set(existing, 0)
                        combined.set(chunk, existing.byteLength)
                    } else {
                        combined = chunk
                    }

                    if (resp.complete === false) {
                        if (combined.byteLength > 0) this.partialDownloads.set(contentHash, combined)
                        lastErr = new Error(resp.error || 'Download interrupted (partial progress saved)')
                        continue
                    }

                    const actualHash = await sha256Hex(combined)
                    if (actualHash !== contentHash) {
                        this.partialDownloads.delete(contentHash)
                        throw new Error('Integrity check failed (SHA-256 mismatch)')
                    }
                    this.partialDownloads.delete(contentHash)
                    const file = new File([combined], header.fileName || 'book.epub', {
                        type: header.mimeType || 'application/octet-stream',
                    })
                    const book = await getBookByContentHash(contentHash)
                    if (!book) throw new Error('Book record disappeared')
                    await saveBookFile(book.id, file)
                    await updateBookProgress(book.id, {
                        fileName: header.fileName || book.fileName,
                        fileSize: combined.byteLength,
                        mimeType: file.type,
                        hasFile: true,
                        hiddenLocally: false,
                    })
                    this.callbacks.onLibraryChanged?.()
                    this.broadcastAvailableFiles().catch(() => {})
                    return book.id
                } catch (err) {
                    lastErr = err
                }
            }
        } finally {
            this.activeTransfers.delete(transferId)
            this.activeDownloads = Math.max(0, this.activeDownloads - 1)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            this._emitTransfers(true)
        }
        if (reachedAnyPeer) {
            throw new Error('None of your currently online devices have this book file downloaded. Open the app on a device that has the book and try again.')
        }
        throw lastErr || new Error('Could not reach any paired device. Open the app on a device that has this book and try again.')
    }

    // -------------------------------------------------------------------------
    // Delete Proposals (Tombstone-Based, Zero Distributed GC)
    // -------------------------------------------------------------------------

    async resolveDeleteProposals(selectedKeys) {
        const selected = new Set(selectedKeys)
        const proposals = Array.from(this._pendingProposals.values())
        this._pendingProposals.clear()

        const ackEntries = []
        for (const p of proposals) {
            const book = await getBookByContentHash(p.contentHash)
            if (!book) continue
            const dismissed = { ...(book.dismissedDeleteProposals || {}), [p.key]: Date.now() }
            if (selected.has(p.key)) {
                await deleteBookFile(book.id)
                await updateBookProgress(book.id, {
                    hasFile: false,
                    hiddenLocally: true,
                    dismissedDeleteProposals: dismissed,
                })
                if (this.endpointId) {
                    ackEntries.push({
                        key: Keys.bookDelAck(book.contentHash, this.endpointId),
                        value: { proposalKey: p.key, acked: true },
                    })
                }
            } else {
                await updateBookProgress(book.id, { dismissedDeleteProposals: dismissed })
            }
        }
        if (ackEntries.length > 0) {
            await this._putLocalRecords(ackEntries, { push: true })
        }
        this.callbacks.onLibraryChanged?.()
        this.broadcastAvailableFiles().catch(() => {})
        this._gcLocalBlobs().catch(() => {})
    }

    async proposeDeleteOnAllDevices(book) {
        const now = Date.now()
        const proposer = this.endpointId || 'local'
        const ch = book.contentHash || book.id
        const prevCancelled = book.deleteState?.cancelledAt || 0
        const prevProposed = book.deleteState?.proposedAt || 0
        const proposedAt = Math.max(now, prevCancelled + 1, prevProposed + 1)
        const pKey = `${proposer}:${proposedAt}`

        await deleteBookFile(book.id)
        await updateBookProgress(book.id, {
            hasFile: false,
            hiddenLocally: true,
            dismissedDeleteProposals: { ...(book.dismissedDeleteProposals || {}), [pKey]: now },
        })
        await this._putLocalRecords([
            {
                key: Keys.bookDelete(ch),
                value: { proposedBy: proposer, proposedAt, cancelledAt: prevCancelled },
            },
            {
                key: Keys.bookDelAck(ch, proposer),
                value: { proposalKey: pKey, acked: true },
            },
        ], { push: true, entityKey: `book:${ch}` })
        this.broadcastAvailableFiles().catch(() => {})
        this._gcLocalBlobs().catch(() => {})
    }

    async removeBookLocally(book) {
        const peers = await getAllPeers(this.endpointId)
        const hasPeers = this.isEnabled && peers.length > 0

        if (!hasPeers) {
            await deleteBook(book.id)
            const ch = book.contentHash || book.id
            if (ch) {
                const prefixes = [`book:${ch}:`, `pos:${ch}:`, `bm:${ch}:`]
                for (const pfx of prefixes) {
                    const recs = await getSyncRecordsByPrefix(pfx)
                    for (const r of recs) await deleteSyncRecord(r.key)
                }
            }
            return 'deleted'
        }

        if (book.hasFile) {
            const anyPeerHasFile = peers.some(p =>
                this.peerAvailableFiles.get(p.deviceId)?.has(book.contentHash))
            await deleteBookFile(book.id)
            if (anyPeerHasFile) {
                await updateBookProgress(book.id, { hasFile: false })
                this.broadcastAvailableFiles().catch(() => {})
                return 'offloaded'
            }
            await updateBookProgress(book.id, { hasFile: false, hiddenLocally: true })
            this.broadcastAvailableFiles().catch(() => {})
            return 'removed-local'
        } else {
            await updateBookProgress(book.id, { hiddenLocally: true })
            return 'hidden-local'
        }
    }
}
