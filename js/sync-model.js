/**
 * Pure sync data model, HLC clock, CRDT merge rules, and bounded pre-sync
 * position recovery snapshots. Zero DOM dependencies so it is unit-testable.
 */

export const MAX_POSITION_HISTORY = 10

export async function sha256Hex(bufferOrBytes) {
    const bytes = bufferOrBytes instanceof Uint8Array
        ? bufferOrBytes
        : new Uint8Array(bufferOrBytes)
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

export function hlcCompare(a, b) {
    if (!a && !b) return 0
    if (!a) return -1
    if (!b) return 1
    if ((a.wall || 0) !== (b.wall || 0)) return (a.wall || 0) - (b.wall || 0)
    if ((a.counter || 0) !== (b.counter || 0)) return (a.counter || 0) - (b.counter || 0)
    const na = a.node || ''
    const nb = b.node || ''
    return na < nb ? -1 : na > nb ? 1 : 0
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

export function getAllHlcs(book) {
    const hlcs = []
    if (book?.activeHlc) hlcs.push(book.activeHlc)
    for (const st of Object.values(book?.deviceStates || {})) {
        if (st?.hlc) hlcs.push(st.hlc)
    }
    return hlcs
}

export function getBestDeviceState(deviceStates) {
    let best = null
    for (const st of Object.values(deviceStates || {})) {
        if (!st || !st.cfi) continue
        if (!best || hlcCompare(st.hlc, best.hlc) > 0) {
            best = st
        }
    }
    return best
}

/**
 * Seed a legacy book record with an initial deviceStates entry if it already
 * has a saved reading position.
 */
export function ensureBookSyncFields(book, { deviceId, deviceName }) {
    const deviceStates = { ...(book.deviceStates || {}) }
    let activeHlc = book.activeHlc || null
    let activeSource = book.activeSource || null

    if (deviceId && deviceId !== 'local' && deviceStates.local && !deviceStates[deviceId]) {
        const prevLocal = deviceStates.local
        delete deviceStates.local
        deviceStates[deviceId] = {
            ...prevLocal,
            deviceId,
            deviceName: deviceName || prevLocal.deviceName || 'This device',
            hlc: prevLocal.hlc ? { ...prevLocal.hlc, node: deviceId } : prevLocal.hlc,
        }
        if (activeSource?.type === 'local' && activeSource.deviceId === 'local') {
            activeSource = { ...activeSource, deviceId, deviceName: deviceStates[deviceId].deviceName }
        }
    }

    const isLegacyLocalPosition = Boolean(
        deviceId
        && book.lastCfi
        && !deviceStates[deviceId]
        && book.activeSource?.type !== 'synced'
        && Object.keys(deviceStates).length === 0
    )

    if (isLegacyLocalPosition) {
        const ts = book.lastOpenedAt || book.addedAt || Date.now()
        const hlc = { wall: ts, counter: 0, node: deviceId }
        deviceStates[deviceId] = {
            deviceId,
            deviceName: deviceName || 'This device',
            cfi: book.lastCfi,
            fraction: book.progressFraction || 0,
            chapter: book.lastChapter || '',
            locationLabel: book.locationLabel || '',
            updatedAt: ts,
            hlc,
            seq: 1,
        }
        if (!activeHlc) activeHlc = hlc
        if (!activeSource) {
            activeSource = { type: 'local', deviceId, deviceName: deviceName || 'This device', updatedAt: ts }
        }
    }

    return {
        ...book,
        hasFile: book.hasFile !== undefined ? book.hasFile : Boolean(book.fileBlob),
        hiddenLocally: Boolean(book.hiddenLocally),
        metaUpdatedAt: book.metaUpdatedAt || book.addedAt || Date.now(),
        completedUpdatedAt: book.completedUpdatedAt || (book.completed ? (book.lastOpenedAt || Date.now()) : 0),
        deviceStates,
        activeHlc,
        activeSource,
        positionHistory: Array.isArray(book.positionHistory) ? book.positionHistory : [],
        bookmarks: Array.isArray(book.bookmarks) ? book.bookmarks : [],
        bookmarkTombstones: book.bookmarkTombstones || {},
        dismissedDeleteProposals: book.dismissedDeleteProposals || {},
    }
}

/**
 * Update this device's authored reading position when the user navigates.
 * Does NOT add entries to `positionHistory` (zero page-turn bloat).
 */
export function recordLocalNavigation(book, {
    deviceId,
    deviceName,
    deviceColor = '',
    cfi,
    topLineCfi = null,
    fraction = 0,
    chapter = '',
    locationLabel = '',
    atEnd = false,
    now = Date.now(),
}) {
    const next = ensureBookSyncFields(book, { deviceId, deviceName })
    const prevDevice = next.deviceStates[deviceId]
    const hlc = hlcBumpAbove(getAllHlcs(next), deviceId, now)
    const seq = (prevDevice?.seq || 0) + 1
    const resolvedColor = deviceColor || prevDevice?.deviceColor || ''

    const deviceState = {
        deviceId,
        deviceName: deviceName || prevDevice?.deviceName || 'This device',
        ...(resolvedColor ? { deviceColor: resolvedColor } : {}),
        cfi,
        ...(topLineCfi ? { topLineCfi } : {}),
        fraction,
        chapter,
        locationLabel,
        updatedAt: now,
        hlc,
        seq,
    }

    next.deviceStates = { ...next.deviceStates, [deviceId]: deviceState }
    next.lastCfi = cfi
    next.progressFraction = fraction
    next.lastChapter = chapter
    next.locationLabel = locationLabel
    next.lastOpenedAt = now
    next.activeHlc = hlc
    next.activeSource = {
        type: 'local',
        deviceId,
        deviceName: deviceState.deviceName,
        updatedAt: now,
    }
    if (atEnd && !next.completed) {
        next.completed = true
        next.completedUpdatedAt = now
    }
    return next
}

/**
 * Restore a previous position (from Undo toast, device state list, or pre-sync
 * snapshot). Bumps HLC above all known peer HLCs so the restored position
 * becomes authoritative and syncs out cleanly.
 */
export function restoreBookPosition(book, {
    deviceId,
    deviceName,
    deviceColor = '',
    cfi,
    topLineCfi = null,
    fraction = 0,
    chapter = '',
    locationLabel = '',
    now = Date.now(),
}) {
    return recordLocalNavigation(book, {
        deviceId,
        deviceName,
        deviceColor,
        cfi,
        topLineCfi,
        fraction,
        chapter,
        locationLabel,
        atEnd: false,
        now,
    })
}

/**
 * Update this device's name and/or color on an existing book's deviceStates entry,
 * bumping HLC and seq so the change propagates to peers and the gateway.
 */
export function updateLocalDeviceProfile(book, {
    deviceId,
    deviceName,
    deviceColor,
    now = Date.now(),
}) {
    const prev = book?.deviceStates?.[deviceId]
    if (!prev) return null
    const next = ensureBookSyncFields(book, { deviceId, deviceName })
    const hlc = hlcBumpAbove(getAllHlcs(next), deviceId, now)
    const seq = (prev.seq || 0) + 1
    const updatedState = {
        ...prev,
        ...(deviceName !== undefined ? { deviceName: deviceName || prev.deviceName || 'This device' } : {}),
        ...(deviceColor !== undefined ? { deviceColor } : {}),
        hlc,
        seq,
    }
    if (!updatedState.deviceColor) delete updatedState.deviceColor
    next.deviceStates = { ...next.deviceStates, [deviceId]: updatedState }
    return next
}

export function mergeBookmarks(localBookmarks, localTombstones, remoteBookmarks, remoteTombstones) {
    const tombstones = { ...(localTombstones || {}) }
    for (const [cfi, ts] of Object.entries(remoteTombstones || {})) {
        if (!tombstones[cfi] || ts > tombstones[cfi]) {
            tombstones[cfi] = ts
        }
    }

    const byCfi = new Map()
    for (const bm of [...(localBookmarks || []), ...(remoteBookmarks || [])]) {
        if (!bm?.cfi) continue
        const existing = byCfi.get(bm.cfi)
        if (!existing || (bm.createdAt || 0) > (existing.createdAt || 0)) {
            byCfi.set(bm.cfi, bm)
        }
    }

    const active = []
    for (const [cfi, bm] of byCfi.entries()) {
        const delTs = tombstones[cfi] || 0
        if ((bm.createdAt || 0) > delTs) {
            active.push(bm)
        }
    }
    active.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))

    return { bookmarks: active, bookmarkTombstones: tombstones }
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

export function isBookGloballyDeleted(book) {
    const proposedAt = book?.deleteProposal?.proposedAt || 0
    const cancelledAt = book?.deleteCancelledAt || 0
    return proposedAt > 0 && proposedAt > cancelledAt
}

export function canPurgeDeletedBook(book, activePeerIds, myDeviceId) {
    if (!isBookGloballyDeleted(book)) return false
    if (!book.hiddenLocally || book.hasFile) return false
    const proposedAt = book.deleteProposal.proposedAt
    const proposerId = book.deleteProposal.deviceId
    const acks = book.deleteAckedBy || {}
    const requiredIds = myDeviceId ? [myDeviceId, ...activePeerIds] : [...activePeerIds]
    if (!requiredIds.length) return false
    return requiredIds.every(id => id === proposerId || (acks[id] || 0) >= proposedAt)
}

export function deleteProposalKey(proposal) {
    if (!proposal) return ''
    return `${proposal.deviceId}:${proposal.proposedAt}`
}

/**
 * Merge an incoming remote book record into our local book record (or create a
 * new remote-only stub if we don't have the book yet).
 *
 * Returns:
 *   {
 *     book,                    // merged book record to save
 *     changed,                 // true if anything in local book changed
 *     positionChanged,         // true if active reading position auto-updated
 *     displacedPosition,       // pre-sync snapshot (if this device had a position)
 *     appliedFrom,             // winning remote DeviceBookState (if positionChanged)
 *     needsCover,              // true if we should request the cover from the peer
 *     incomingDeleteProposal,  // non-null if user should be prompted via checkbox dialog
 *   }
 */
export function mergeRemoteBookState(localBook, remoteBook, {
    myDeviceId,
    myDeviceName,
    now = Date.now(),
    maxPositionHistory = MAX_POSITION_HISTORY,
}) {
    if (!remoteBook?.contentHash) {
        return {
            book: localBook,
            changed: false,
            positionChanged: false,
            displacedPosition: null,
            appliedFrom: null,
            needsCover: false,
            incomingDeleteProposal: null,
        }
    }

    const isNew = !localBook
    let changed = isNew
    const base = isNew
        ? ensureBookSyncFields({
            id: remoteBook.contentHash,
            contentHash: remoteBook.contentHash,
            title: remoteBook.title || 'Untitled',
            author: remoteBook.author || '',
            fileName: remoteBook.fileName || 'book.epub',
            fileSize: remoteBook.fileSize || 0,
            mimeType: remoteBook.mimeType || '',
            coverDataUrl: null,
            coverHash: null,
            coverUpdatedAt: 0,
            hasFile: false,
            fileBlob: null,
            addedAt: remoteBook.addedAt || now,
            lastOpenedAt: remoteBook.lastOpenedAt || remoteBook.addedAt || now,
            progressFraction: 0,
            lastCfi: null,
            lastChapter: '',
            locationLabel: '',
            completed: Boolean(remoteBook.completed),
            metaUpdatedAt: remoteBook.metaUpdatedAt || remoteBook.addedAt || now,
            completedUpdatedAt: remoteBook.completedUpdatedAt || 0,
            hiddenLocally: false,
        }, { deviceId: myDeviceId, deviceName: myDeviceName })
        : ensureBookSyncFields(localBook, { deviceId: myDeviceId, deviceName: myDeviceName })

    // If this is a brand-new record that already carries a deleteProposal and no one holds a live copy,
    // keep it hidden locally and immediately ack the delete so it can be purged.
    if (isNew && remoteBook.deleteProposal && remoteBook.hiddenLocally) {
        base.hiddenLocally = true
        base.deleteProposal = remoteBook.deleteProposal
        base.deleteCancelledAt = remoteBook.deleteCancelledAt || 0
        const acks = { ...(remoteBook.deleteAckedBy || {}) }
        let ackAdded = false
        const proposedAt = remoteBook.deleteProposal.proposedAt || 0
        if (myDeviceId && proposedAt > (base.deleteCancelledAt || 0) && (acks[myDeviceId] || 0) < proposedAt) {
            acks[myDeviceId] = proposedAt
            ackAdded = true
        }
        base.deleteAckedBy = acks
        return {
            book: base,
            changed: true,
            positionChanged: false,
            displacedPosition: null,
            appliedFrom: null,
            needsCover: false,
            incomingDeleteProposal: null,
            ackAdded,
        }
    }

    // 1. Metadata LWW
    if (!isNew && (remoteBook.metaUpdatedAt || 0) > (base.metaUpdatedAt || 0)) {
        base.title = remoteBook.title || base.title
        base.author = remoteBook.author ?? base.author
        base.fileName = remoteBook.fileName || base.fileName
        if (remoteBook.fileSize) base.fileSize = remoteBook.fileSize
        if (remoteBook.mimeType) base.mimeType = remoteBook.mimeType
        base.metaUpdatedAt = remoteBook.metaUpdatedAt
        changed = true
    } else if (!base.fileSize && remoteBook.fileSize) {
        base.fileSize = remoteBook.fileSize
        changed = true
    }

    // 2. Completed LWW
    if ((remoteBook.completedUpdatedAt || 0) > (base.completedUpdatedAt || 0)) {
        base.completed = Boolean(remoteBook.completed)
        base.completedUpdatedAt = remoteBook.completedUpdatedAt
        changed = true
    }

    // 3. Cover check
    let needsCover = false
    if (remoteBook.coverHash && !base.hiddenLocally) {
        const localMissingCover = !base.coverDataUrl
        const remoteNewerCover = remoteBook.coverHash !== base.coverHash
            && (remoteBook.coverUpdatedAt || 0) > (base.coverUpdatedAt || 0)
        if (localMissingCover || remoteNewerCover) {
            needsCover = true
        }
    }

    // 4. Bookmarks merge (LWW-Element-Set)
    const prevBmSig = JSON.stringify([base.bookmarks, base.bookmarkTombstones])
    const mergedBm = mergeBookmarks(
        base.bookmarks,
        base.bookmarkTombstones,
        remoteBook.bookmarks,
        remoteBook.bookmarkTombstones,
    )
    if (JSON.stringify([mergedBm.bookmarks, mergedBm.bookmarkTombstones]) !== prevBmSig) {
        base.bookmarks = mergedBm.bookmarks
        base.bookmarkTombstones = mergedBm.bookmarkTombstones
        changed = true
    }

    // 5. Per-device states merge (state-based CRDT map)
    const mergedStates = { ...base.deviceStates }
    for (const [devId, remoteSt] of Object.entries(remoteBook.deviceStates || {})) {
        if (!remoteSt || !devId) continue
        const localSt = mergedStates[devId]
        const isNewer = !localSt
            || (remoteSt.seq || 0) > (localSt.seq || 0)
            || ((remoteSt.seq || 0) === (localSt.seq || 0) && hlcCompare(remoteSt.hlc, localSt.hlc) > 0)
        if (isNewer) {
            mergedStates[devId] = { ...remoteSt, deviceId: devId }
            changed = true
        }
    }
    base.deviceStates = mergedStates

    // 6. Auto-update active reading position if a remote device has a newer state
    let positionChanged = false
    let displacedPosition = null
    let appliedFrom = null

    const best = getBestDeviceState(base.deviceStates)
    if (best && best.deviceId !== myDeviceId && hlcCompare(best.hlc, base.activeHlc) > 0) {
        if (best.cfi && best.cfi !== base.lastCfi) {
            if (base.lastCfi) {
                const positionAt = base.activeSource?.updatedAt
                    || base.activeSource?.remoteUpdatedAt
                    || base.activeHlc?.wall
                    || base.lastOpenedAt
                    || now
                displacedPosition = {
                    cfi: base.lastCfi,
                    fraction: base.progressFraction || 0,
                    chapter: base.lastChapter || '',
                    locationLabel: base.locationLabel || '',
                    savedAt: positionAt,
                    previousSource: base.activeSource || {
                        type: 'local',
                        deviceId: myDeviceId,
                        deviceName: myDeviceName || 'This device',
                    },
                    replacedBy: {
                        deviceId: best.deviceId,
                        deviceName: best.deviceName || 'Other device',
                        cfi: best.cfi,
                        fraction: best.fraction || 0,
                        chapter: best.chapter || '',
                        locationLabel: best.locationLabel || '',
                        updatedAt: best.updatedAt || now,
                    },
                }
                base.positionHistory = pushPositionHistory(base.positionHistory, displacedPosition, maxPositionHistory)
            }
            base.lastCfi = best.cfi
            base.progressFraction = best.fraction || 0
            base.lastChapter = best.chapter || ''
            base.locationLabel = best.locationLabel || ''
            base.lastOpenedAt = Math.max(base.lastOpenedAt || 0, best.updatedAt || now)
            base.activeHlc = best.hlc
            base.activeSource = {
                type: 'synced',
                deviceId: best.deviceId,
                deviceName: best.deviceName || 'Other device',
                syncedAt: now,
                remoteUpdatedAt: best.updatedAt || now,
            }
            base.syncNoticeShownAt = 0
            positionChanged = true
            appliedFrom = best
            changed = true
        } else if (hlcCompare(best.hlc, base.activeHlc) > 0) {
            // Same CFI, just advance activeHlc so we stay converged
            base.activeHlc = best.hlc
            changed = true
        }
    }

    // 7. Delete cancellation, acks & delete proposal handling
    if ((remoteBook.deleteCancelledAt || 0) > (base.deleteCancelledAt || 0)) {
        base.deleteCancelledAt = remoteBook.deleteCancelledAt
        changed = true
    }

    const mergedAcks = { ...(base.deleteAckedBy || {}) }
    for (const [devId, ts] of Object.entries(remoteBook.deleteAckedBy || {})) {
        if (!devId || !ts) continue
        if ((mergedAcks[devId] || 0) < ts) {
            mergedAcks[devId] = ts
            changed = true
        }
    }
    base.deleteAckedBy = mergedAcks

    let incomingDeleteProposal = null
    let ackAdded = false
    const rp = remoteBook.deleteProposal
    if (rp && rp.deviceId && rp.proposedAt) {
        if (!base.deleteProposal || rp.proposedAt > (base.deleteProposal.proposedAt || 0)) {
            base.deleteProposal = rp
            changed = true
        }
        const key = deleteProposalKey(rp)
        const alreadyHandled = Boolean(base.dismissedDeleteProposals?.[key])
        const activeProposal = rp.proposedAt > (base.deleteCancelledAt || 0)
        if (base.hiddenLocally && activeProposal && myDeviceId && (base.deleteAckedBy[myDeviceId] || 0) < rp.proposedAt) {
            base.deleteAckedBy[myDeviceId] = rp.proposedAt
            ackAdded = true
            changed = true
        }
        if (!isNew && !base.hiddenLocally && activeProposal && rp.deviceId !== myDeviceId && !alreadyHandled) {
            incomingDeleteProposal = {
                contentHash: base.contentHash,
                bookId: base.id,
                title: base.title,
                author: base.author,
                hasFile: Boolean(base.hasFile),
                ...rp,
                key,
            }
        }
    }

    return {
        book: base,
        changed,
        positionChanged,
        displacedPosition,
        appliedFrom,
        needsCover,
        incomingDeleteProposal,
        ackAdded,
    }
}

/**
 * Build a compact sync digest for STATE_SUMMARY exchange.
 */
export function buildBookDigest(book) {
    const deviceSeqs = {}
    for (const [devId, st] of Object.entries(book.deviceStates || {})) {
        deviceSeqs[devId] = { seq: st.seq || 0, wall: st.hlc?.wall || 0, counter: st.hlc?.counter || 0 }
    }
    let maxBmTs = 0
    for (const bm of book.bookmarks || []) {
        if ((bm.createdAt || 0) > maxBmTs) maxBmTs = bm.createdAt
    }
    for (const ts of Object.values(book.bookmarkTombstones || {})) {
        if ((ts || 0) > maxBmTs) maxBmTs = ts
    }
    const deleteProposedAt = book.deleteProposal?.proposedAt || 0
    const deleteAckCount = deleteProposedAt > 0
        ? Object.values(book.deleteAckedBy || {}).filter(ts => ts >= deleteProposedAt).length
        : 0
    return {
        contentHash: book.contentHash,
        metaUpdatedAt: book.metaUpdatedAt || 0,
        completedUpdatedAt: book.completedUpdatedAt || 0,
        coverHash: book.coverHash || null,
        coverUpdatedAt: book.coverUpdatedAt || 0,
        hasFile: Boolean(book.hasFile),
        deviceSeqs,
        bmCount: (book.bookmarks || []).length,
        tombstoneCount: Object.keys(book.bookmarkTombstones || {}).length,
        maxBmTs,
        deleteProposedAt,
        deleteCancelledAt: book.deleteCancelledAt || 0,
        deleteAckCount,
        hiddenLocally: Boolean(book.hiddenLocally),
    }
}

/**
 * Decide whether our local book has updates the peer does not yet have,
 * based on the peer's digest for this book.
 */
export function peerNeedsBookDelta(localBook, peerDigest) {
    if (!localBook?.contentHash) return false
    if (!peerDigest) {
        // Don't push a locally hidden book that has no deleteProposal to a peer that doesn't have it
        if (localBook.hiddenLocally && !localBook.deleteProposal) return false
        return true
    }
    if ((localBook.metaUpdatedAt || 0) > (peerDigest.metaUpdatedAt || 0)) return true
    if ((localBook.completedUpdatedAt || 0) > (peerDigest.completedUpdatedAt || 0)) return true
    if (localBook.coverHash && localBook.coverHash !== peerDigest.coverHash
        && (localBook.coverUpdatedAt || 0) > (peerDigest.coverUpdatedAt || 0)) return true
    if ((localBook.deleteProposal?.proposedAt || 0) > (peerDigest.deleteProposedAt || 0)) return true
    if ((localBook.deleteCancelledAt || 0) > (peerDigest.deleteCancelledAt || 0)) return true
    const localDelTs = localBook.deleteProposal?.proposedAt || 0
    if (localDelTs > 0) {
        const localAckCount = Object.values(localBook.deleteAckedBy || {}).filter(ts => ts >= localDelTs).length
        if (localAckCount > (peerDigest.deleteAckCount || 0)) return true
    }

    for (const [devId, st] of Object.entries(localBook.deviceStates || {})) {
        const pd = peerDigest.deviceSeqs?.[devId]
        if (!pd || (st.seq || 0) > (pd.seq || 0)
            || ((st.seq || 0) === (pd.seq || 0) && (st.hlc?.wall || 0) > (pd.wall || 0))) {
            return true
        }
    }

    const localDigest = buildBookDigest(localBook)
    if (localDigest.bmCount !== peerDigest.bmCount
        || localDigest.tombstoneCount !== peerDigest.tombstoneCount
        || localDigest.maxBmTs > peerDigest.maxBmTs) {
        return true
    }

    return false
}

/**
 * Strip heavy local-only fields (fileBlob, coverDataUrl, local positionHistory)
 * before transmitting a book state delta over the wire.
 */
export function serializeBookForSync(book) {
    return {
        contentHash: book.contentHash,
        title: book.title,
        author: book.author,
        fileName: book.fileName,
        fileSize: book.fileSize || 0,
        mimeType: book.mimeType || '',
        addedAt: book.addedAt || 0,
        lastOpenedAt: book.lastOpenedAt || 0,
        completed: Boolean(book.completed),
        metaUpdatedAt: book.metaUpdatedAt || 0,
        completedUpdatedAt: book.completedUpdatedAt || 0,
        coverHash: book.coverHash || null,
        coverUpdatedAt: book.coverUpdatedAt || 0,
        deviceStates: book.deviceStates || {},
        bookmarks: book.bookmarks || [],
        bookmarkTombstones: book.bookmarkTombstones || {},
        deleteProposal: book.deleteProposal || null,
        deleteCancelledAt: book.deleteCancelledAt || 0,
        deleteAckedBy: book.deleteAckedBy || {},
        hiddenLocally: Boolean(book.hiddenLocally),
    }
}
