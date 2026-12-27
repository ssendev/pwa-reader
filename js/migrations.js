/**
 * Dedicated browser storage upgrade & migration runner.
 *
 * All schema creation, historical migrations (v1..v5 -> v6), and future
 * migrations live exclusively in this file. Once `openAndMigrateDB()` resolves,
 * IndexedDB is guaranteed to be on `CURRENT_DB_VERSION` so the rest of the
 * codebase only ever deals with the current storage format.
 */

import {
    sha256Hex,
    bucketForKey,
    hashSyncRecord,
    hlcCompare,
    hlcMax,
    hlcTickMonotonic,
    mergeSyncRecord,
    Keys,
    parseSyncKey,
    isDeviceActive,
    normalizeDeleteState,
    deleteProposalKey,
    normalizeGcState,
    encodeGcState,
    normalizeThemeValue,
    normalizeFontValue,
    normalizeBookMetaValue,
    normalizePositionValue,
    normalizeBookmarkValue,
    normalizeGroupConfigValue,
    FONT_BUNDLE_MIME,
    detectFontMime,
    decodeDataUrlToBytes,
    isFontBundleBytes,
    packLegacyCssWithDataUrls,
} from './sync-model.js'

export const DB_NAME = 'foliate-pwa-db'
export const CURRENT_DB_VERSION = 8
export const LEGACY_PEER_CACHE_KEY = 'foliate-sync-peer-cache-v9'

/**
 * Create the pristine current-version IndexedDB schema (all stores use
 * out-of-line keys with zero key/value duplication).
 */
export function createCurrentSchema(db) {
    const syncStore = db.createObjectStore('syncRecords')
    syncStore.createIndex('seq', 'seq', { unique: false })
    syncStore.createIndex('bucketHash', ['bucket', 'recHash'], { unique: false })
    db.createObjectStore('localBooks')
    db.createObjectStore('peerMeta')
    db.createObjectStore('bookFiles')
    db.createObjectStore('coverBlobs')
    db.createObjectStore('fontBlobs')
    db.createObjectStore('settings')
}

function readAllStoreEntries(db, storeName) {
    if (!db.objectStoreNames.contains(storeName)) return Promise.resolve([])
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly')
        const store = tx.objectStore(storeName)
        const out = []
        store.openCursor().onsuccess = e => {
            const c = e.target.result
            if (!c) return resolve(out)
            out.push([c.key, c.value])
            c.continue()
        }
        tx.onerror = () => reject(tx.error)
    })
}

async function compressCoverLegacy(coverBlobOrDataUrl) {
    if (!coverBlobOrDataUrl) return null
    const isBlob = typeof Blob !== 'undefined' && coverBlobOrDataUrl instanceof Blob
    const isDataUrl = typeof coverBlobOrDataUrl === 'string' && coverBlobOrDataUrl.startsWith('data:image/')
    if (!isBlob && !isDataUrl) return null

    // In browser environments with DOM Canvas, produce the standard <=480px WebP/JPEG thumbnail
    if (typeof document !== 'undefined' && typeof Image !== 'undefined') {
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
            if (blob) {
                const bytes = new Uint8Array(await blob.arrayBuffer())
                const hash = await sha256Hex(bytes)
                return { blob, bytes, mimeType: blob.type || 'image/jpeg', hash }
            }
        } catch {
            // Fall through to raw decoding below
        } finally {
            if (objectUrl) URL.revokeObjectURL(objectUrl)
        }
    }

    if (isBlob) {
        const bytes = new Uint8Array(await coverBlobOrDataUrl.arrayBuffer())
        if (!bytes.byteLength) return null
        const mimeType = coverBlobOrDataUrl.type || 'image/webp'
        const hash = await sha256Hex(bytes)
        return { blob: coverBlobOrDataUrl, bytes, mimeType, hash }
    }
    const decoded = decodeDataUrlToBytes(coverBlobOrDataUrl)
    if (!decoded || !decoded.bytes.byteLength) return null
    const mimeType = decoded.mimeType || 'image/webp'
    const blob = new Blob([decoded.bytes], { type: mimeType })
    const hash = await sha256Hex(decoded.bytes)
    return { blob, bytes: decoded.bytes, mimeType, hash }
}

async function encodeLegacyFontPayload(kind, payload) {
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

/**
 * Pure async transformation from ANY legacy IndexedDB snapshot (v1..v5) into
 * the pristine v6 out-of-line storage format. Exported for unit testing.
 */
export async function migrateLegacySnapshotToV6(snapshot, { now = Date.now(), compressCover = compressCoverLegacy } = {}) {
    const rawSettings = new Map()
    for (const [k, v] of snapshot.settings || []) {
        if (v && typeof v === 'object' && 'key' in v && 'value' in v && Object.keys(v).length <= 2) {
            rawSettings.set(v.key, v.value)
        } else {
            rawSettings.set(k, v)
        }
    }

    // 1. Normalize sync settings
    const oldSync = { ...(rawSettings.get('sync') || {}) }
    if (!oldSync.syncMode) {
        oldSync.syncMode = oldSync.enabled ? 'on' : 'off'
    }
    delete oldSync.enabled
    if (!oldSync.gwSyncMode) oldSync.gwSyncMode = 'off'
    if (!oldSync.uploadMode) oldSync.uploadMode = 'wifi'
    if (typeof oldSync.gatewayUrl !== 'string') oldSync.gatewayUrl = ''
    if (typeof oldSync.endpointId !== 'string') oldSync.endpointId = ''
    const endpointId = oldSync.endpointId || ''
    const myNode = endpointId || 'local'

    // 2. Start unified syncRecords map from any existing v4/v5 syncRecords
    const recordMap = new Map()
    const mergeIntoMap = (key, hlc, value) => {
        if (!key) return
        const candidate = { key, hlc, value }
        const prev = recordMap.get(key) || null
        const { record } = mergeSyncRecord(prev, candidate)
        if (record) recordMap.set(key, record)
    }

    const sortedOldSyncRecs = [...(snapshot.syncRecords || [])]
        .map(([k, v]) => {
            if (!v || typeof v !== 'object') return null
            const key = v.key || k
            return { key, hlc: v.hlc, value: v.value, seq: Number(v.seq) || 0 }
        })
        .filter(Boolean)
        .sort((a, b) => a.seq - b.seq)
    for (const r of sortedOldSyncRecs) {
        mergeIntoMap(r.key, r.hlc, r.value)
    }

    // 3. Normalize coverBlobs -> Map<coverHash, Blob>
    const coverBlobs = new Map()
    for (const [k, v] of snapshot.coverBlobs || []) {
        const coverHash = (v && typeof v === 'object' && typeof v.coverHash === 'string') ? v.coverHash : String(k || '')
        if (!coverHash) continue
        if (typeof Blob !== 'undefined' && v instanceof Blob && v.size > 0) {
            coverBlobs.set(coverHash, v)
        } else if (v?.blob && v.blob.size > 0) {
            const mime = v.mimeType || v.blob.type || 'image/webp'
            coverBlobs.set(coverHash, v.blob.type === mime ? v.blob : new Blob([v.blob], { type: mime }))
        } else if (typeof v?.dataUrl === 'string' && v.dataUrl.startsWith('data:')) {
            const decoded = decodeDataUrlToBytes(v.dataUrl)
            if (decoded && decoded.bytes.byteLength > 0) {
                const mime = v.mimeType || decoded.mimeType || 'image/webp'
                coverBlobs.set(coverHash, new Blob([decoded.bytes], { type: mime }))
            }
        }
    }

    // 4. Normalize bookFiles keyed temporarily by legacy book.id
    const legacyBookFiles = new Map()
    for (const [k, v] of snapshot.bookFiles || []) {
        const id = (v && typeof v === 'object' && typeof v.id === 'string') ? v.id : String(k || '')
        const blob = (typeof Blob !== 'undefined' && v instanceof Blob) ? v : v?.fileBlob
        if (id && blob) legacyBookFiles.set(id, blob)
    }

    // 5. Migrate legacy books (v1..v5), rekey by contentHash, deduplicate, extract localBooks + bookFiles
    const oldIdToHash = new Map()
    const booksByHash = new Map()
    const extractedPositions = []
    const extractedBookmarks = []
    const migratedPeerColors = new Map()

    for (const [k, raw] of snapshot.books || []) {
        if (!raw || typeof raw !== 'object') continue
        const b = { ...raw }
        const oldId = b.id || String(k || '')
        let fileBlob = b.fileBlob || legacyBookFiles.get(oldId) || (b.contentHash ? legacyBookFiles.get(b.contentHash) : null) || null

        let contentHash = b.contentHash || ''
        if (!contentHash && fileBlob) {
            try {
                const buf = await fileBlob.arrayBuffer()
                contentHash = await sha256Hex(buf)
                if (!b.fileSize) b.fileSize = fileBlob.size
                if (!b.mimeType) b.mimeType = fileBlob.type || ''
            } catch { /* fallback below */ }
        }
        if (!contentHash) contentHash = oldId
        if (!contentHash) continue
        if (oldId && oldId !== contentHash) oldIdToHash.set(oldId, contentHash)

        // Extract v1/v2 embedded deviceStates
        if (b.deviceStates && typeof b.deviceStates === 'object') {
            for (const [devId, st] of Object.entries(b.deviceStates)) {
                if (!devId || !st?.cfi) continue
                if (st.deviceColor && !migratedPeerColors.has(devId)) {
                    migratedPeerColors.set(devId, st.deviceColor)
                }
                const readAt = st.updatedAt || st.hlc?.wall || now
                extractedPositions.push({
                    contentHash,
                    deviceId: devId,
                    cfi: st.cfi,
                    ...(st.topLineCfi ? { topLineCfi: st.topLineCfi } : {}),
                    fraction: st.fraction || 0,
                    chapter: st.chapter || '',
                    locationLabel: st.locationLabel || '',
                    readAt,
                    hlc: st.hlc || { wall: readAt, counter: 0, node: devId },
                })
            }
        }

        // Extract v1/v2 embedded bookmarks + bookmarkTombstones
        const seenBm = new Map()
        for (const bm of Array.isArray(b.bookmarks) ? b.bookmarks : []) {
            if (!bm?.cfi) continue
            const ts = bm.createdAt || now
            seenBm.set(bm.cfi, {
                contentHash,
                cfi: bm.cfi,
                label: bm.label || '',
                chapter: bm.chapter || '',
                fraction: bm.fraction || 0,
                createdAt: ts,
                hlc: { wall: ts, counter: 0, node: myNode },
                deleted: false,
            })
        }
        for (const [cfi, delTs] of Object.entries(b.bookmarkTombstones || {})) {
            if (!cfi || !delTs) continue
            const existing = seenBm.get(cfi)
            if (!existing || delTs >= existing.createdAt) {
                seenBm.set(cfi, {
                    contentHash,
                    cfi,
                    label: existing?.label || '',
                    chapter: existing?.chapter || '',
                    fraction: existing?.fraction || 0,
                    createdAt: existing?.createdAt || delTs,
                    hlc: { wall: delTs, counter: 0, node: myNode },
                    deleted: true,
                })
            }
        }
        for (const bm of seenBm.values()) extractedBookmarks.push(bm)

        // Convert v1/v2 timestamps & deleteProposal
        if (!b.metaHlc) {
            const ts = b.metaUpdatedAt || b.addedAt || now
            b.metaHlc = { wall: ts, counter: 0, node: myNode }
        }
        if (!b.completedHlc) {
            const ts = b.completedUpdatedAt || (b.completed ? (b.lastOpenedAt || now) : 0)
            b.completedHlc = { wall: ts, counter: 0, node: ts > 0 ? myNode : '' }
        }
        if (!b.coverHlc) {
            const ts = b.coverUpdatedAt || 0
            b.coverHlc = { wall: ts, counter: 0, node: ts > 0 ? myNode : '' }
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

        // Ensure cover blob is stored in binary coverBlobs
        let coverHash = b.coverHash || null
        const legacyCover = (typeof b.coverDataUrl === 'string' && b.coverDataUrl.startsWith('data:image/'))
            ? b.coverDataUrl
            : (typeof Blob !== 'undefined' && b.coverBlob instanceof Blob && b.coverBlob.size > 0 ? b.coverBlob : null)
        if (legacyCover && (!coverHash || !coverBlobs.has(coverHash))) {
            const compressed = await compressCover(legacyCover)
            if (compressed) {
                if (!coverHash) {
                    coverHash = compressed.hash
                    if (!b.coverHlc?.wall && !b.coverHlc?.node) {
                        b.coverHlc = { wall: b.addedAt || now, counter: 0, node: myNode }
                    }
                }
                coverBlobs.set(compressed.hash, compressed.blob)
                if (coverHash !== compressed.hash) {
                    coverBlobs.set(coverHash, compressed.blob)
                }
            }
        }

        const candidate = {
            ...b,
            contentHash,
            coverHash,
            hasFile: Boolean(fileBlob),
            _fileBlob: fileBlob,
        }
        const list = booksByHash.get(contentHash) || []
        list.push(candidate)
        booksByHash.set(contentHash, list)
    }

    const localBooks = new Map()
    const bookFiles = new Map()
    for (const [ch, list] of booksByHash) {
        list.sort((a, b) => {
            const scoreA = (a.hasFile ? 4 : 0) + (a.id === ch ? 2 : 0) + (!a.hiddenLocally ? 1 : 0)
            const scoreB = (b.hasFile ? 4 : 0) + (b.id === ch ? 2 : 0) + (!b.hiddenLocally ? 1 : 0)
            return scoreB - scoreA
        })
        const keeper = { ...list[0] }
        for (let i = 1; i < list.length; i++) {
            const dup = list[i]
            if (!keeper._fileBlob && dup._fileBlob) {
                keeper._fileBlob = dup._fileBlob
                keeper.hasFile = true
            }
            if (!keeper.coverHash && dup.coverHash) {
                keeper.coverHash = dup.coverHash
                keeper.coverHlc = dup.coverHlc
            }
        }

        if (keeper._fileBlob) {
            bookFiles.set(ch, keeper._fileBlob)
        }

        // Backfill book syncRecords if missing
        if (!recordMap.has(Keys.bookMeta(ch))) {
            mergeIntoMap(Keys.bookMeta(ch), keeper.metaHlc, normalizeBookMetaValue(keeper))
        }
        if ((keeper.completed || keeper.completedHlc?.wall > 0 || keeper.completedHlc?.node) && !recordMap.has(Keys.bookCompleted(ch))) {
            mergeIntoMap(Keys.bookCompleted(ch), keeper.completedHlc, { completed: Boolean(keeper.completed) })
        }
        if ((keeper.coverHash || keeper.coverHlc?.wall > 0 || keeper.coverHlc?.node) && !recordMap.has(Keys.bookCover(ch))) {
            mergeIntoMap(Keys.bookCover(ch), keeper.coverHlc, { coverHash: keeper.coverHash || null })
        }
        const ds = normalizeDeleteState(keeper.deleteState)
        if (ds && !recordMap.has(Keys.bookDelete(ch))) {
            const delWall = Math.max(ds.proposedAt, ds.cancelledAt, 1)
            mergeIntoMap(
                Keys.bookDelete(ch),
                { wall: delWall, counter: 0, node: ds.proposedBy || myNode },
                { proposedBy: ds.proposedBy, proposedAt: ds.proposedAt, cancelledAt: ds.cancelledAt },
            )
            if (ds.proposedAt > 0) {
                const pKey = deleteProposalKey(ds)
                for (const ackDev of ds.ackedBy) {
                    if (!recordMap.has(Keys.bookDelAck(ch, ackDev))) {
                        mergeIntoMap(
                            Keys.bookDelAck(ch, ackDev),
                            { wall: ds.proposedAt, counter: 0, node: ackDev },
                            { proposalKey: pKey, acked: true },
                        )
                    }
                }
            }
        }

        // Preserve local-only fields on localBooks (keyed by contentHash)
        const activeSource = keeper.activeSource && typeof keeper.activeSource === 'object'
            ? (endpointId && keeper.activeSource.type === 'local' && keeper.activeSource.deviceId === 'local'
                ? { ...keeper.activeSource, deviceId: endpointId }
                : keeper.activeSource)
            : null

        localBooks.set(ch, {
            hasFile: Boolean(keeper._fileBlob),
            hiddenLocally: Boolean(keeper.hiddenLocally),
            lastOpenedAt: Number(keeper.lastOpenedAt) || Number(keeper.addedAt) || 0,
            lastCfi: keeper.lastCfi || null,
            lastTopLineCfi: keeper.lastTopLineCfi || null,
            progressFraction: Number(keeper.progressFraction) || 0,
            lastChapter: keeper.lastChapter || '',
            locationLabel: keeper.locationLabel || '',
            activeHlc: keeper.activeHlc || null,
            activeSource,
            positionHistory: Array.isArray(keeper.positionHistory) ? keeper.positionHistory : [],
            syncNoticeShownAt: Number(keeper.syncNoticeShownAt) || 0,
            dismissedDeleteProposals: (keeper.dismissedDeleteProposals && typeof keeper.dismissedDeleteProposals === 'object')
                ? keeper.dismissedDeleteProposals
                : {},
            importVersion: Number(keeper.importVersion) || 0,
            syncedGroupId: typeof keeper.syncedGroupId === 'string' ? keeper.syncedGroupId : '',
            syncedGen: Number(keeper.syncedGen) || 0,
        })
    }

    // 6. Backfill positions (from legacy `positions` store + embedded v1/v2 deviceStates)
    for (const [, p] of snapshot.positions || []) {
        if (p) extractedPositions.push(p)
    }
    for (const p of extractedPositions) {
        if (!p?.cfi) continue
        const ch = oldIdToHash.get(p.contentHash) || p.contentHash
        if (!ch) continue
        const devId = (endpointId && p.deviceId === 'local') ? endpointId : p.deviceId
        if (!devId) continue
        const hlc = p.hlc
            ? ((endpointId && p.hlc.node === 'local') ? { ...p.hlc, node: endpointId } : p.hlc)
            : { wall: p.readAt || now, counter: 0, node: devId }
        const key = Keys.position(ch, devId)
        if (!recordMap.has(key)) {
            mergeIntoMap(key, hlc, normalizePositionValue(p))
        }
    }
    // Rekey any `pos:<ch>:local` already inside syncRecords when endpointId is known
    if (endpointId) {
        for (const [key, rec] of [...recordMap.entries()]) {
            const p = parseSyncKey(key)
            if (p?.kind === 'position' && p.deviceId === 'local') {
                recordMap.delete(key)
                const nextHlc = rec.hlc?.node === 'local' ? { ...rec.hlc, node: endpointId } : rec.hlc
                mergeIntoMap(Keys.position(p.contentHash, endpointId), nextHlc, rec.value)
            }
        }
    }

    // 7. Backfill bookmarks
    for (const [, bm] of snapshot.bookmarks || []) {
        if (bm) extractedBookmarks.push(bm)
    }
    for (const bm of extractedBookmarks) {
        if (!bm?.cfi) continue
        const ch = oldIdToHash.get(bm.contentHash) || bm.contentHash
        if (!ch) continue
        const key = Keys.bookmark(ch, bm.cfi)
        if (!recordMap.has(key)) {
            mergeIntoMap(key, bm.hlc || { wall: bm.createdAt || now, counter: 0, node: myNode }, normalizeBookmarkValue(bm))
        }
    }

    // 8. Backfill devices + legacy syncPeers -> syncRecords + peerMeta
    const peerMeta = new Map()
    for (const [k, v] of snapshot.peerMeta || []) {
        const devId = (v && typeof v === 'object' && typeof v.deviceId === 'string') ? v.deviceId : String(k || '')
        if (devId && Number(v?.lastSeenAt) > 0) {
            peerMeta.set(devId, { lastSeenAt: Number(v.lastSeenAt) })
        }
    }

    const legacyDevices = []
    for (const [, d] of snapshot.devices || []) {
        if (d?.deviceId) legacyDevices.push(d)
    }
    for (const [, p] of snapshot.syncPeers || []) {
        if (!p?.endpointId) continue
        const ts = p.addedAt || now
        legacyDevices.push({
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
    for (const d of legacyDevices) {
        const active = isDeviceActive(d)
        const memberWall = Math.max(d.addedAt || 0, d.removedAt || 0, 1)
        if (!recordMap.has(Keys.devMember(d.deviceId))) {
            mergeIntoMap(Keys.devMember(d.deviceId), { wall: memberWall, counter: 0, node: d.deviceId }, { active })
        }
        if (!recordMap.has(Keys.devProfile(d.deviceId))) {
            const pHlc = (d.profileHlc?.wall || d.profileHlc?.node)
                ? d.profileHlc
                : { wall: d.addedAt || now, counter: 0, node: d.deviceId }
            mergeIntoMap(Keys.devProfile(d.deviceId), pHlc, {
                name: d.name || 'Paired Device',
                color: d.color || '',
                isGateway: Boolean(d.isGateway),
            })
        }
        const relayUrl = d.relayUrl || ''
        if ((relayUrl || d.deviceId === endpointId) && !recordMap.has(Keys.devRelay(d.deviceId))) {
            mergeIntoMap(
                Keys.devRelay(d.deviceId),
                { wall: relayUrl ? (d.relayUpdatedAt || d.addedAt || now) : now, counter: 0, node: d.deviceId },
                { relayUrl },
            )
        }
        if (Number(d.lastSeenAt) > 0 && d.deviceId !== endpointId) {
            const prev = peerMeta.get(d.deviceId)?.lastSeenAt || 0
            if (d.lastSeenAt > prev) peerMeta.set(d.deviceId, { lastSeenAt: Number(d.lastSeenAt) })
        }
    }

    // 9. Backfill themes (from `themes` store + v1/v2 `settings.reader.customThemes`)
    const oldReader = { ...(rawSettings.get('reader') || {}) }
    for (const [, t] of snapshot.themes || []) {
        if (!t?.id) continue
        const key = Keys.theme(t.id)
        if (!recordMap.has(key)) {
            mergeIntoMap(key, t.hlc || { wall: now, counter: 0, node: myNode }, normalizeThemeValue(t))
        }
    }
    for (const t of Array.isArray(oldReader.customThemes) ? oldReader.customThemes : []) {
        if (!t?.id) continue
        const key = Keys.theme(t.id)
        if (!recordMap.has(key)) {
            mergeIntoMap(key, { wall: now, counter: 0, node: myNode }, normalizeThemeValue(t))
        }
    }

    // 10. Normalize fontBlobs -> binary Blobs / ERFB bundles & backfill `fonts`
    const legacyFontBlobsRaw = new Map()
    for (const [k, v] of snapshot.fontBlobs || []) {
        const hash = (v && typeof v === 'object' && typeof v.blobHash === 'string') ? v.blobHash : String(k || '')
        if (hash) legacyFontBlobsRaw.set(hash, v)
    }

    const fontBlobs = new Map()
    const putBinaryFontBlob = (hash, blob) => {
        if (hash && blob && blob.size > 0) fontBlobs.set(hash, blob)
    }
    // Keep already-binary fontBlobs
    for (const [hash, v] of legacyFontBlobsRaw) {
        if (typeof Blob !== 'undefined' && v instanceof Blob && v.size > 0) {
            putBinaryFontBlob(hash, v)
        } else if (v?.blob && v.blob.size > 0) {
            const mime = v.mimeType || v.blob.type || 'application/octet-stream'
            putBinaryFontBlob(hash, v.blob.type === mime ? v.blob : new Blob([v.blob], { type: mime }))
        }
    }

    // Backfill legacy `fonts` store records into syncRecords if missing
    for (const [, f] of snapshot.fonts || []) {
        if (!f?.id) continue
        const key = Keys.font(f.id)
        if (!recordMap.has(key)) {
            mergeIntoMap(key, f.hlc || { wall: now, counter: 0, node: myNode }, normalizeFontValue(f))
        }
    }
    // Backfill v2/v3 `settings.reader.customFonts`
    if (!oldReader._fontsMigrated && Array.isArray(oldReader.customFonts)) {
        for (const f of oldReader.customFonts) {
            if (!f?.id) continue
            const payload = f.dataUrl || f.css
            if (!payload) continue
            const kind = f.dataUrl ? 'file' : 'css'
            const encoded = await encodeLegacyFontPayload(kind, payload)
            if (!encoded) continue
            const blobHash = await sha256Hex(encoded.bytes)
            putBinaryFontBlob(blobHash, encoded.blob)
            const key = Keys.font(f.id)
            if (!recordMap.has(key)) {
                mergeIntoMap(key, { wall: now, counter: 0, node: myNode }, normalizeFontValue({
                    name: f.name || 'Custom Font',
                    kind,
                    blobHash,
                    blobSize: encoded.bytes.byteLength,
                    deleted: false,
                }))
            }
        }
    }

    // Upgrade any active font record pointing to a legacy Base64 string fontBlob
    let lastLocalHlc = oldSync.lastLocalHlc || null
    for (const [key, rec] of [...recordMap.entries()]) {
        const p = parseSyncKey(key)
        if (p?.kind !== 'font' || rec.value?.deleted || !rec.value?.blobHash) continue
        const oldHash = rec.value.blobHash
        if (fontBlobs.has(oldHash)) continue
        const rawEntry = legacyFontBlobsRaw.get(oldHash)
        if (!rawEntry || typeof rawEntry.payload !== 'string') continue
        const encoded = await encodeLegacyFontPayload(rec.value.kind, rawEntry.payload)
        if (!encoded) continue
        const newHash = await sha256Hex(encoded.bytes)
        putBinaryFontBlob(newHash, encoded.blob)
        if (newHash !== oldHash || rec.value.blobSize !== encoded.bytes.byteLength) {
            const nextHlc = hlcTickMonotonic(lastLocalHlc, rec.hlc, myNode, now)
            lastLocalHlc = hlcMax(lastLocalHlc, nextHlc)
            recordMap.set(key, {
                key,
                hlc: nextHlc,
                value: normalizeFontValue({
                    ...rec.value,
                    blobHash: newHash,
                    blobSize: encoded.bytes.byteLength,
                }),
            })
        }
    }

    // 11. Backfill deviceSettings & groupConfig
    for (const [, ds] of snapshot.deviceSettings || []) {
        if (!ds?.deviceId) continue
        const key = Keys.settings(ds.deviceId)
        if (!recordMap.has(key)) {
            mergeIntoMap(key, ds.hlc || { wall: now, counter: 0, node: ds.deviceId }, ds.settings || {})
        }
    }
    const legacyGroupCfg = rawSettings.get('groupConfig')
    if (legacyGroupCfg?.hlc && !recordMap.has(Keys.groupConfig())) {
        mergeIntoMap(Keys.groupConfig(), legacyGroupCfg.hlc, normalizeGroupConfigValue(legacyGroupCfg))
    }

    // 12. Normalize reader settings (margins, customFontId, strip all legacy keys)
    if (oldReader.marginX !== undefined) {
        if (oldReader.marginLeft === undefined) oldReader.marginLeft = oldReader.marginX
        if (oldReader.marginRight === undefined) oldReader.marginRight = oldReader.marginX
    }
    if (oldReader.marginY !== undefined) {
        const y = oldReader.marginY > 25 ? 6 : oldReader.marginY
        if (oldReader.marginTop === undefined) oldReader.marginTop = y
        if (oldReader.marginBottom === undefined) oldReader.marginBottom = y
    }
    if ((oldReader.customFontDataUrl || oldReader.customFontCSS) && !oldReader.customFontId && oldReader.customFontName) {
        for (const [key, rec] of recordMap) {
            const p = parseSyncKey(key)
            if (p?.kind === 'font' && !rec.value?.deleted && rec.value?.name === oldReader.customFontName) {
                oldReader.customFontId = p.id
                break
            }
        }
    }
    delete oldReader.marginX
    delete oldReader.marginY
    delete oldReader.customThemes
    delete oldReader.customFonts
    delete oldReader.customFontDataUrl
    delete oldReader.customFontCSS
    delete oldReader._fontsMigrated

    if (lastLocalHlc) {
        oldSync.lastLocalHlc = lastLocalHlc
    }

    // 13. Ensure every non-purged synced book has a localBooks entry, and drop orphaned localBooks/blobs
    const liveBookHashes = new Set()
    const liveCoverHashes = new Set()
    const liveFontHashes = new Set()
    for (const [key, rec] of recordMap) {
        const p = parseSyncKey(key)
        if (!p) continue
        if (p.kind === 'book' && p.field === 'meta') {
            const delRec = recordMap.get(Keys.bookDelete(p.contentHash))
            if (!delRec?.value?.purged) {
                liveBookHashes.add(p.contentHash)
                if (!localBooks.has(p.contentHash)) {
                    localBooks.set(p.contentHash, {
                        hasFile: bookFiles.has(p.contentHash),
                        hiddenLocally: false,
                        lastOpenedAt: Number(rec.value?.addedAt) || 0,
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
                    })
                }
            }
        } else if (p.kind === 'font' && !rec.value?.deleted && rec.value?.blobHash) {
            liveFontHashes.add(rec.value.blobHash)
        }
    }
    for (const ch of liveBookHashes) {
        const lb = localBooks.get(ch)
        if (lb && !lb.hiddenLocally) {
            const covRec = recordMap.get(Keys.bookCover(ch))
            if (covRec?.value?.coverHash) liveCoverHashes.add(covRec.value.coverHash)
        }
    }
    for (const ch of [...localBooks.keys()]) {
        if (!liveBookHashes.has(ch)) {
            localBooks.delete(ch)
            bookFiles.delete(ch)
        }
    }
    for (const h of [...coverBlobs.keys()]) {
        if (!liveCoverHashes.has(h)) coverBlobs.delete(h)
    }
    for (const h of [...fontBlobs.keys()]) {
        if (!liveFontHashes.has(h)) fontBlobs.delete(h)
    }

    // 14. Build final out-of-line syncRecords with fresh monotonic seq (1..N)
    const syncRecords = new Map()
    let seq = 0
    for (const [key, rec] of recordMap) {
        seq += 1
        syncRecords.set(key, {
            seq,
            hlc: rec.hlc,
            value: rec.value,
        })
    }

    // 15. Compact GcState
    const gcState = encodeGcState(normalizeGcState(rawSettings.get('gcState') || null))

    const settings = new Map()
    if (Object.keys(oldReader).length > 0) settings.set('reader', oldReader)
    if (Object.keys(oldSync).length > 0) settings.set('sync', oldSync)
    settings.set('gcState', gcState)

    return {
        syncRecords,
        localBooks,
        peerMeta,
        bookFiles,
        coverBlobs,
        fontBlobs,
        settings,
    }
}

/**
 * Pure async migration of v6 `syncRecords` entries (`[key, { seq, hlc, value }]`)
 * to v7 (`[key, { seq, hlc, value, bucket, recHash }]`) for O(1) incremental
 * 64-bucket Merkle hashing. Exported for unit testing.
 */
export async function migrateSyncRecordsV6ToV7(entries) {
    const out = new Map()
    for (const [key, stored] of entries || []) {
        if (!key || !stored || typeof stored !== 'object') continue
        const bucket = bucketForKey(key)
        const recHash = await hashSyncRecord({ key, hlc: stored.hlc, value: stored.value })
        out.set(key, {
            seq: Number(stored.seq) || 0,
            hlc: stored.hlc,
            value: stored.value,
            bucket,
            recHash,
        })
    }
    return out
}

/**
 * Pure migration from v7 -> v8:
 * - Computes persistent monotonic `syncSeq` counter (`settings['syncSeq']`) from
 *   the highest existing `seq` in `syncRecords` (preventing `seq` regression after
 *   compaction deletes).
 * - Unifies legacy `localStorage['foliate-sync-peer-cache-v9']` (`files`, `seqs`)
 *   into IndexedDB `peerMeta` (`{ lastSeenAt, availableFiles, localFilesHash, lastRemoteSeq }`).
 * Exported for unit testing.
 */
export function migrateV7ToV8({
    maxRecordSeq = 0,
    storedSyncSeq = 0,
    peerMetaEntries = [],
    legacyPeerCacheJson = null,
} = {}) {
    const syncSeq = Math.max(
        Number.isFinite(storedSyncSeq) && storedSyncSeq > 0 ? Math.floor(storedSyncSeq) : 0,
        Number.isFinite(maxRecordSeq) && maxRecordSeq > 0 ? Math.floor(maxRecordSeq) : 0,
    )

    const peerMeta = new Map()
    const getOrInit = pid => {
        let entry = peerMeta.get(pid)
        if (!entry) {
            entry = {
                lastSeenAt: 0,
                availableFiles: [],
                localFilesHash: '',
                lastRemoteSeq: null,
            }
            peerMeta.set(pid, entry)
        }
        return entry
    }

    for (const [k, v] of peerMetaEntries || []) {
        const pid = (v && typeof v === 'object' && typeof v.deviceId === 'string') ? v.deviceId : String(k || '')
        if (!pid) continue
        const entry = getOrInit(pid)
        if (Number.isFinite(v?.lastSeenAt) && v.lastSeenAt > 0) {
            entry.lastSeenAt = Math.max(entry.lastSeenAt, Math.floor(v.lastSeenAt))
        }
        if (Array.isArray(v?.availableFiles)) {
            entry.availableFiles = v.availableFiles.filter(h => typeof h === 'string' && h)
        }
        if (typeof v?.localFilesHash === 'string') {
            entry.localFilesHash = v.localFilesHash
        }
        if (typeof v?.lastRemoteSeq === 'number' && Number.isFinite(v.lastRemoteSeq) && v.lastRemoteSeq >= 0) {
            entry.lastRemoteSeq = Math.floor(v.lastRemoteSeq)
        }
    }

    if (typeof legacyPeerCacheJson === 'string' && legacyPeerCacheJson) {
        try {
            const parsed = JSON.parse(legacyPeerCacheJson)
            if (parsed?.files && typeof parsed.files === 'object') {
                for (const [pid, f] of Object.entries(parsed.files)) {
                    if (!pid || !f || typeof f !== 'object') continue
                    if (typeof f.hash !== 'string' || !Array.isArray(f.list)) continue
                    const entry = getOrInit(pid)
                    if (!entry.localFilesHash && entry.availableFiles.length === 0) {
                        entry.localFilesHash = f.hash
                        entry.availableFiles = f.list.filter(h => typeof h === 'string' && h)
                    }
                }
            }
            if (parsed?.seqs && typeof parsed.seqs === 'object') {
                for (const [pid, seq] of Object.entries(parsed.seqs)) {
                    if (!pid || typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) continue
                    const entry = getOrInit(pid)
                    if (entry.lastRemoteSeq === null) {
                        entry.lastRemoteSeq = Math.floor(seq)
                    }
                }
            }
        } catch { /* ignore malformed legacy localStorage */ }
    }

    return { syncSeq, peerMeta }
}

function readMaxSyncRecordSeq(db) {
    if (!db.objectStoreNames.contains('syncRecords')) return Promise.resolve(0)
    return new Promise((resolve, reject) => {
        const tx = db.transaction('syncRecords', 'readonly')
        const store = tx.objectStore('syncRecords')
        if (store.indexNames.contains('seq')) {
            const req = store.index('seq').openKeyCursor(null, 'prev')
            req.onsuccess = () => {
                const k = req.result?.key
                resolve(typeof k === 'number' && Number.isFinite(k) && k > 0 ? Math.floor(k) : 0)
            }
            req.onerror = () => reject(req.error)
            return
        }
        let maxSeq = 0
        store.openCursor().onsuccess = e => {
            const c = e.target.result
            if (!c) return resolve(maxSeq)
            const s = Number(c.value?.seq) || 0
            if (s > maxSeq) maxSeq = s
            c.continue()
        }
        tx.onerror = () => reject(tx.error)
    })
}

function readSingleStoreValue(db, storeName, key) {
    if (!db.objectStoreNames.contains(storeName)) return Promise.resolve(undefined)
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly')
        const req = tx.objectStore(storeName).get(key)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
}

/**
 * Ordered registry of schema migrations.
 * To add a future migration (e.g. v8 -> v9):
 *   1. Bump `CURRENT_DB_VERSION` to 9.
 *   2. Update `createCurrentSchema(db)` for fresh installs.
 *   3. Append `{ toVersion: 9, prepare?(oldDb), apply(db, tx, prepared), postApply?() }` here.
 */
const MIGRATIONS = [
    {
        toVersion: 6,
        async prepare(oldDb) {
            const storeNames = [
                'books',
                'bookFiles',
                'positions',
                'bookmarks',
                'devices',
                'syncPeers',
                'themes',
                'fonts',
                'fontBlobs',
                'deviceSettings',
                'syncRecords',
                'coverBlobs',
                'settings',
                'peerMeta',
            ]
            const entries = await Promise.all(storeNames.map(name => readAllStoreEntries(oldDb, name)))
            const snapshot = {}
            for (let i = 0; i < storeNames.length; i++) {
                snapshot[storeNames[i]] = entries[i]
            }
            return migrateLegacySnapshotToV6(snapshot)
        },
        apply(db, tx, prepared) {
            for (const name of Array.from(db.objectStoreNames)) {
                db.deleteObjectStore(name)
            }
            createCurrentSchema(db)
            if (!prepared) return
            for (const storeName of ['syncRecords', 'localBooks', 'peerMeta', 'bookFiles', 'coverBlobs', 'fontBlobs', 'settings']) {
                const map = prepared[storeName]
                if (!map) continue
                const store = tx.objectStore(storeName)
                for (const [k, v] of map) {
                    store.put(v, k)
                }
            }
        },
    },
    {
        toVersion: 7,
        async prepare(oldDb) {
            const entries = await readAllStoreEntries(oldDb, 'syncRecords')
            return migrateSyncRecordsV6ToV7(entries)
        },
        apply(db, tx, prepared) {
            const store = tx.objectStore('syncRecords')
            if (!store.indexNames.contains('bucket') && !store.indexNames.contains('bucketHash')) {
                store.createIndex('bucket', 'bucket', { unique: false })
            }
            if (!prepared) return
            for (const [k, v] of prepared) {
                store.put(v, k)
            }
        },
    },
    {
        toVersion: 8,
        async prepare(oldDb) {
            const [maxRecordSeq, storedSyncSeq, peerMetaEntries] = await Promise.all([
                readMaxSyncRecordSeq(oldDb),
                readSingleStoreValue(oldDb, 'settings', 'syncSeq'),
                readAllStoreEntries(oldDb, 'peerMeta'),
            ])
            let legacyPeerCacheJson = null
            try {
                if (typeof localStorage !== 'undefined') {
                    legacyPeerCacheJson = localStorage.getItem(LEGACY_PEER_CACHE_KEY)
                }
            } catch { /* ignore storage restrictions */ }
            return migrateV7ToV8({
                maxRecordSeq,
                storedSyncSeq: typeof storedSyncSeq === 'number' ? storedSyncSeq : 0,
                peerMetaEntries,
                legacyPeerCacheJson,
            })
        },
        apply(db, tx, prepared) {
            const syncStore = tx.objectStore('syncRecords')
            if (syncStore.indexNames.contains('bucket')) {
                syncStore.deleteIndex('bucket')
            }
            if (!syncStore.indexNames.contains('bucketHash')) {
                syncStore.createIndex('bucketHash', ['bucket', 'recHash'], { unique: false })
            }
            if (!prepared) return
            tx.objectStore('settings').put(prepared.syncSeq, 'syncSeq')
            const pmStore = tx.objectStore('peerMeta')
            for (const [pid, meta] of prepared.peerMeta) {
                pmStore.put(meta, pid)
            }
        },
        postApply() {
            try {
                if (typeof localStorage !== 'undefined') {
                    localStorage.removeItem(LEGACY_PEER_CACHE_KEY)
                }
            } catch { /* ignore storage restrictions */ }
        },
    },
]

function openRaw(version = undefined, onUpgrade = null) {
    return new Promise((resolve, reject) => {
        const req = version === undefined
            ? indexedDB.open(DB_NAME)
            : indexedDB.open(DB_NAME, version)
        if (onUpgrade) {
            req.onupgradeneeded = event => {
                onUpgrade(req.result, req.transaction, event.oldVersion)
            }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
        req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another open tab'))
    })
}

/**
 * Open `foliate-pwa-db`, automatically running any pending migrations in order
 * until it is at `CURRENT_DB_VERSION`.
 *
 * Fast path (already on `CURRENT_DB_VERSION`): single `indexedDB.open`, zero
 * migration overhead.
 */
export async function openAndMigrateDB() {
    let db = await openRaw()

    // Already on latest format -> fast path
    if (db.version === CURRENT_DB_VERSION && db.objectStoreNames.length > 0) {
        return db
    }

    if (db.version > CURRENT_DB_VERSION) {
        const found = db.version
        db.close()
        throw new Error(`Database version ${found} is newer than supported version ${CURRENT_DB_VERSION}`)
    }

    // Brand-new empty DB -> create fresh schema directly at CURRENT_DB_VERSION
    if (db.objectStoreNames.length === 0) {
        db.close()
        const freshDb = await openRaw(CURRENT_DB_VERSION, (upgradeDb, tx) => {
            createCurrentSchema(upgradeDb)
            tx.objectStore('settings').put(0, 'syncSeq')
        })
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.removeItem(LEGACY_PEER_CACHE_KEY)
            }
        } catch { /* ignore */ }
        return freshDb
    }

    // Existing older DB -> run each pending migration sequentially (async prepare, atomic apply)
    const pending = MIGRATIONS.filter(m => m.toVersion > db.version).sort((a, b) => a.toVersion - b.toVersion)
    for (const migration of pending) {
        const prepared = migration.prepare ? await migration.prepare(db) : null
        db.close()
        db = await openRaw(migration.toVersion, (upgradeDb, tx) => {
            migration.apply(upgradeDb, tx, prepared)
        })
        if (migration.postApply) migration.postApply()
    }

    return db
}
