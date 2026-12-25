/**
 * Sync Protocol v2 pure data model, HLC clock, normalized CRDT merge rules,
 * deterministic collection/per-book hashing, and bounded pre-sync position
 * recovery snapshots. Zero DOM dependencies so it is unit-testable.
 */

export const PROTOCOL_VERSION = 8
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

export function cmpStr(a, b) {
    if (a === b) return 0
    const lenA = a.length
    const lenB = b.length
    let i = 0
    while (i < lenA && i < lenB) {
        const ca = a.codePointAt(i)
        const cb = b.codePointAt(i)
        if (ca !== cb) return ca < cb ? -1 : 1
        i += ca > 0xffff ? 2 : 1
    }
    return lenA < lenB ? -1 : lenA > lenB ? 1 : 0
}

// -----------------------------------------------------------------------------
// HLC Clock
// -----------------------------------------------------------------------------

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
        return { wall: now, counter: 0, node: nodeId }
    }
    return { wall: prevWall, counter: (prevHlc?.counter || 0) + 1, node: nodeId }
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
// Entity 1: Devices (Self + Peers + Gateways)
// -----------------------------------------------------------------------------

export function isDeviceActive(device) {
    return (device?.addedAt || 0) > (device?.removedAt || 0)
}

export function mergeDeviceRecord(local, remote) {
    if (!remote?.deviceId) return { record: local, changed: false }
    const remoteRelayUrl = remote.relayUrl || ''
    const remoteRelayUpdatedAt = remoteRelayUrl ? (remote.relayUpdatedAt || 0) : 0
    const remoteHasProfileHlc = Boolean(
        remote.profileHlc
        && ((remote.profileHlc.wall || 0) > 0
            || (remote.profileHlc.counter || 0) > 0
            || Boolean(remote.profileHlc.node)),
    )
    const remoteProfileHlc = remoteHasProfileHlc
        ? remote.profileHlc
        : { wall: remote.addedAt || 0, counter: 0, node: remote.deviceId }

    if (!local) {
        return {
            record: {
                deviceId: remote.deviceId,
                addedAt: remote.addedAt || 0,
                removedAt: remote.removedAt || 0,
                name: remote.name || 'Paired Device',
                color: remote.color || '',
                profileHlc: remoteProfileHlc,
                relayUrl: remoteRelayUrl,
                relayUpdatedAt: remoteRelayUpdatedAt,
                isGateway: Boolean(remote.isGateway),
                lastSeenAt: 0,
            },
            changed: true,
        }
    }

    let changed = false
    const next = { ...local }

    const nextAdded = Math.max(local.addedAt || 0, remote.addedAt || 0)
    const nextRemoved = Math.max(local.removedAt || 0, remote.removedAt || 0)
    if (nextAdded !== (local.addedAt || 0)) { next.addedAt = nextAdded; changed = true }
    if (nextRemoved !== (local.removedAt || 0)) { next.removedAt = nextRemoved; changed = true }

    const hlcCmp = hlcCompare(remote.profileHlc, local.profileHlc)
    if (hlcCmp > 0) {
        next.name = remote.name || local.name || 'Paired Device'
        next.color = remote.color ?? local.color ?? ''
        next.isGateway = Boolean(remote.isGateway)
        next.profileHlc = remote.profileHlc
        changed = true
    } else if (hlcCmp === 0) {
        if (remote.isGateway && !local.isGateway) {
            next.isGateway = true
            changed = true
        }
        const localName = local.name || ''
        const remoteName = remote.name || ''
        if (remoteName && (!localName || cmpStr(remoteName, localName) > 0)) {
            next.name = remoteName
            changed = true
        }
        const localColor = local.color || ''
        const remoteColor = remote.color || ''
        if (cmpStr(remoteColor, localColor) > 0) {
            next.color = remoteColor
            changed = true
        }
    } else if (!local.name && remote.name) {
        next.name = remote.name
        changed = true
    }

    const localRelayUrl = local.relayUrl || ''
    const localRelayUpdatedAt = localRelayUrl ? (local.relayUpdatedAt || 0) : 0
    if ((local.relayUpdatedAt || 0) !== localRelayUpdatedAt || (local.relayUrl || '') !== localRelayUrl) {
        next.relayUrl = localRelayUrl
        next.relayUpdatedAt = localRelayUpdatedAt
        changed = true
    }
    if (
        remoteRelayUpdatedAt > localRelayUpdatedAt
        || (remoteRelayUpdatedAt === localRelayUpdatedAt && cmpStr(remoteRelayUrl, localRelayUrl) > 0)
    ) {
        next.relayUrl = remoteRelayUrl
        next.relayUpdatedAt = remoteRelayUpdatedAt
        changed = true
    }

    return { record: next, changed }
}

export function serializeDeviceForSync(d) {
    const relayUrl = d.relayUrl || ''
    return {
        deviceId: d.deviceId,
        addedAt: d.addedAt || 0,
        removedAt: d.removedAt || 0,
        name: d.name || 'Paired Device',
        color: d.color || '',
        profileHlc: d.profileHlc || { wall: 0, counter: 0, node: '' },
        relayUrl,
        relayUpdatedAt: relayUrl ? (d.relayUpdatedAt || 0) : 0,
        isGateway: Boolean(d.isGateway),
    }
}

export function deviceCanonicalStr(d) {
    const relayUrl = d.relayUrl || ''
    const relayUpdatedAt = relayUrl ? (d.relayUpdatedAt || 0) : 0
    const name = d.name || 'Paired Device'
    const color = d.color || ''
    return `${d.deviceId}|${d.addedAt || 0}|${d.removedAt || 0}|${hlcStr(d.profileHlc)}|${name}|${color}|${relayUpdatedAt}|${relayUrl}|${d.isGateway ? 1 : 0}`
}

// -----------------------------------------------------------------------------
// Entity 2: Books (Metadata, Completion, Cover, Deletion Consensus)
// -----------------------------------------------------------------------------

export function normalizeDeleteState(ds) {
    if (!ds || (!ds.proposedAt && !ds.cancelledAt)) return null
    const proposedAt = ds.proposedAt || 0
    const ackedBy = proposedAt > 0
        ? [...new Set((ds.ackedBy || []).filter(Boolean))].sort(cmpStr)
        : []
    const confirmedBy = proposedAt > 0
        ? [...new Set((ds.confirmedBy || []).filter(Boolean))].sort(cmpStr)
        : []
    return {
        proposedBy: proposedAt > 0 ? (ds.proposedBy || '') : '',
        proposedAt,
        cancelledAt: ds.cancelledAt || 0,
        ackedBy,
        confirmedBy,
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

export function areAllDevicesDeleteAcked(book, activeDeviceIds) {
    if (!isBookGloballyDeleted(book)) return false
    if (!book.hiddenLocally || book.hasFile) return false
    const ds = book.deleteState
    const ackSet = new Set(ds.ackedBy || [])
    if (!activeDeviceIds.length) return false
    return activeDeviceIds.every(id => id === ds.proposedBy || ackSet.has(id))
}

export function canPurgeDeletedBook(book, activeDeviceIds) {
    if (!areAllDevicesDeleteAcked(book, activeDeviceIds)) return false
    const confirmedSet = new Set(book.deleteState.confirmedBy || [])
    return activeDeviceIds.every(id => confirmedSet.has(id))
}

export function mergeDeleteState(localDs, remoteDs) {
    const l = normalizeDeleteState(localDs)
    const r = normalizeDeleteState(remoteDs)
    if (!r) return { deleteState: l, changed: false }
    if (!l) return { deleteState: r, changed: true }

    const cancelledAt = Math.max(l.cancelledAt, r.cancelledAt)
    let proposedBy = l.proposedBy
    let proposedAt = l.proposedAt
    let ackedBy = l.ackedBy
    let confirmedBy = l.confirmedBy

    if (
        r.proposedAt > l.proposedAt
        || (r.proposedAt === l.proposedAt && r.proposedAt > 0 && cmpStr(r.proposedBy, l.proposedBy) > 0)
    ) {
        proposedBy = r.proposedBy
        proposedAt = r.proposedAt
        ackedBy = [...r.ackedBy]
        confirmedBy = [...r.confirmedBy]
    } else if (r.proposedAt === l.proposedAt && r.proposedAt > 0 && r.proposedBy === l.proposedBy) {
        ackedBy = [...new Set([...l.ackedBy, ...r.ackedBy])].sort(cmpStr)
        confirmedBy = [...new Set([...l.confirmedBy, ...r.confirmedBy])].sort(cmpStr)
    }

    const next = normalizeDeleteState({ proposedBy, proposedAt, cancelledAt, ackedBy, confirmedBy })
    const changed = deleteStateCanonicalStr(next) !== deleteStateCanonicalStr(l)
    return { deleteState: next, changed }
}

export function deleteStateCanonicalStr(ds) {
    const n = normalizeDeleteState(ds)
    if (!n) return ''
    return `${n.proposedBy}:${n.proposedAt}:${n.cancelledAt}:${n.ackedBy.join(',')}:${n.confirmedBy.join(',')}`
}

export function mergeRemoteBookMeta(localBook, remoteBook, { myDeviceId, now = Date.now() }) {
    if (!remoteBook?.contentHash) {
        return { book: localBook, changed: false, needsCover: false, incomingDeleteProposal: null, ackAdded: false }
    }

    const isNew = !localBook
    let changed = isNew
    const remoteCoverHash = remoteBook.coverHash || null
    const remoteCoverHlc = remoteBook.coverHlc || { wall: 0, counter: 0, node: '' }
    const base = isNew
        ? {
            id: remoteBook.contentHash,
            contentHash: remoteBook.contentHash,
            title: remoteBook.title || 'Untitled',
            author: remoteBook.author || '',
            fileName: remoteBook.fileName || 'book.epub',
            fileSize: remoteBook.fileSize || 0,
            mimeType: remoteBook.mimeType || '',
            addedAt: remoteBook.addedAt || now,
            lastOpenedAt: remoteBook.addedAt || now,
            metaHlc: remoteBook.metaHlc || { wall: remoteBook.addedAt || now, counter: 0, node: '' },
            completed: Boolean(remoteBook.completed),
            completedHlc: remoteBook.completedHlc || { wall: 0, counter: 0, node: '' },
            coverHash: remoteCoverHash,
            coverHlc: remoteCoverHlc,
            coverDataUrl: null,
            coverDataHash: null,
            hasFile: false,
            hiddenLocally: false,
            deleteState: null,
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
        : {
            ...localBook,
            positionHistory: Array.isArray(localBook.positionHistory) ? localBook.positionHistory : [],
            dismissedDeleteProposals: localBook.dismissedDeleteProposals || {},
        }

    // 1. Metadata LWW
    if (!isNew && hlcCompare(remoteBook.metaHlc, base.metaHlc) > 0) {
        base.title = remoteBook.title || base.title
        base.author = remoteBook.author ?? base.author
        base.fileName = remoteBook.fileName || base.fileName
        if (remoteBook.fileSize) base.fileSize = remoteBook.fileSize
        if (remoteBook.mimeType) base.mimeType = remoteBook.mimeType
        base.metaHlc = remoteBook.metaHlc
        changed = true
    } else if (!base.fileSize && remoteBook.fileSize) {
        base.fileSize = remoteBook.fileSize
        changed = true
    }

    // 2. Completed LWW (with deterministic tie-break on equal HLC)
    const compCmp = hlcCompare(remoteBook.completedHlc, base.completedHlc)
    if (compCmp > 0 || (compCmp === 0 && Boolean(remoteBook.completed) && !base.completed)) {
        base.completed = Boolean(remoteBook.completed)
        base.completedHlc = remoteBook.completedHlc || { wall: 0, counter: 0, node: '' }
        changed = true
    }

    // 3. Cover metadata LWW (decoupled from local coverDataUrl asset caching)
    if (!isNew) {
        const prevCoverHash = base.coverHash || null
        const coverCmp = hlcCompare(remoteCoverHlc, base.coverHlc)
        if (coverCmp > 0) {
            if (base.coverDataUrl && !base.coverDataHash && prevCoverHash && prevCoverHash !== remoteCoverHash) {
                base.coverDataHash = prevCoverHash
            }
            base.coverHash = remoteCoverHash
            base.coverHlc = remoteCoverHlc
            changed = true
        } else if (coverCmp === 0 && cmpStr(remoteCoverHash || '', base.coverHash || '') > 0) {
            if (base.coverDataUrl && !base.coverDataHash && prevCoverHash && prevCoverHash !== remoteCoverHash) {
                base.coverDataHash = prevCoverHash
            }
            base.coverHash = remoteCoverHash
            changed = true
        }
    }

    // 4. Delete consensus merge
    const prevProposalKey = deleteProposalKey(base.deleteState)
    const delMerge = mergeDeleteState(base.deleteState, remoteBook.deleteState)
    if (delMerge.changed) {
        base.deleteState = delMerge.deleteState
        const nextProposalKey = deleteProposalKey(base.deleteState)
        if (nextProposalKey !== prevProposalKey || !isBookGloballyDeleted(base)) {
            base.fullAckDeliveredTo = []
        }
        changed = true
    }

    let incomingDeleteProposal = null
    let ackAdded = false
    const ds = base.deleteState
    const activeDelete = isBookGloballyDeleted(base)

    // Brand-new book that is already globally deleted: keep hidden & auto-ack
    if (isNew && activeDelete) {
        base.hiddenLocally = true
        if (myDeviceId && !(ds.ackedBy || []).includes(myDeviceId)) {
            base.deleteState = normalizeDeleteState({
                ...ds,
                ackedBy: [...(ds.ackedBy || []), myDeviceId],
            })
            ackAdded = true
            changed = true
        }
        return { book: base, changed: true, needsCover: false, incomingDeleteProposal: null, ackAdded }
    }

    if (activeDelete) {
        const key = deleteProposalKey(ds)
        const alreadyHandled = Boolean(base.dismissedDeleteProposals?.[key])
        if (base.hiddenLocally && myDeviceId && !(ds.ackedBy || []).includes(myDeviceId)) {
            base.deleteState = normalizeDeleteState({
                ...ds,
                ackedBy: [...(ds.ackedBy || []), myDeviceId],
            })
            ackAdded = true
            changed = true
        }
        if (!isNew && !base.hiddenLocally && ds.proposedBy !== myDeviceId && !alreadyHandled) {
            incomingDeleteProposal = {
                contentHash: base.contentHash,
                bookId: base.id,
                title: base.title,
                author: base.author,
                hasFile: Boolean(base.hasFile),
                deviceId: ds.proposedBy,
                proposedAt: ds.proposedAt,
                key,
            }
        }
    }

    const localCoverHash = base.coverDataUrl ? (base.coverDataHash ?? localBook?.coverHash ?? null) : null
    const needsCover = Boolean(
        !base.hiddenLocally
        && base.coverHash
        && remoteCoverHash === base.coverHash
        && (!base.coverDataUrl || localCoverHash !== base.coverHash),
    )

    return { book: base, changed, needsCover, incomingDeleteProposal, ackAdded }
}

export function serializeBookMetaForSync(book) {
    return {
        contentHash: book.contentHash,
        title: book.title || 'Untitled',
        author: book.author || '',
        fileName: book.fileName || 'book.epub',
        fileSize: book.fileSize || 0,
        mimeType: book.mimeType || '',
        addedAt: book.addedAt || 0,
        metaHlc: book.metaHlc || { wall: book.addedAt || 0, counter: 0, node: '' },
        completed: Boolean(book.completed),
        completedHlc: book.completedHlc || { wall: 0, counter: 0, node: '' },
        coverHash: book.coverHash || null,
        coverHlc: book.coverHlc || { wall: 0, counter: 0, node: '' },
        deleteState: normalizeDeleteState(book.deleteState),
    }
}

export function bookMetaCanonicalStr(b) {
    return `${b.contentHash}|${hlcStr(b.metaHlc)}|${b.completed ? 1 : 0}|${hlcStr(b.completedHlc)}|${hlcStr(b.coverHlc)}|${b.coverHash || ''}|${deleteStateCanonicalStr(b.deleteState)}`
}

// -----------------------------------------------------------------------------
// Entity 3: Positions (Per-Book, Per-Device)
// -----------------------------------------------------------------------------

export function mergePositionRecord(local, remote) {
    if (!remote?.contentHash || !remote?.deviceId || !remote?.cfi) {
        return { record: local, changed: false }
    }
    if (!local || hlcCompare(remote.hlc, local.hlc) > 0) {
        return {
            record: {
                key: `${remote.contentHash}:${remote.deviceId}`,
                contentHash: remote.contentHash,
                deviceId: remote.deviceId,
                cfi: remote.cfi,
                ...(remote.topLineCfi ? { topLineCfi: remote.topLineCfi } : {}),
                fraction: remote.fraction || 0,
                chapter: remote.chapter || '',
                locationLabel: remote.locationLabel || '',
                readAt: remote.readAt || remote.hlc?.wall || Date.now(),
                hlc: remote.hlc || { wall: remote.readAt || 0, counter: 0, node: remote.deviceId },
            },
            changed: true,
        }
    }
    return { record: local, changed: false }
}

export function serializePositionForSync(p) {
    return {
        contentHash: p.contentHash,
        deviceId: p.deviceId,
        cfi: p.cfi,
        ...(p.topLineCfi ? { topLineCfi: p.topLineCfi } : {}),
        fraction: p.fraction || 0,
        chapter: p.chapter || '',
        locationLabel: p.locationLabel || '',
        readAt: p.readAt || 0,
        hlc: p.hlc || { wall: 0, counter: 0, node: '' },
    }
}

export function positionCanonicalStr(p) {
    return `P|${p.contentHash}|${p.deviceId}|${hlcStr(p.hlc)}`
}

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

/**
 * Create a new local PositionRecord and updated book header fields when the
 * user navigates or restores a position on this device.
 */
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
        fraction,
        chapter,
        locationLabel,
        readAt: now,
        hlc,
    }

    const bookPatch = {
        lastCfi: cfi,
        lastTopLineCfi: topLineCfi || null,
        progressFraction: fraction,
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

/**
 * Reconcile a book's active reading position against all known device positions.
 * Only pushes to `positionHistory` when displacing a position turned to on this
 * device itself (not subsequent live page turns from another device).
 */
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

    // Same CFI, just advance activeHlc so we stay converged
    return {
        changed: true,
        positionChanged: false,
        bookPatch: { activeHlc: best.hlc },
        displacedPosition: null,
        appliedFrom: null,
    }
}

// -----------------------------------------------------------------------------
// Entity 4: Bookmarks (Per-Book, Per-CFI LWW-Element-Set)
// -----------------------------------------------------------------------------

export function mergeBookmarkRecord(local, remote) {
    if (!remote?.contentHash || !remote?.cfi) return { record: local, changed: false }
    const cmp = local ? hlcCompare(remote.hlc, local.hlc) : 1
    if (!local || cmp > 0 || (cmp === 0 && Boolean(remote.deleted) && !local.deleted)) {
        return {
            record: {
                key: `${remote.contentHash}:${remote.cfi}`,
                contentHash: remote.contentHash,
                cfi: remote.cfi,
                label: remote.label || '',
                chapter: remote.chapter || '',
                fraction: remote.fraction || 0,
                createdAt: remote.createdAt || remote.hlc?.wall || Date.now(),
                hlc: remote.hlc || { wall: remote.createdAt || 0, counter: 0, node: '' },
                deleted: Boolean(remote.deleted),
            },
            changed: true,
        }
    }
    return { record: local, changed: false }
}

export function serializeBookmarkForSync(bm) {
    return {
        contentHash: bm.contentHash,
        cfi: bm.cfi,
        label: bm.label || '',
        chapter: bm.chapter || '',
        fraction: bm.fraction || 0,
        createdAt: bm.createdAt || 0,
        hlc: bm.hlc || { wall: 0, counter: 0, node: '' },
        deleted: Boolean(bm.deleted),
    }
}

export function bookmarkCanonicalStr(bm) {
    return `B|${bm.contentHash}|${bm.cfi}|${hlcStr(bm.hlc)}|${bm.deleted ? 1 : 0}`
}

// -----------------------------------------------------------------------------
// Entity 5: Shared Custom Themes
// -----------------------------------------------------------------------------

export function mergeThemeRecord(local, remote) {
    if (!remote?.id) return { record: local, changed: false }
    const cmp = local ? hlcCompare(remote.hlc, local.hlc) : 1
    if (!local || cmp > 0 || (cmp === 0 && Boolean(remote.deleted) && !local.deleted)) {
        return {
            record: {
                id: remote.id,
                name: remote.name || 'Custom',
                bg: remote.bg || '#f4ecd8',
                fg: remote.fg || '#3b2f2f',
                pageMuted: remote.pageMuted || '#6e5c4f',
                menuBg: remote.menuBg || remote.bg || '#f8f2e2',
                menuFg: remote.menuFg || remote.fg || '#3b2f2f',
                menuMuted: remote.menuMuted || '#6e5c4f',
                menuActive: remote.menuActive || '#eae1cc',
                accent: remote.accent || '#2e7d32',
                accentMenu: remote.accentMenu || remote.accent || '#2e7d32',
                ok: remote.ok || '#dfe9cf',
                okText: remote.okText || '#1b5e20',
                error: remote.error || '#f5d5cf',
                errorText: remote.errorText || '#991b1b',
                syncConnected: remote.syncConnected || remote.okText || '#2e9e4f',
                syncOnline: remote.syncOnline || remote.menuMuted || '#b5a695',
                syncOffline: remote.syncOffline || remote.errorText || '#e04f4f',
                hlc: remote.hlc || { wall: 0, counter: 0, node: '' },
                deleted: Boolean(remote.deleted),
            },
            changed: true,
        }
    }
    return { record: local, changed: false }
}

export function serializeThemeForSync(t) {
    return {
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
        hlc: t.hlc || { wall: 0, counter: 0, node: '' },
        deleted: Boolean(t.deleted),
    }
}

export function themeCanonicalStr(t) {
    return `${t.id}|${hlcStr(t.hlc)}|${t.deleted ? 1 : 0}`
}

// -----------------------------------------------------------------------------
// Entity 6: Shared Custom Fonts (metadata synced; payload fetched via GET_FONT)
// -----------------------------------------------------------------------------

export function mergeFontRecord(local, remote) {
    if (!remote?.id) return { record: local, changed: false }
    const cmp = local ? hlcCompare(remote.hlc, local.hlc) : 1
    if (!local || cmp > 0 || (cmp === 0 && Boolean(remote.deleted) && !local.deleted)) {
        return {
            record: {
                id: remote.id,
                name: remote.name || 'Custom Font',
                kind: remote.kind === 'css' ? 'css' : 'file',
                blobHash: remote.blobHash || '',
                blobSize: remote.blobSize || 0,
                hlc: remote.hlc || { wall: 0, counter: 0, node: '' },
                deleted: Boolean(remote.deleted),
            },
            changed: true,
        }
    }
    return { record: local, changed: false }
}

export function serializeFontForSync(f) {
    return {
        id: f.id,
        name: f.name || 'Custom Font',
        kind: f.kind === 'css' ? 'css' : 'file',
        blobHash: f.blobHash || '',
        blobSize: f.blobSize || 0,
        hlc: f.hlc || { wall: 0, counter: 0, node: '' },
        deleted: Boolean(f.deleted),
    }
}

export function fontCanonicalStr(f) {
    return `${f.id}|${hlcStr(f.hlc)}|${f.deleted ? 1 : 0}`
}

// -----------------------------------------------------------------------------
// Entity 7: Per-Device Reader Settings (synced per deviceId, not auto-applied)
// -----------------------------------------------------------------------------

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
        out[k] = v
    }
    return out
}

export function mergeDeviceSettingsRecord(local, remote) {
    if (!remote?.deviceId) return { record: local, changed: false }
    if (!local || hlcCompare(remote.hlc, local.hlc) > 0) {
        return {
            record: {
                deviceId: remote.deviceId,
                settings: remote.settings && typeof remote.settings === 'object' ? remote.settings : {},
                hlc: remote.hlc || { wall: 0, counter: 0, node: '' },
            },
            changed: true,
        }
    }
    return { record: local, changed: false }
}

export function serializeDeviceSettingsForSync(s) {
    return {
        deviceId: s.deviceId,
        settings: s.settings || {},
        hlc: s.hlc || { wall: 0, counter: 0, node: '' },
    }
}

export function deviceSettingsCanonicalStr(s) {
    return `${s.deviceId}|${hlcStr(s.hlc)}`
}

// -----------------------------------------------------------------------------
// Entity 8: Group Sync Config (synced across all devices in the group)
// -----------------------------------------------------------------------------

export function mergeGroupConfig(local, remote) {
    if (!remote?.hlc) return { record: local || null, changed: false }
    const remoteStun = typeof remote.stunServers === 'string' ? remote.stunServers.trim() : ''
    const remoteGw = typeof remote.gatewayUrl === 'string' ? remote.gatewayUrl.trim() : ''
    if (!local) {
        return {
            record: {
                stunServers: remoteStun,
                gatewayUrl: remoteGw,
                hlc: remote.hlc || { wall: 0, counter: 0, node: '' },
            },
            changed: true,
        }
    }
    const cmp = hlcCompare(remote.hlc, local.hlc)
    const localStun = typeof local.stunServers === 'string' ? local.stunServers.trim() : ''
    const localGw = typeof local.gatewayUrl === 'string' ? local.gatewayUrl.trim() : ''
    if (
        cmp > 0
        || (cmp === 0 && (
            cmpStr(remoteGw, localGw) > 0
            || (remoteGw === localGw && cmpStr(remoteStun, localStun) > 0)
        ))
    ) {
        return {
            record: {
                stunServers: remoteStun,
                gatewayUrl: remoteGw,
                hlc: remote.hlc || { wall: 0, counter: 0, node: '' },
            },
            changed: true,
        }
    }
    return { record: local, changed: false }
}

export function serializeGroupConfigForSync(gc) {
    return {
        stunServers: typeof gc?.stunServers === 'string' ? gc.stunServers.trim() : '',
        gatewayUrl: typeof gc?.gatewayUrl === 'string' ? gc.gatewayUrl.trim() : '',
        hlc: gc?.hlc || { wall: 0, counter: 0, node: '' },
    }
}

export function groupConfigCanonicalStr(gc) {
    if (!gc?.hlc) return ''
    const stun = typeof gc.stunServers === 'string' ? gc.stunServers.trim() : ''
    const gw = typeof gc.gatewayUrl === 'string' ? gc.gatewayUrl.trim() : ''
    return `${hlcStr(gc.hlc)}|${stun}|${gw}`
}

// -----------------------------------------------------------------------------
// Deterministic Collection & Root Hashes (Identical in JS and Rust)
// -----------------------------------------------------------------------------

export async function computeLocalFilesHash(hashes = []) {
    if (!hashes || hashes.length === 0) return ''
    const unique = [...new Set(hashes)].sort(cmpStr)
    return shortHash(unique.join('\n'))
}

export async function computeStateHashes({
    devices = [],
    books = [],
    positions = [],
    bookmarks = [],
    themes = [],
    fonts = [],
    deviceSettings = [],
    groupConfig = null,
}) {
    const devicesHash = await shortHash(
        devices.map(deviceCanonicalStr).sort(cmpStr).join('\n'),
    )

    // Group positions & bookmarks by contentHash
    const posByBook = new Map()
    for (const p of positions) {
        if (!p?.contentHash) continue
        let list = posByBook.get(p.contentHash)
        if (!list) { list = []; posByBook.set(p.contentHash, list) }
        list.push(p)
    }
    const bmByBook = new Map()
    for (const bm of bookmarks) {
        if (!bm?.contentHash) continue
        let list = bmByBook.get(bm.contentHash)
        if (!list) { list = []; bmByBook.set(bm.contentHash, list) }
        list.push(bm)
    }

    const perBookHashes = {}
    const bookByHash = new Map()
    for (const b of books) {
        if (!b?.contentHash) continue
        bookByHash.set(b.contentHash, b)
    }
    const bookKeys = [...bookByHash.keys()].sort(cmpStr)
    const bookEntries = []
    for (const ch of bookKeys) {
        const b = bookByHash.get(ch)
        const lines = [
            bookMetaCanonicalStr(b),
            ...(posByBook.get(ch) || []).map(positionCanonicalStr).sort(cmpStr),
            ...(bmByBook.get(ch) || []).map(bookmarkCanonicalStr).sort(cmpStr),
        ]
        const h = await shortHash(lines.join('\n'))
        perBookHashes[ch] = h
        bookEntries.push(`${ch}=${h}`)
    }
    const booksHash = await shortHash(bookEntries.join('\n'))

    const themesHash = await shortHash(
        themes.map(themeCanonicalStr).sort(cmpStr).join('\n'),
    )
    const fontsHash = await shortHash(
        fonts.map(fontCanonicalStr).sort(cmpStr).join('\n'),
    )
    const settingsHash = await shortHash(
        deviceSettings.map(deviceSettingsCanonicalStr).sort(cmpStr).join('\n'),
    )
    const groupConfigHash = await shortHash(groupConfigCanonicalStr(groupConfig))

    const rootHash = await shortHash(
        `${devicesHash}|${booksHash}|${themesHash}|${fontsHash}|${settingsHash}|${groupConfigHash}`,
    )

    return {
        rootHash,
        hashes: {
            devices: devicesHash,
            books: booksHash,
            themes: themesHash,
            fonts: fontsHash,
            settings: settingsHash,
            groupConfig: groupConfigHash,
        },
        perBookHashes,
    }
}
