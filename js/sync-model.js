/**
 * Sync Protocol v10 — Unified LWW-KV CRDT data model, monotonic HLC clock,
 * canonical JSON, deterministic 64-bucket Merkle hashing, key codecs,
 * out-of-band causal stability GC + generation rollover, and local position
 * recovery snapshots. Zero DOM dependencies so it is unit-testable.
 */

export const PROTOCOL_VERSION = 18
export const NUM_BUCKETS = 64
export const MAX_POSITION_HISTORY = 100

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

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

export function hlcIsZero(h) {
    return !h || ((h.wall || 0) === 0 && (h.counter || 0) === 0 && !(h.node || ''))
}

export function hlcMax(a, b) {
    const na = normalizeHlc(a)
    const nb = normalizeHlc(b)
    return hlcCompare(na, nb) >= 0 ? na : nb
}

export function hlcMin(a, b) {
    const na = normalizeHlc(a)
    const nb = normalizeHlc(b)
    return hlcCompare(na, nb) <= 0 ? na : nb
}

/**
 * Tick a strictly monotonic per-node HLC above both `lastLocalHlc` and `keyHlc`.
 */
export function hlcTickMonotonic(lastLocalHlc, keyHlc, nodeId, now = Date.now()) {
    const base = hlcMax(lastLocalHlc, keyHlc)
    return hlcTick(hlcIsZero(base) ? null : base, nodeId, now)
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
 * Compute a single Merkle bucket hash from `[key, recHash]` pairs.
 * Pairs are sorted by Unicode code point (`cmpStr`) to match Rust UTF-8 order.
 */
export async function computeBucketHash(entries = []) {
    if (!entries || entries.length === 0) return ''
    const sorted = [...entries].sort((a, b) => cmpStr(a[0], b[0]))
    return shortHash(sorted.map(([k, h]) => `${k}=${h}`).join('\n'))
}

/**
 * Compute the Merkle root hash from the 64 bucket hashes.
 */
export async function computeRootHash(bucketHashes) {
    return shortHash((bucketHashes || []).join('|'))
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
        bucketHashes[i] = await computeBucketHash(list)
    }

    const rootHash = await computeRootHash(bucketHashes)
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

// -----------------------------------------------------------------------------
// Out-of-Band Causal Stability GC & Generation Rollover (Protocol v10)
// -----------------------------------------------------------------------------

export async function deriveInitialGroupId(activeDeviceIds = []) {
    const sorted = [...new Set((activeDeviceIds || []).filter(Boolean))].sort(cmpStr)
    if (!sorted.length) return ''
    return shortHash(`group-v10:${sorted[0]}`)
}

export function genCompare(a, b) {
    const ag = Number.isFinite(a?.gen) ? Math.floor(a.gen) : 0
    const bg = Number.isFinite(b?.gen) ? Math.floor(b.gen) : 0
    if (ag !== bg) return ag - bg
    return cmpStr(a?.genId || '', b?.genId || '')
}

export function normalizeHlcMap(raw) {
    const out = {}
    if (!raw || typeof raw !== 'object') return out
    for (const [k, v] of Object.entries(raw)) {
        if (!k) continue
        const n = normalizeHlc(v)
        if (!hlcIsZero(n)) {
            out[k] = n.node === k ? n : { wall: n.wall, counter: n.counter, node: k }
        }
    }
    return out
}

function encodeCompactHlc(h, baseWall = 0) {
    const wall = Number.isFinite(h?.wall) && h.wall > 0 ? Math.floor(h.wall) : 0
    const counter = Number.isFinite(h?.counter) && h.counter > 0 ? Math.floor(h.counter) : 0
    const delta = Math.max(0, wall - baseWall)
    if (counter === 0) return delta
    return [delta, counter]
}

function decodeCompactHlc(raw, origin, baseWall = 0) {
    if (!origin || raw === null || raw === undefined) return null
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw < 0) return null
        return { wall: baseWall + Math.floor(raw), counter: 0, node: origin }
    }
    if (Array.isArray(raw) && raw.length >= 2) {
        const delta = Number.isFinite(raw[0]) && raw[0] >= 0 ? Math.floor(raw[0]) : 0
        const counter = Number.isFinite(raw[1]) && raw[1] > 0 ? Math.floor(raw[1]) : 0
        return { wall: baseWall + delta, counter, node: origin }
    }
    return null
}

function hlcEqual(a, b) {
    if (!a && !b) return true
    if (!a || !b) return false
    return (a.wall || 0) === (b.wall || 0)
        && (a.counter || 0) === (b.counter || 0)
        && (a.node || '') === (b.node || '')
}

function isCompactGcState(raw) {
    return Boolean(
        raw && typeof raw === 'object'
        && (Array.isArray(raw.nodes) || Array.isArray(raw.floor) || Array.isArray(raw.seen) || typeof raw.base === 'number'),
    )
}

/**
 * Decode either the compact v12 wire/storage GcState (`nodes`/`base`/`floor`/`seen`)
 * or the legacy v10 verbose GcState (`seenMatrix`/`gcFloor`) into normalized
 * in-memory form.
 */
export function normalizeGcState(raw) {
    const groupId = typeof raw?.groupId === 'string' ? raw.groupId.trim() : ''
    const gen = Number.isFinite(raw?.gen) && raw.gen >= 1 ? Math.floor(raw.gen) : 1
    const genId = typeof raw?.genId === 'string' ? raw.genId : ''

    if (isCompactGcState(raw)) {
        const baseWall = Number.isFinite(raw.base) && raw.base > 0 ? Math.floor(raw.base) : 0
        const nodes = Array.isArray(raw.nodes)
            ? raw.nodes.map(id => (typeof id === 'string' ? id : ''))
            : []
        const gcFloor = {}
        if (Array.isArray(raw.floor)) {
            for (let i = 0; i < raw.floor.length && i < nodes.length; i++) {
                const origin = nodes[i]
                if (!origin) continue
                const hlc = decodeCompactHlc(raw.floor[i], origin, baseWall)
                if (hlc && !hlcIsZero(hlc)) gcFloor[origin] = hlc
            }
        }
        const seenMatrix = {}
        if (Array.isArray(raw.seen)) {
            for (const grp of raw.seen) {
                if (!grp || typeof grp !== 'object' || !Array.isArray(grp.d) || !grp.d.length) continue
                let row
                if (grp.a && typeof grp.a === 'object' && Object.keys(grp.a).length > 0) {
                    row = {}
                    for (const [idxStr, val] of Object.entries(grp.a)) {
                        const idx = Number(idxStr)
                        if (!Number.isInteger(idx) || idx < 0 || idx >= nodes.length) continue
                        const origin = nodes[idx]
                        const hlc = decodeCompactHlc(val, origin, baseWall)
                        if (hlc && !hlcIsZero(hlc)) row[origin] = hlc
                    }
                } else {
                    row = { ...gcFloor }
                    if (grp.m && typeof grp.m === 'object') {
                        for (const [idxStr, val] of Object.entries(grp.m)) {
                            const idx = Number(idxStr)
                            if (!Number.isInteger(idx) || idx < 0 || idx >= nodes.length) continue
                            const origin = nodes[idx]
                            if (!origin) continue
                            const hlc = decodeCompactHlc(val, origin, baseWall)
                            if (hlc && !hlcIsZero(hlc)) row[origin] = hlc
                            else delete row[origin]
                        }
                    }
                }
                if (Object.keys(row).length === 0) continue
                for (const devIdx of grp.d) {
                    if (!Number.isInteger(devIdx) || devIdx < 0 || devIdx >= nodes.length) continue
                    const devId = nodes[devIdx]
                    if (!devId) continue
                    seenMatrix[devId] = { ...row }
                }
            }
        }
        return { groupId, gen, genId, seenMatrix, gcFloor }
    }

    const seenMatrix = {}
    if (raw?.seenMatrix && typeof raw.seenMatrix === 'object') {
        for (const [devId, vec] of Object.entries(raw.seenMatrix)) {
            if (!devId) continue
            const normVec = normalizeHlcMap(vec)
            if (Object.keys(normVec).length > 0) seenMatrix[devId] = normVec
        }
    }
    const gcFloor = normalizeHlcMap(raw?.gcFloor)
    return { groupId, gen, genId, seenMatrix, gcFloor }
}

/**
 * Losslessly encode a GcState into the compact v12 wire/storage representation:
 * - Deduplicates all 64-char node/origin IDs into a single sorted `nodes` palette
 * - Stores `base` = min(wall) across all entries and encodes every HLC wall as
 *   `wall - base` (`delta` when counter === 0, `[delta, counter]` when counter > 0,
 *   `null` for absent)
 * - Stores `gcFloor` once as a trimmed positional array `floor`
 * - Stores `seenMatrix` rows grouped by identical vectors, encoded as minimal
 *   floor-relative diffs (`m`, with `null` for absent) or absolute sparse maps (`a`)
 *   when smaller (e.g. brand-new devices). Rows equal to `floor` omit both `m` and `a`.
 */
export function encodeGcState(gcStateRaw) {
    const state = normalizeGcState(gcStateRaw)
    const nodeSet = new Set()
    let minWall = Infinity
    for (const [origin, h] of Object.entries(state.gcFloor)) {
        nodeSet.add(origin)
        if (!hlcIsZero(h) && h.wall < minWall) minWall = h.wall
    }
    for (const [devId, row] of Object.entries(state.seenMatrix)) {
        nodeSet.add(devId)
        for (const [origin, h] of Object.entries(row)) {
            nodeSet.add(origin)
            if (!hlcIsZero(h) && h.wall < minWall) minWall = h.wall
        }
    }
    const baseWall = Number.isFinite(minWall) && minWall > 0 ? Math.floor(minWall) : 0
    const nodes = [...nodeSet].sort(cmpStr)

    const floor = []
    let lastFloorIdx = -1
    for (let i = 0; i < nodes.length; i++) {
        const h = state.gcFloor[nodes[i]]
        if (h && !hlcIsZero(h)) {
            floor.push(encodeCompactHlc(h, baseWall))
            lastFloorIdx = i
        } else {
            floor.push(null)
        }
    }
    floor.length = lastFloorIdx + 1

    const groups = []
    const groupByKey = new Map()
    for (let devIdx = 0; devIdx < nodes.length; devIdx++) {
        const devId = nodes[devIdx]
        const row = state.seenMatrix[devId]
        if (!row) continue

        const diffEntries = []
        const absEntries = []
        for (let originIdx = 0; originIdx < nodes.length; originIdx++) {
            const origin = nodes[originIdx]
            const fHlc = state.gcFloor[origin] || null
            const sHlc = row[origin] || null
            if (sHlc && !hlcIsZero(sHlc)) {
                absEntries.push([originIdx, encodeCompactHlc(sHlc, baseWall)])
            }
            if (!hlcEqual(sHlc, fHlc)) {
                diffEntries.push([originIdx, sHlc ? encodeCompactHlc(sHlc, baseWall) : null])
            }
        }
        if (absEntries.length === 0) continue

        let mode = 'diff'
        let entries = diffEntries
        if (diffEntries.length === 0) {
            mode = 'floor'
            entries = []
        } else if (absEntries.length < diffEntries.length) {
            mode = 'abs'
            entries = absEntries
        }

        const key = `${mode}:${entries.map(([i, v]) => `${i}=${v === null ? 'null' : Array.isArray(v) ? `${v[0]},${v[1]}` : v}`).join(';')}`
        let grp = groupByKey.get(key)
        if (!grp) {
            grp = { d: [devIdx] }
            if (mode === 'diff') {
                const m = {}
                for (const [i, v] of entries) m[String(i)] = v
                grp.m = m
            } else if (mode === 'abs') {
                const a = {}
                for (const [i, v] of entries) a[String(i)] = v
                grp.a = a
            }
            groupByKey.set(key, grp)
            groups.push(grp)
        } else {
            grp.d.push(devIdx)
        }
    }

    const out = {
        groupId: state.groupId,
        gen: state.gen,
    }
    if (state.genId) out.genId = state.genId
    if (nodes.length > 0) out.nodes = nodes
    if (baseWall > 0) out.base = baseWall
    if (floor.length > 0) out.floor = floor
    if (groups.length > 0) out.seen = groups
    return out
}

/**
 * Partition a normalized GcState into:
 * - `frozenFloor`: origins in `gcFloor` with no row in `seenMatrix` (retired/historical
 *   origins like removed devices or `'local'`) where every row in `seenMatrix` already
 *   equals `gcFloor[origin]`. These never change during normal edits and are hashed into
 *   `gc.id` instead of being sent on every `SYNC_HELLO`.
 * - `dynNodes`: sorted remaining node/origin IDs whose timestamps travel inline in `gc`.
 */
function splitFrozenGcOrigins(state) {
    const seenEntries = Object.entries(state.seenMatrix)
    const frozenFloor = {}
    if (seenEntries.length > 0) {
        for (const [origin, fHlc] of Object.entries(state.gcFloor)) {
            if (!origin || hlcIsZero(fHlc)) continue
            if (state.seenMatrix[origin]) continue
            let allMatch = true
            for (const [, row] of seenEntries) {
                if (!hlcEqual(row[origin] || null, fHlc)) {
                    allMatch = false
                    break
                }
            }
            if (allMatch) frozenFloor[origin] = fHlc
        }
    }

    const dynSet = new Set()
    for (const origin of Object.keys(state.gcFloor)) {
        if (!frozenFloor[origin]) dynSet.add(origin)
    }
    for (const [devId, row] of seenEntries) {
        dynSet.add(devId)
        for (const origin of Object.keys(row)) {
            if (!frozenFloor[origin]) dynSet.add(origin)
        }
    }
    const dynNodes = [...dynSet].sort(cmpStr)
    return { frozenFloor, dynNodes }
}

function encodeMatrixForNodes(state, nodes, frozenCount = 0) {
    let minWall = Infinity
    for (const origin of nodes) {
        const f = state.gcFloor[origin]
        if (f && !hlcIsZero(f) && f.wall < minWall) minWall = f.wall
    }
    for (const devId of nodes) {
        const row = state.seenMatrix[devId]
        if (!row) continue
        for (const origin of nodes) {
            const s = row[origin]
            if (s && !hlcIsZero(s) && s.wall < minWall) minWall = s.wall
        }
    }
    const baseWall = Number.isFinite(minWall) && minWall > 0 ? Math.floor(minWall) : 0

    const floor = []
    let lastFloorIdx = -1
    for (let i = 0; i < nodes.length; i++) {
        const h = state.gcFloor[nodes[i]]
        if (h && !hlcIsZero(h)) {
            floor.push(encodeCompactHlc(h, baseWall))
            lastFloorIdx = i
        } else {
            floor.push(null)
        }
    }
    floor.length = lastFloorIdx + 1

    const groups = []
    const groupByKey = new Map()
    for (let devIdx = 0; devIdx < nodes.length; devIdx++) {
        const devId = nodes[devIdx]
        const row = state.seenMatrix[devId]
        if (!row) continue

        const diffEntries = []
        const absEntries = []
        for (let originIdx = 0; originIdx < nodes.length; originIdx++) {
            const origin = nodes[originIdx]
            const fHlc = state.gcFloor[origin] || null
            const sHlc = row[origin] || null
            if (sHlc && !hlcIsZero(sHlc)) {
                absEntries.push([originIdx, encodeCompactHlc(sHlc, baseWall)])
            }
            if (!hlcEqual(sHlc, fHlc)) {
                diffEntries.push([originIdx, sHlc ? encodeCompactHlc(sHlc, baseWall) : null])
            }
        }
        if (absEntries.length === 0 && frozenCount === 0) continue

        let mode = 'diff'
        let entries = diffEntries
        if (diffEntries.length === 0) {
            mode = 'floor'
            entries = []
        } else if (absEntries.length < diffEntries.length) {
            mode = 'abs'
            entries = absEntries
        }

        const key = `${mode}:${entries.map(([i, v]) => `${i}=${v === null ? 'null' : Array.isArray(v) ? `${v[0]},${v[1]}` : v}`).join(';')}`
        let grp = groupByKey.get(key)
        if (!grp) {
            grp = { d: [devIdx] }
            if (mode === 'diff') {
                const m = {}
                for (const [i, v] of entries) m[String(i)] = v
                grp.m = m
            } else if (mode === 'abs') {
                const a = {}
                for (const [i, v] of entries) a[String(i)] = v
                grp.a = a
            }
            groupByKey.set(key, grp)
            groups.push(grp)
        } else {
            grp.d.push(devIdx)
        }
    }

    return { baseWall, floor, groups }
}

/**
 * Extract only the dynamic timestamp/matrix fields (`base`, `floor`, `seen`)
 * for non-frozen origins for inline inclusion in `SYNC_HELLO` / `SYNC_HELLO_ACK`.
 * Indices refer to the sorted `dynNodes` palette identified by `computeGcStateHash`.
 */
export function encodeGcData(gcStateRaw) {
    const state = normalizeGcState(gcStateRaw)
    const { frozenFloor, dynNodes } = splitFrozenGcOrigins(state)
    const { baseWall, floor, groups } = encodeMatrixForNodes(
        state,
        dynNodes,
        Object.keys(frozenFloor).length,
    )
    const data = {}
    if (baseWall > 0) data.base = baseWall
    if (floor.length > 0) data.floor = floor
    if (groups.length > 0) data.seen = groups
    return data
}

/**
 * Reconstruct a peer's full `GcState` from its inline `gc` (`{ base, floor, seen }`)
 * using our local `{ groupId, gen, genId, dynNodes, frozenFloor }` once `gc.id` matches.
 */
export function decodeGcDataWithMeta(gcData, localGcRaw) {
    const local = normalizeGcState(localGcRaw)
    const { frozenFloor, dynNodes } = splitFrozenGcOrigins(local)
    const combined = {
        groupId: local.groupId,
        gen: local.gen,
    }
    if (local.genId) combined.genId = local.genId
    if (dynNodes.length > 0) combined.nodes = dynNodes
    if (gcData && typeof gcData === 'object') {
        if (typeof gcData.base === 'number' && gcData.base > 0) combined.base = gcData.base
        if (Array.isArray(gcData.floor) && gcData.floor.length > 0) combined.floor = gcData.floor
        if (Array.isArray(gcData.seen) && gcData.seen.length > 0) combined.seen = gcData.seen
    }

    const decodedDyn = normalizeGcState(combined)
    const frozenEntries = Object.entries(frozenFloor)
    if (frozenEntries.length === 0) return decodedDyn

    const gcFloor = { ...frozenFloor, ...decodedDyn.gcFloor }
    const seenMatrix = {}
    // Handle rows that had dynamic entries OR rows whose only entries were frozen
    const seenList = Array.isArray(gcData?.seen) ? gcData.seen : []
    for (const grp of seenList) {
        if (!grp || typeof grp !== 'object' || !Array.isArray(grp.d)) continue
        for (const devIdx of grp.d) {
            if (!Number.isInteger(devIdx) || devIdx < 0 || devIdx >= dynNodes.length) continue
            const devId = dynNodes[devIdx]
            if (!devId) continue
            seenMatrix[devId] = { ...frozenFloor, ...(decodedDyn.seenMatrix[devId] || {}) }
        }
    }
    return {
        groupId: decodedDyn.groupId,
        gen: decodedDyn.gen,
        genId: decodedDyn.genId,
        seenMatrix,
        gcFloor,
    }
}

/**
 * Deterministic 16-char hash of the static GC header
 * (`{ groupId, gen, genId, nodes: dynNodes, frozen: frozenFloor }`),
 * identical in JS and Rust. Sent as `gc.id` in `SYNC_HELLO` / `SYNC_HELLO_ACK`:
 * retired/converged origins stay frozen inside `gc.id` (zero bytes on wire), while
 * active origins travel inline in `gc.{base,floor,seen}` in 1 RTT.
 */
export async function computeGcStateHash(gcStateRaw) {
    const state = normalizeGcState(gcStateRaw)
    const { frozenFloor, dynNodes } = splitFrozenGcOrigins(state)
    const meta = {
        groupId: state.groupId,
        gen: state.gen,
    }
    if (state.genId) meta.genId = state.genId
    if (dynNodes.length > 0) meta.nodes = dynNodes
    const frozenKeys = Object.keys(frozenFloor).sort(cmpStr)
    if (frozenKeys.length > 0) {
        const frozen = {}
        for (const k of frozenKeys) frozen[k] = encodeCompactHlc(frozenFloor[k], 0)
        meta.frozen = frozen
    }
    return shortHash(canonicalJson(meta))
}

/**
 * Remove `seenMatrix` rows belonging to explicitly retired devices (`active === false`).
 * `gcFloor` columns are untouched so anti-resurrection continues to protect records
 * authored by retired devices until the next generation rollover.
 */
export function pruneRetiredSeenRows(gcStateRaw, retiredDeviceIds = [], selfDeviceId = '') {
    const state = normalizeGcState(gcStateRaw)
    if (!retiredDeviceIds || !retiredDeviceIds.length) return { state, changed: false }
    let changed = false
    let nextSeen = null
    for (const devId of retiredDeviceIds) {
        if (!devId || devId === selfDeviceId) continue
        if (state.seenMatrix[devId]) {
            if (!nextSeen) nextSeen = { ...state.seenMatrix }
            delete nextSeen[devId]
            changed = true
        }
    }
    return changed
        ? { state: { ...state, seenMatrix: nextSeen }, changed: true }
        : { state, changed: false }
}

export function mergeGcStateSameGen(localRaw, remoteRaw, selfDeviceId = '') {
    const local = normalizeGcState(localRaw)
    const remote = normalizeGcState(remoteRaw)
    if (!local.groupId || local.groupId !== remote.groupId || genCompare(local, remote) !== 0) {
        return { state: local, changed: false }
    }
    let changed = false
    const gcFloor = { ...local.gcFloor }
    for (const [origin, rHlc] of Object.entries(remote.gcFloor)) {
        const prev = gcFloor[origin]
        if (!prev || hlcCompare(rHlc, prev) > 0) {
            gcFloor[origin] = rHlc
            changed = true
        }
    }
    const seenMatrix = {}
    for (const [devId, vec] of Object.entries(local.seenMatrix)) {
        seenMatrix[devId] = { ...vec }
    }
    for (const [devId, rVec] of Object.entries(remote.seenMatrix)) {
        if (devId === selfDeviceId) continue
        const target = seenMatrix[devId] ? { ...seenMatrix[devId] } : {}
        let devChanged = false
        for (const [origin, rHlc] of Object.entries(rVec)) {
            const prev = target[origin]
            if (!prev || hlcCompare(rHlc, prev) > 0) {
                target[origin] = rHlc
                devChanged = true
            }
        }
        if (devChanged) {
            seenMatrix[devId] = target
            changed = true
        }
    }
    return {
        state: { ...local, seenMatrix, gcFloor },
        changed,
    }
}

/**
 * Record that `selfDeviceId` authored `hlc` locally.
 */
export function recordSelfLocalWrite(gcStateRaw, selfDeviceId, hlc) {
    const state = normalizeGcState(gcStateRaw)
    const norm = normalizeHlc(hlc)
    if (!selfDeviceId || !norm.node || hlcIsZero(norm)) {
        return { state, changed: false }
    }
    const prevRow = state.seenMatrix[selfDeviceId] || {}
    const prev = prevRow[norm.node]
    if (prev && hlcCompare(norm, prev) <= 0) {
        return { state, changed: false }
    }
    return {
        state: {
            ...state,
            seenMatrix: {
                ...state.seenMatrix,
                [selfDeviceId]: { ...prevRow, [norm.node]: norm },
            },
        },
        changed: true,
    }
}

/**
 * Advance `selfDeviceId`'s seen vector after full Merkle data convergence
 * (`localRootHash === remoteRootHash`) at the same `(groupId, gen, genId)`.
 */
export function advanceSelfSeenFromPeer(gcStateRaw, selfDeviceId, peerId, remoteGcRaw) {
    const state = normalizeGcState(gcStateRaw)
    const remote = normalizeGcState(remoteGcRaw)
    if (!selfDeviceId || !peerId || !state.groupId || state.groupId !== remote.groupId || genCompare(state, remote) !== 0) {
        return { state, changed: false }
    }
    const peerRow = remote.seenMatrix[peerId]
    if (!peerRow) return { state, changed: false }

    let changed = false
    const selfRow = { ...(state.seenMatrix[selfDeviceId] || {}) }
    for (const [origin, rHlc] of Object.entries(peerRow)) {
        const prev = selfRow[origin]
        if (!prev || hlcCompare(rHlc, prev) > 0) {
            selfRow[origin] = rHlc
            changed = true
        }
    }
    if (!changed) return { state, changed: false }
    return {
        state: {
            ...state,
            seenMatrix: {
                ...state.seenMatrix,
                [selfDeviceId]: selfRow,
            },
        },
        changed: true,
    }
}

export function computeStableVector(gcStateRaw, activeDeviceIds = []) {
    const state = normalizeGcState(gcStateRaw)
    const active = [...new Set((activeDeviceIds || []).filter(Boolean))]
    if (!active.length) return {}
    const firstRow = state.seenMatrix[active[0]]
    if (!firstRow) return {}

    const stable = {}
    for (const [origin, firstHlc] of Object.entries(firstRow)) {
        let minHlc = firstHlc
        let allHave = true
        for (let i = 1; i < active.length; i++) {
            const h = state.seenMatrix[active[i]]?.[origin]
            if (!h || hlcIsZero(h)) {
                allHave = false
                break
            }
            if (hlcCompare(h, minHlc) < 0) minHlc = h
        }
        if (allHave && !hlcIsZero(minHlc)) {
            stable[origin] = minHlc
        }
    }
    return stable
}

export function advanceGcFloor(gcStateRaw, activeDeviceIds = []) {
    const state = normalizeGcState(gcStateRaw)
    const stable = computeStableVector(state, activeDeviceIds)
    let changed = false
    const gcFloor = { ...state.gcFloor }
    for (const [origin, sHlc] of Object.entries(stable)) {
        const prev = gcFloor[origin]
        if (!prev || hlcCompare(sHlc, prev) > 0) {
            gcFloor[origin] = sHlc
            changed = true
        }
    }
    return {
        state: changed ? { ...state, gcFloor } : state,
        stable,
        changed,
    }
}

export function computeCompactedFloor(gcStateRaw, deviceId) {
    const state = normalizeGcState(gcStateRaw)
    const seenRow = state.seenMatrix[deviceId]
    if (!seenRow) return {}
    const out = {}
    for (const [origin, floorHlc] of Object.entries(state.gcFloor)) {
        const seenHlc = seenRow[origin]
        if (seenHlc && !hlcIsZero(seenHlc)) {
            out[origin] = hlcMin(floorHlc, seenHlc)
        }
    }
    return out
}

export function isHlcAtOrBelowFloor(hlc, floorMap) {
    const origin = hlc?.node || ''
    if (!origin || !floorMap) return false
    const floor = floorMap[origin]
    if (!floor || hlcIsZero(floor)) return false
    return hlcCompare(hlc, floor) <= 0
}

export function isPurgeableTombstone(rec) {
    if (!rec?.key || !rec?.value) return false
    const p = parseSyncKey(rec.key)
    if (!p) return false
    if (p.kind === 'bookmark' || p.kind === 'position' || p.kind === 'theme' || p.kind === 'font') {
        return Boolean(rec.value.deleted)
    }
    if (p.kind === 'book' && p.field === 'delete') {
        return Boolean(rec.value.purged)
    }
    return false
}

export function bookContentHashFromKey(key) {
    const p = parseSyncKey(key)
    if (!p) return null
    if (p.kind === 'book' || p.kind === 'bookDelAck' || p.kind === 'position' || p.kind === 'bookmark') {
        return p.contentHash
    }
    return null
}

export function isBookAuxiliaryKey(key, contentHash) {
    const p = parseSyncKey(key)
    if (!p) return false
    if (p.kind === 'book') {
        return p.contentHash === contentHash && p.field !== 'delete'
    }
    if (p.kind === 'bookDelAck' || p.kind === 'position' || p.kind === 'bookmark') {
        return p.contentHash === contentHash
    }
    return false
}

export function isBlockedByPurgedBook(rec, purgedDeleteRec) {
    if (!rec?.key || !purgedDeleteRec?.value?.purged) return false
    const delParsed = parseSyncKey(purgedDeleteRec.key)
    if (!delParsed || delParsed.kind !== 'book' || delParsed.field !== 'delete') return false
    if (!isBookAuxiliaryKey(rec.key, delParsed.contentHash)) return false
    return hlcCompare(rec.hlc, purgedDeleteRec.hlc) <= 0
}

/**
 * Step 1 of 2-step book purge: identify globally deleted books whose delete
 * record and active devices' delack records are all causally stable.
 */
export function findBooksReadyForPurgeStep1(records = [], activeDeviceIds = [], stableVector = {}) {
    const active = [...new Set((activeDeviceIds || []).filter(Boolean))]
    if (!active.length) return []

    const byKey = new Map()
    for (const r of records) {
        if (r?.key) byKey.set(r.key, r)
    }

    const ready = []
    for (const rec of byKey.values()) {
        const p = parseSyncKey(rec.key)
        if (!p || p.kind !== 'book' || p.field !== 'delete') continue
        const val = rec.value || {}
        if (val.purged) continue
        const proposedAt = Number(val.proposedAt) || 0
        const cancelledAt = Number(val.cancelledAt) || 0
        if (proposedAt <= 0 || proposedAt <= cancelledAt) continue
        if (!isHlcAtOrBelowFloor(rec.hlc, stableVector)) continue

        const proposedBy = val.proposedBy || ''
        const pKey = `${proposedBy}:${proposedAt}`
        let allAckedStable = true
        for (const devId of active) {
            const ackRec = byKey.get(Keys.bookDelAck(p.contentHash, devId))
            const ackOk = Boolean(
                ackRec?.value?.acked
                && ackRec.value.proposalKey === pKey
                && isHlcAtOrBelowFloor(ackRec.hlc, stableVector),
            )
            if (!ackOk && devId !== proposedBy) {
                allAckedStable = false
                break
            }
        }
        if (allAckedStable) {
            ready.push({ contentHash: p.contentHash, deleteRecord: rec })
        }
    }
    return ready
}

/**
 * Compute all record keys that can be deleted right now under `gcFloor`:
 * 1. Auxiliary keys of any book whose `book:<ch>:delete` has `purged: true`
 *    (with auxiliary `hlc <= deleteRec.hlc`).
 * 2. Any single-key purgeable tombstone (`deleted: true` or `purged: true`)
 *    whose `hlc <= gcFloor[hlc.node]`.
 */
export function computeCompactionDeletes(records = [], gcFloor = {}) {
    const purgedBooks = new Map()
    for (const r of records) {
        if (!r?.key) continue
        const p = parseSyncKey(r.key)
        if (p?.kind === 'book' && p.field === 'delete' && r.value?.purged) {
            purgedBooks.set(p.contentHash, r)
        }
    }

    const toDelete = []
    for (const r of records) {
        if (!r?.key) continue
        const ch = bookContentHashFromKey(r.key)
        if (ch && purgedBooks.has(ch)) {
            const delRec = purgedBooks.get(ch)
            if (isBookAuxiliaryKey(r.key, ch) && hlcCompare(r.hlc, delRec.hlc) <= 0) {
                toDelete.push(r.key)
                continue
            }
        }
        if (isPurgeableTombstone(r) && isHlcAtOrBelowFloor(r.hlc, gcFloor)) {
            toDelete.push(r.key)
        }
    }
    return toDelete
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
        ...(p?.deleted ? { deleted: true } : {}),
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
    'askPersistentStorage',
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

export function pushPositionHistory(history, entry, maxHistory = MAX_POSITION_HISTORY) {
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

// -----------------------------------------------------------------------------
// Binary Font Bundle (`ERFB` v1) & Binary Media Helpers (Protocol v18)
// -----------------------------------------------------------------------------

export const FONT_BUNDLE_MIME = 'application/x-erfb'
const ERFB_MAGIC = [0x45, 0x52, 0x46, 0x42] // "ERFB"
const ERFB_VERSION = 1

export function detectFontMime(bytes) {
    if (!bytes || bytes.length < 4) return 'application/octet-stream'
    const b0 = bytes[0], b1 = bytes[1], b2 = bytes[2], b3 = bytes[3]
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x32) return 'font/woff2' // wOF2
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x46) return 'font/woff'  // wOFF
    if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) return 'font/otf'   // OTTO
    if ((b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00)
        || (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) // true
        || (b0 === 0x74 && b1 === 0x74 && b2 === 0x63 && b3 === 0x66)) { // ttcf
        return 'font/ttf'
    }
    return 'application/octet-stream'
}

export function decodeDataUrlToBytes(dataUrl) {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null
    const commaIdx = dataUrl.indexOf(',')
    if (commaIdx === -1) return null
    const header = dataUrl.slice(5, commaIdx)
    const isBase64 = header.endsWith(';base64')
    const rawMime = (isBase64 ? header.slice(0, -7) : header).split(';')[0].trim()
    const mimeType = rawMime || 'application/octet-stream'
    const data = dataUrl.slice(commaIdx + 1)
    try {
        let bytes
        if (isBase64) {
            const binary = atob(data)
            bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        } else {
            bytes = TEXT_ENCODER.encode(decodeURIComponent(data))
        }
        return { bytes, mimeType }
    } catch {
        return null
    }
}

export function isFontBundleBytes(bytes) {
    if (!bytes || bytes.length < 12) return false
    return bytes[0] === ERFB_MAGIC[0]
        && bytes[1] === ERFB_MAGIC[1]
        && bytes[2] === ERFB_MAGIC[2]
        && bytes[3] === ERFB_MAGIC[3]
        && bytes[4] === ERFB_VERSION
}

/**
 * Pack a CSS font-face stylesheet and its raw binary font assets into an
 * `ERFB` v1 binary bundle (zero Base64 overhead).
 * Layout:
 *   [0..4]   "ERFB"
 *   [4]      version = 1
 *   [5]      reserved = 0
 *   [6..8]   uint16 BE assetCount
 *   [8..12]  uint32 BE cssLen
 *   [12..]   UTF-8 CSS with `__ERFB_<idx>__` URL placeholders
 *   repeat assetCount:
 *     uint16 BE mimeLen, UTF-8 mime, uint32 BE dataLen, raw asset bytes
 */
export function packFontBundle(cssText, assets = []) {
    const cssBytes = TEXT_ENCODER.encode(String(cssText || ''))
    const encodedAssets = assets.map(a => {
        const raw = a.bytes instanceof Uint8Array ? a.bytes : new Uint8Array(a.bytes)
        const mime = a.mimeType || detectFontMime(raw)
        const mimeBytes = TEXT_ENCODER.encode(mime)
        return { mimeBytes, raw }
    })
    let totalLen = 12 + cssBytes.byteLength
    for (const a of encodedAssets) {
        totalLen += 2 + a.mimeBytes.byteLength + 4 + a.raw.byteLength
    }
    const out = new Uint8Array(totalLen)
    const view = new DataView(out.buffer)
    out.set(ERFB_MAGIC, 0)
    out[4] = ERFB_VERSION
    out[5] = 0
    view.setUint16(6, encodedAssets.length, false)
    view.setUint32(8, cssBytes.byteLength, false)
    let pos = 12
    out.set(cssBytes, pos)
    pos += cssBytes.byteLength
    for (const a of encodedAssets) {
        view.setUint16(pos, a.mimeBytes.byteLength, false)
        pos += 2
        out.set(a.mimeBytes, pos)
        pos += a.mimeBytes.byteLength
        view.setUint32(pos, a.raw.byteLength, false)
        pos += 4
        out.set(a.raw, pos)
        pos += a.raw.byteLength
    }
    return out
}

export function unpackFontBundle(bufferOrBytes) {
    const bytes = bufferOrBytes instanceof Uint8Array ? bufferOrBytes : new Uint8Array(bufferOrBytes)
    if (!isFontBundleBytes(bytes)) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const assetCount = view.getUint16(6, false)
    const cssLen = view.getUint32(8, false)
    let pos = 12
    if (pos + cssLen > bytes.byteLength) return null
    const css = TEXT_DECODER.decode(bytes.subarray(pos, pos + cssLen))
    pos += cssLen
    const assets = []
    for (let i = 0; i < assetCount; i++) {
        if (pos + 2 > bytes.byteLength) return null
        const mimeLen = view.getUint16(pos, false)
        pos += 2
        if (pos + mimeLen + 4 > bytes.byteLength) return null
        const mimeType = TEXT_DECODER.decode(bytes.subarray(pos, pos + mimeLen))
        pos += mimeLen
        const dataLen = view.getUint32(pos, false)
        pos += 4
        if (pos + dataLen > bytes.byteLength) return null
        const assetBytes = bytes.subarray(pos, pos + dataLen)
        pos += dataLen
        assets.push({ mimeType, bytes: assetBytes })
    }
    return { css, assets }
}

/**
 * Convert legacy CSS containing inline `url(data:...)` font assets into a
 * zero-Base64 `ERFB` v1 binary bundle.
 */
export function packLegacyCssWithDataUrls(cssText) {
    const assets = []
    const seen = new Map()
    const rewritten = String(cssText || '').replace(
        /url\(\s*(['"]?)(data:[^)'"]+)\1\s*\)/g,
        (match, _quote, dataUrl) => {
            let idx = seen.get(dataUrl)
            if (idx === undefined) {
                const decoded = decodeDataUrlToBytes(dataUrl)
                if (!decoded || decoded.bytes.byteLength === 0) return match
                const mimeType = (decoded.mimeType && decoded.mimeType !== 'application/octet-stream')
                    ? decoded.mimeType
                    : detectFontMime(decoded.bytes)
                idx = assets.length
                assets.push({ bytes: decoded.bytes, mimeType })
                seen.set(dataUrl, idx)
            }
            return `url("__ERFB_${idx}__")`
        },
    )
    return { bytes: packFontBundle(rewritten, assets), assetCount: assets.length }
}
