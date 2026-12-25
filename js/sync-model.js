/**
 * Sync Protocol v9 — Unified LWW-KV CRDT data model, HLC clock, canonical JSON,
 * deterministic 64-bucket Merkle hashing, key codecs, and local position
 * recovery snapshots. Zero DOM dependencies so it is unit-testable.
 */

export const PROTOCOL_VERSION = 9
export const NUM_BUCKETS = 64
export const MAX_POSITION_HISTORY = 10

const TEXT_ENCODER = new TextEncoder()

export async function sha256Hex(bufferOrBytes) {
    const bytes = typeof bufferOrBytes === 'string'
        ? TEXT_ENCODER.encode(bufferOrBytes)
        : bufferOrBytes instanceof Uint8Array
            ? bufferOrBytes
            : new Uint8Array(bufferOrBytes)
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

export async function shortHash(str) {
    return (await sha256Hex(str)).slice(0, 16)
}

/**
 * Unicode code-point comparison matching Rust's UTF-8 `str::cmp`.
 */
export function cmpStr(a, b) {
    if (a === b) return 0
    const sa = String(a ?? '')
    const sb = String(b ?? '')
    const lenA = sa.length
    const lenB = sb.length
    let i = 0
    while (i < lenA && i < lenB) {
        const ca = sa.codePointAt(i)
        const cb = sb.codePointAt(i)
        if (ca !== cb) return ca < cb ? -1 : 1
        i += ca > 0xffff ? 2 : 1
    }
    return lenA < lenB ? -1 : lenA > lenB ? 1 : 0
}

/**
 * Deterministic canonical JSON identical to Rust's `canonical_json`:
 * - Object keys sorted by Unicode code point (`cmpStr`), `undefined` omitted
 * - `-0` normalized to `0`, non-finite numbers normalized to `null`
 * - Arrays preserve order
 */
export function canonicalJson(value) {
    if (value === null || value === undefined) return 'null'
    const t = typeof value
    if (t === 'boolean') return value ? 'true' : 'false'
    if (t === 'number') {
        if (!Number.isFinite(value)) return 'null'
        if (Object.is(value, -0)) return '0'
        return JSON.stringify(value)
    }
    if (t === 'string') return JSON.stringify(value)
    if (Array.isArray(value)) {
        return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
    }
    if (t === 'object') {
        const keys = Object.keys(value)
            .filter(k => value[k] !== undefined)
            .sort(cmpStr)
        return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
    }
    return 'null'
}

/**
 * Deterministic FNV-1a 32-bit bucket assignment on UTF-8 bytes (0..NUM_BUCKETS-1).
 * Identical in JS and Rust.
 */
export function bucketForKey(key) {
    const bytes = TEXT_ENCODER.encode(String(key || ''))
    let hash = 0x811c9dc5
    for (let i = 0; i < bytes.length; i++) {
        hash ^= bytes[i]
        hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash % NUM_BUCKETS
}

// -----------------------------------------------------------------------------
// HLC Clock
// -----------------------------------------------------------------------------

export function normalizeHlc(h) {
    return {
        wall: Number.isFinite(h?.wall) && h.wall > 0 ? Math.floor(h.wall) : 0,
        counter: Number.isFinite(h?.counter) && h.counter > 0 ? Math.floor(h.counter) : 0,
        node: typeof h?.node === 'string' ? h.node : '',
    }
}

export function hlcCompare(a, b) {
    const aw = a?.wall || 0
    const bw = b?.wall || 0
    if (aw !== bw) return aw - bw
    const ac = a?.counter || 0
    const bc = b?.counter || 0
    if (ac !== bc) return ac - bc
    const an = a?.node || ''
    const bn = b?.node || ''
    return cmpStr(an, bn)
}

export function hlcStr(h) {
    return `${h?.wall || 0}:${h?.counter || 0}:${h?.node || ''}`
}

export function hlcTick(prevHlc, nodeId, now = Date.now()) {
    const prevWall = prevHlc?.wall || 0
    if (now > prevWall) {
        return { wall: Math.floor(now), counter: 0, node: nodeId || '' }
    }
    return { wall: Math.floor(prevWall), counter: (prevHlc?.counter || 0) + 1, node: nodeId || '' }
}

/**
 * Produce an HLC strictly greater than every HLC in `hlcs`, even under mild
 * clock skew where another device's wall clock is ahead of `now`.
 */
export function hlcBumpAbove(hlcs, nodeId, now = Date.now()) {
    let maxHlc = null
    for (const h of hlcs) {
        if (h && hlcCompare(h, maxHlc) > 0) maxHlc = h
    }
    return hlcTick(maxHlc, nodeId, now)
}

// -----------------------------------------------------------------------------
// Unified LWW-KV Sync Record Primitive
// -----------------------------------------------------------------------------

export function normalizeSyncRecord(rec) {
    if (!rec?.key || typeof rec.key !== 'string') return null
    return {
        key: rec.key,
        hlc: normalizeHlc(rec.hlc),
        value: rec.value === undefined ? null : rec.value,
    }
}

/**
 * Universal, provably convergent CRDT merge for ANY synced record.
 * Commutative, associative, and idempotent across all keys and values:
 * higher HLC wins; equal HLC breaks ties deterministically via canonicalJson.
 */
export function mergeSyncRecord(local, remote) {
    const r = normalizeSyncRecord(remote)
    if (!r) return { record: local ? normalizeSyncRecord(local) : null, changed: false }
    if (!local) return { record: r, changed: true }
    const l = normalizeSyncRecord(local)
    if (!l) return { record: r, changed: true }

    const cmp = hlcCompare(r.hlc, l.hlc)
    if (cmp > 0) return { record: r, changed: true }
    if (cmp < 0) return { record: l, changed: false }

    const rJson = canonicalJson(r.value)
    const lJson = canonicalJson(l.value)
    if (cmpStr(rJson, lJson) > 0) {
        return { record: r, changed: true }
    }
    return { record: l, changed: false }
}

export function recordCanonicalStr(rec) {
    const n = normalizeSyncRecord(rec)
    if (!n) return ''
    return `${n.key}|${hlcStr(n.hlc)}|${canonicalJson(n.value)}`
}

export async function hashSyncRecord(rec) {
    return shortHash(recordCanonicalStr(rec))
}

export async function computeLocalFilesHash(hashes = []) {
    if (!hashes || hashes.length === 0) return ''
    const unique = [...new Set(hashes.filter(Boolean))].sort(cmpStr)
    if (!unique.length) return ''
    return shortHash(unique.join('\n'))
}

/**
 * Compute deterministic 64-bucket Merkle state hashes from all SyncRecords.
 * Identical in JS and Rust.
 */
export async function computeSyncStateHashes(records = []) {
    const byKey = new Map()
    for (const raw of records) {
        const n = normalizeSyncRecord(raw)
        if (!n) continue
        byKey.set(n.key, n)
    }

    const bucketEntries = Array.from({ length: NUM_BUCKETS }, () => [])
    const keyHashes = new Map()

    for (const [key, rec] of byKey.entries()) {
        const h = await hashSyncRecord(rec)
        keyHashes.set(key, h)
        bucketEntries[bucketForKey(key)].push([key, h])
    }

    const bucketHashes = new Array(NUM_BUCKETS)
    const buckets = new Array(NUM_BUCKETS)
    for (let i = 0; i < NUM_BUCKETS; i++) {
        const list = bucketEntries[i]
        list.sort((a, b) => cmpStr(a[0], b[0]))
        const map = {}
        for (const [k, h] of list) map[k] = h
        buckets[i] = map
        if (list.length === 0) {
            bucketHashes[i] = ''
        } else {
            bucketHashes[i] = await shortHash(list.map(([k, h]) => `${k}=${h}`).join('\n'))
        }
    }

    const rootHash = await shortHash(bucketHashes.join('|'))
    return { rootHash, bucketHashes, keyHashes, buckets }
}

// -----------------------------------------------------------------------------
// Key Schema Codecs & Value Normalizers
// -----------------------------------------------------------------------------

export const Keys = {
    devMember: deviceId => `dev:${deviceId}:member`,
    devProfile: deviceId => `dev:${deviceId}:profile`,
    devRelay: deviceId => `dev:${deviceId}:relay`,
    bookMeta: contentHash => `book:${contentHash}:meta`,
    bookCompleted: contentHash => `book:${contentHash}:completed`,
    bookCover: contentHash => `book:${contentHash}:cover`,
    bookDelete: contentHash => `book:${contentHash}:delete`,
    bookDelAck: (contentHash, deviceId) => `book:${contentHash}:delack:${deviceId}`,
    position: (contentHash, deviceId) => `pos:${contentHash}:${deviceId}`,
    bookmark: (contentHash, cfi) => `bm:${contentHash}:${cfi}`,
    theme: id => `theme:${id}`,
    font: id => `font:${id}`,
    settings: deviceId => `settings:${deviceId}`,
    groupConfig: () => 'group:config',
}

export function parseSyncKey(key) {
    if (typeof key !== 'string') return null
    if (key === 'group:config') return { kind: 'groupConfig' }
    if (key.startsWith('dev:')) {
        const rest = key.slice(4)
        const idx = rest.indexOf(':')
        if (idx <= 0) return null
        const deviceId = rest.slice(0, idx)
        const field = rest.slice(idx + 1)
        if (field === 'member' || field === 'profile' || field === 'relay') {
            return { kind: 'device', deviceId, field }
        }
        return null
    }
    if (key.startsWith('book:')) {
        const rest = key.slice(5)
        const idx = rest.indexOf(':')
        if (idx <= 0) return null
        const contentHash = rest.slice(0, idx)
        const tail = rest.slice(idx + 1)
        if (tail === 'meta' || tail === 'completed' || tail === 'cover' || tail === 'delete') {
            return { kind: 'book', contentHash, field: tail }
        }
        if (tail.startsWith('delack:')) {
            const deviceId = tail.slice(7)
            if (!deviceId) return null
            return { kind: 'bookDelAck', contentHash, deviceId }
        }
        return null
    }
    if (key.startsWith('pos:')) {
        const rest = key.slice(4)
        const idx = rest.indexOf(':')
        if (idx <= 0) return null
        const contentHash = rest.slice(0, idx)
        const deviceId = rest.slice(idx + 1)
        if (!deviceId) return null
        return { kind: 'position', contentHash, deviceId }
    }
    if (key.startsWith('bm:')) {
        const rest = key.slice(3)
        const idx = rest.indexOf(':')
        if (idx <= 0) return null
        const contentHash = rest.slice(0, idx)
        const cfi = rest.slice(idx + 1)
        if (!cfi) return null
        return { kind: 'bookmark', contentHash, cfi }
    }
    if (key.startsWith('theme:')) {
        const id = key.slice(6)
        return id ? { kind: 'theme', id } : null
    }
    if (key.startsWith('font:')) {
        const id = key.slice(5)
        return id ? { kind: 'font', id } : null
    }
    if (key.startsWith('settings:')) {
        const deviceId = key.slice(9)
        return deviceId ? { kind: 'settings', deviceId } : null
    }
    return null
}

// -----------------------------------------------------------------------------
// Domain Helpers (Devices, Delete State, Positions, Reader Settings)
// -----------------------------------------------------------------------------

export function isDeviceActive(device) {
    if (!device) return false
    if (typeof device.active === 'boolean') return device.active
    return (device.addedAt || 0) > (device.removedAt || 0)
}

export function normalizeDeleteState(ds) {
    if (!ds || (!ds.proposedAt && !ds.cancelledAt)) return null
    const proposedAt = ds.proposedAt || 0
    const ackedBy = proposedAt > 0
        ? [...new Set((ds.ackedBy || []).filter(Boolean))].sort(cmpStr)
        : []
    return {
        proposedBy: proposedAt > 0 ? (ds.proposedBy || '') : '',
        proposedAt,
        cancelledAt: ds.cancelledAt || 0,
        ackedBy,
    }
}

export function isBookGloballyDeleted(book) {
    const ds = book?.deleteState
    if (!ds) return false
    return (ds.proposedAt || 0) > 0 && ds.proposedAt > (ds.cancelledAt || 0)
}

export function deleteProposalKey(deleteState) {
    if (!deleteState?.proposedAt) return ''
    return `${deleteState.proposedBy || ''}:${deleteState.proposedAt}`
}

export function normalizeThemeValue(t) {
    const bg = t?.bg || '#f4ecd8'
    const fg = t?.fg || '#3b2f2f'
    const accent = t?.accent || '#2e7d32'
    const menuMuted = t?.menuMuted || '#6e5c4f'
    const okText = t?.okText || '#1b5e20'
    const errorText = t?.errorText || '#991b1b'
    return {
        name: t?.name || 'Custom',
        bg,
        fg,
        pageMuted: t?.pageMuted || '#6e5c4f',
        menuBg: t?.menuBg || bg || '#f8f2e2',
        menuFg: t?.menuFg || fg || '#3b2f2f',
        menuMuted,
        menuActive: t?.menuActive || '#eae1cc',
        accent,
        accentMenu: t?.accentMenu || accent,
        ok: t?.ok || '#dfe9cf',
        okText,
        error: t?.error || '#f5d5cf',
        errorText,
        syncConnected: t?.syncConnected || okText || '#2e9e4f',
        syncOnline: t?.syncOnline || menuMuted || '#b5a695',
        syncOffline: t?.syncOffline || errorText || '#e04f4f',
        deleted: Boolean(t?.deleted),
    }
}

export function normalizeFontValue(f) {
    return {
        name: f?.name || 'Custom Font',
        kind: f?.kind === 'css' ? 'css' : 'file',
        blobHash: f?.blobHash || '',
        blobSize: Number(f?.blobSize) || 0,
        deleted: Boolean(f?.deleted),
    }
}

export function normalizeBookMetaValue(b) {
    return {
        title: b?.title || 'Untitled',
        author: b?.author || '',
        fileName: b?.fileName || 'book.epub',
        fileSize: Number(b?.fileSize) || 0,
        mimeType: b?.mimeType || '',
        addedAt: Number(b?.addedAt) || 0,
    }
}

export function normalizePositionValue(p) {
    const frac = Number(p?.fraction) || 0
    return {
        cfi: p?.cfi || '',
        ...(p?.topLineCfi ? { topLineCfi: p.topLineCfi } : {}),
        fraction: Math.round(frac * 1e6) / 1e6,
        chapter: p?.chapter || '',
        locationLabel: p?.locationLabel || '',
        readAt: Number(p?.readAt) || 0,
    }
}

export function normalizeBookmarkValue(bm) {
    const frac = Number(bm?.fraction) || 0
    return {
        label: bm?.label || '',
        chapter: bm?.chapter || '',
        fraction: Math.round(frac * 1e6) / 1e6,
        createdAt: Number(bm?.createdAt) || 0,
        deleted: Boolean(bm?.deleted),
    }
}

export function normalizeGroupConfigValue(gc) {
    return {
        stunServers: typeof gc?.stunServers === 'string' ? gc.stunServers.trim() : '',
        gatewayUrl: typeof gc?.gatewayUrl === 'string' ? gc.gatewayUrl.trim() : '',
    }
}

const LOCAL_ONLY_SETTINGS_KEYS = new Set([
    'customThemes',
    'customFonts',
    'customDraft',
    'customFontDataUrl',
    'customFontCSS',
    'askPersistentStorage',
    '_fontsMigrated',
])

export function extractSyncableReaderSettings(settings) {
    const out = {}
    for (const [k, v] of Object.entries(settings || {})) {
        if (LOCAL_ONLY_SETTINGS_KEYS.has(k)) continue
        if (v !== undefined) out[k] = v
    }
    return out
}

// -----------------------------------------------------------------------------
// Active Reading Position Reconciliation (Local UI View)
// -----------------------------------------------------------------------------

export function getBestPosition(positions) {
    let best = null
    for (const p of positions || []) {
        if (!p?.cfi) continue
        if (!best || hlcCompare(p.hlc, best.hlc) > 0) best = p
    }
    return best
}

function pushPositionHistory(history, entry, maxHistory = MAX_POSITION_HISTORY) {
    if (maxHistory === 0) return []
    const list = Array.isArray(history) ? [...history] : []
    if (list.length > 0 && list[0].cfi === entry.cfi && list[0].replacedBy?.cfi === entry.replacedBy?.cfi) {
        list[0] = entry
    } else {
        list.unshift(entry)
    }
    if (maxHistory == null || !Number.isFinite(maxHistory)) return list
    return list.slice(0, Math.max(0, Math.floor(maxHistory)))
}

export function buildLocalNavigationUpdate(book, allPositionsForBook, {
    deviceId,
    cfi,
    topLineCfi = null,
    fraction = 0,
    chapter = '',
    locationLabel = '',
    atEnd = false,
    now = Date.now(),
}) {
    const hlcs = []
    if (book?.activeHlc) hlcs.push(book.activeHlc)
    for (const p of allPositionsForBook || []) {
        if (p?.hlc) hlcs.push(p.hlc)
    }
    const hlc = hlcBumpAbove(hlcs, deviceId, now)
    const contentHash = book.contentHash || book.id

    const position = {
        key: `${contentHash}:${deviceId}`,
        contentHash,
        deviceId,
        cfi,
        ...(topLineCfi ? { topLineCfi } : {}),
        fraction: Math.round((Number(fraction) || 0) * 1e6) / 1e6,
        chapter,
        locationLabel,
        readAt: now,
        hlc,
    }

    const bookPatch = {
        lastCfi: cfi,
        lastTopLineCfi: topLineCfi || null,
        progressFraction: position.fraction,
        lastChapter: chapter,
        locationLabel,
        lastOpenedAt: now,
        activeHlc: hlc,
        activeSource: {
            type: 'local',
            deviceId,
            updatedAt: now,
        },
    }
    if (atEnd && !book.completed) {
        bookPatch.completed = true
        bookPatch.completedHlc = hlcTick(book.completedHlc, deviceId, now)
    }
    return { position, bookPatch }
}

export function reconcileBookActivePosition(book, allPositionsForBook, {
    myDeviceId,
    now = Date.now(),
    maxPositionHistory = MAX_POSITION_HISTORY,
}) {
    const best = getBestPosition(allPositionsForBook)
    if (!best || best.deviceId === myDeviceId || hlcCompare(best.hlc, book.activeHlc) <= 0) {
        return { changed: false, positionChanged: false, bookPatch: null, displacedPosition: null, appliedFrom: null }
    }

    if (best.cfi && best.cfi !== book.lastCfi) {
        let displacedPosition = null
        let positionHistory = Array.isArray(book.positionHistory) ? book.positionHistory : []
        if (book.lastCfi && book.activeSource?.type !== 'synced') {
            const positionAt = book.activeSource?.updatedAt
                || book.activeHlc?.wall
                || book.lastOpenedAt
                || now
            displacedPosition = {
                cfi: book.lastCfi,
                ...(book.lastTopLineCfi ? { topLineCfi: book.lastTopLineCfi } : {}),
                fraction: book.progressFraction || 0,
                chapter: book.lastChapter || '',
                locationLabel: book.locationLabel || '',
                savedAt: positionAt,
                previousSource: book.activeSource || { type: 'local', deviceId: myDeviceId },
                replacedBy: {
                    deviceId: best.deviceId,
                    cfi: best.cfi,
                    fraction: best.fraction || 0,
                    chapter: best.chapter || '',
                    locationLabel: best.locationLabel || '',
                    readAt: best.readAt || now,
                },
            }
            positionHistory = pushPositionHistory(positionHistory, displacedPosition, maxPositionHistory)
        }

        const bookPatch = {
            lastCfi: best.cfi,
            lastTopLineCfi: best.topLineCfi || null,
            progressFraction: best.fraction || 0,
            lastChapter: best.chapter || '',
            locationLabel: best.locationLabel || '',
            lastOpenedAt: Math.max(book.lastOpenedAt || 0, best.readAt || now),
            activeHlc: best.hlc,
            activeSource: {
                type: 'synced',
                deviceId: best.deviceId,
                syncedAt: now,
                remoteUpdatedAt: best.readAt || now,
            },
            syncNoticeShownAt: 0,
            positionHistory,
        }
        return { changed: true, positionChanged: true, bookPatch, displacedPosition, appliedFrom: best }
    }

    return {
        changed: true,
        positionChanged: false,
        bookPatch: { activeHlc: best.hlc },
        displacedPosition: null,
        appliedFrom: null,
    }
}
