import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
    PROTOCOL_VERSION,
    cmpStr,
    deviceCanonicalStr,
    mergeDeviceRecord,
    serializeDeviceForSync,
    deleteStateCanonicalStr,
    mergeDeleteState,
    areAllDevicesDeleteAcked,
    canPurgeDeletedBook,
    bookMetaCanonicalStr,
    mergeRemoteBookMeta,
    serializeBookMetaForSync,
    bookmarkCanonicalStr,
    mergeBookmarkRecord,
    themeCanonicalStr,
    mergeThemeRecord,
    fontCanonicalStr,
    mergeFontRecord,
    groupConfigCanonicalStr,
    mergeGroupConfig,
    computeStateHashes,
} from '../js/sync-model.js'

test('PROTOCOL_VERSION is 8', () => {
    assert.equal(PROTOCOL_VERSION, 8)
})

test('mergeDeviceRecord: GW-only empty relayUrl converges regardless of relayUpdatedAt', () => {
    const devLocal = {
        deviceId: 'gwClient',
        addedAt: 1000,
        removedAt: 0,
        name: 'Phone',
        color: '',
        profileHlc: { wall: 1000, counter: 0, node: 'gwClient' },
        relayUrl: '',
        relayUpdatedAt: 0,
        isGateway: false,
        lastSeenAt: 0,
    }
    const devRemote = {
        ...devLocal,
        relayUpdatedAt: 999999,
    }
    const ab = mergeDeviceRecord(devLocal, devRemote).record
    const ba = mergeDeviceRecord(devRemote, serializeDeviceForSync(devLocal)).record
    assert.equal(deviceCanonicalStr(ab), deviceCanonicalStr(ba))
    assert.equal(ab.relayUpdatedAt, 0)
    assert.equal(ba.relayUpdatedAt, 0)
})

test('mergeDeviceRecord: equal relayUpdatedAt with different relayUrl breaks tie deterministically', () => {
    const a = {
        deviceId: 'devA',
        addedAt: 1000,
        removedAt: 0,
        name: 'A',
        color: '',
        profileHlc: { wall: 1000, counter: 0, node: 'devA' },
        relayUrl: 'https://a.relay/',
        relayUpdatedAt: 5000,
        isGateway: false,
    }
    const b = { ...a, relayUrl: 'https://b.relay/' }
    const ab = mergeDeviceRecord(a, b).record
    const ba = mergeDeviceRecord(b, a).record
    assert.equal(ab.relayUrl, 'https://b.relay/')
    assert.equal(ba.relayUrl, 'https://b.relay/')
    assert.equal(deviceCanonicalStr(ab), deviceCanonicalStr(ba))
})

test('mergeDeleteState: concurrent proposals at equal proposedAt are commutative and associative', () => {
    const a = { proposedBy: 'devA', proposedAt: 5000, cancelledAt: 0, ackedBy: ['devA'], confirmedBy: [] }
    const b = { proposedBy: 'devB', proposedAt: 5000, cancelledAt: 0, ackedBy: ['devB'], confirmedBy: [] }
    const c = { proposedBy: 'devB', proposedAt: 5000, cancelledAt: 0, ackedBy: ['devC'], confirmedBy: ['devC'] }

    const ab = mergeDeleteState(a, b).deleteState
    const ba = mergeDeleteState(b, a).deleteState
    assert.equal(deleteStateCanonicalStr(ab), deleteStateCanonicalStr(ba))
    assert.equal(ab.proposedBy, 'devB')

    const ab_c = mergeDeleteState(ab, c).deleteState
    const a_bc = mergeDeleteState(a, mergeDeleteState(b, c).deleteState).deleteState
    assert.equal(deleteStateCanonicalStr(ab_c), deleteStateCanonicalStr(a_bc))
    assert.deepEqual(ab_c.ackedBy, ['devB', 'devC'])
    assert.deepEqual(ab_c.confirmedBy, ['devC'])
})

test('canPurgeDeletedBook requires both Phase-1 ackedBy and Phase-2 confirmedBy', () => {
    const active = ['devA', 'devB', 'gw']
    const book = {
        contentHash: 'b1',
        hiddenLocally: true,
        hasFile: false,
        deleteState: {
            proposedBy: 'devA',
            proposedAt: 1000,
            cancelledAt: 0,
            ackedBy: ['devA', 'devB', 'gw'],
            confirmedBy: ['devB', 'gw'],
        },
    }
    assert.equal(areAllDevicesDeleteAcked(book, active), true)
    assert.equal(canPurgeDeletedBook(book, active), false)

    book.deleteState.confirmedBy.push('devA')
    assert.equal(canPurgeDeletedBook(book, active), true)
})

test('computeStateHashes includes locally hidden books and deduplicates duplicate contentHashes', async () => {
    const bookVisible = {
        id: 'b1',
        contentHash: 'b1',
        title: 'Book',
        author: 'Author',
        metaHlc: { wall: 100, counter: 0, node: 'devA' },
        completed: false,
        completedHlc: { wall: 0, counter: 0, node: '' },
        coverHash: 'cov1',
        coverHlc: { wall: 100, counter: 0, node: 'devA' },
        deleteState: null,
        hiddenLocally: false,
    }
    const bookHidden = { ...bookVisible, hiddenLocally: true }
    const hVisible = await computeStateHashes({ books: [bookVisible] })
    const hHidden = await computeStateHashes({ books: [bookHidden] })
    const hDup = await computeStateHashes({ books: [bookVisible, { ...bookVisible, id: 'legacy-id' }] })
    assert.equal(hVisible.rootHash, hHidden.rootHash)
    assert.equal(hVisible.rootHash, hDup.rootHash)
})

test('mergeRemoteBookMeta converges coverHash and coverHlc even for new deleted or coverless books', () => {
    const remoteDeleted = {
        contentHash: 'b1',
        title: 'Book',
        author: '',
        fileName: 'b.epub',
        fileSize: 100,
        mimeType: 'application/epub+zip',
        addedAt: 1000,
        metaHlc: { wall: 1000, counter: 0, node: 'devA' },
        completed: false,
        completedHlc: { wall: 0, counter: 0, node: '' },
        coverHash: 'cov1',
        coverHlc: { wall: 1000, counter: 0, node: 'devA' },
        deleteState: {
            proposedBy: 'devA',
            proposedAt: 2000,
            cancelledAt: 0,
            ackedBy: ['devA'],
            confirmedBy: [],
        },
    }
    const res = mergeRemoteBookMeta(null, remoteDeleted, { myDeviceId: 'devB', now: 2100 })
    assert.equal(res.book.coverHash, 'cov1')
    assert.deepEqual(res.book.coverHlc, { wall: 1000, counter: 0, node: 'devA' })
    assert.equal(res.needsCover, false)
    assert.equal(res.ackAdded, true)

    // Coverless book with non-empty coverHlc still converges via LWW
    const localCoverless = {
        ...res.book,
        hiddenLocally: false,
        deleteState: null,
        coverHash: null,
        coverHlc: { wall: 0, counter: 0, node: '' },
    }
    const remoteCoverless = {
        ...serializeBookMetaForSync(localCoverless),
        coverHash: null,
        coverHlc: { wall: 0, counter: 0, node: 'local' },
    }
    const m1 = mergeRemoteBookMeta(localCoverless, remoteCoverless, { myDeviceId: 'devB', now: 2200 }).book
    const m2 = mergeRemoteBookMeta({ ...localCoverless, coverHlc: remoteCoverless.coverHlc }, serializeBookMetaForSync(localCoverless), { myDeviceId: 'devA', now: 2200 }).book
    assert.equal(bookMetaCanonicalStr(m1), bookMetaCanonicalStr(m2))
})

test('equal-HLC deleted tie-break is commutative for bookmarks, themes, and fonts', () => {
    const hlc = { wall: 1000, counter: 0, node: 'local' }

    const bmLive = { contentHash: 'b1', cfi: 'epubcfi(/6/2)', label: '', chapter: '', fraction: 0, createdAt: 1000, hlc, deleted: false }
    const bmDel = { ...bmLive, deleted: true }
    assert.equal(
        bookmarkCanonicalStr(mergeBookmarkRecord(bmLive, bmDel).record),
        bookmarkCanonicalStr(mergeBookmarkRecord(bmDel, bmLive).record),
    )

    const thLive = { id: 't1', name: 'T', hlc, deleted: false }
    const thDel = { ...thLive, deleted: true }
    assert.equal(
        themeCanonicalStr(mergeThemeRecord(thLive, thDel).record),
        themeCanonicalStr(mergeThemeRecord(thDel, thLive).record),
    )

    const fnLive = { id: 'f1', name: 'F', kind: 'file', blobHash: 'x', blobSize: 1, hlc, deleted: false }
    const fnDel = { ...fnLive, deleted: true }
    assert.equal(
        fontCanonicalStr(mergeFontRecord(fnLive, fnDel).record),
        fontCanonicalStr(mergeFontRecord(fnDel, fnLive).record),
    )
})

test('JS and Rust compute identical rootHash and collection hashes on rich fixture', async () => {
    const jsHashes = await computeStateHashes({
        devices: [
            {
                deviceId: 'devA',
                addedAt: 1000,
                removedAt: 0,
                name: 'Reader A',
                color: '#2e7d32',
                profileHlc: { wall: 1000, counter: 0, node: 'devA' },
                relayUrl: 'https://relay.example/',
                relayUpdatedAt: 1100,
                isGateway: false,
            },
            {
                deviceId: 'devB',
                addedAt: 1200,
                removedAt: 0,
                name: 'GW Client',
                color: '',
                profileHlc: { wall: 1200, counter: 0, node: 'devB' },
                relayUrl: '',
                relayUpdatedAt: 9999,
                isGateway: false,
            },
        ],
        books: [
            {
                contentHash: 'bookhash1',
                title: 'Dune',
                author: 'Frank Herbert',
                fileName: 'dune.epub',
                fileSize: 12345,
                mimeType: 'application/epub+zip',
                addedAt: 2000,
                metaHlc: { wall: 2000, counter: 0, node: 'devA' },
                completed: true,
                completedHlc: { wall: 2500, counter: 1, node: 'devA' },
                coverHash: 'coverhash1',
                coverHlc: { wall: 2000, counter: 0, node: 'devA' },
                deleteState: {
                    proposedBy: 'devA',
                    proposedAt: 3000,
                    cancelledAt: 0,
                    ackedBy: ['devA', 'devB'],
                    confirmedBy: ['devA'],
                },
                hiddenLocally: true,
            },
        ],
        positions: [
            {
                contentHash: 'bookhash1',
                deviceId: 'devA',
                cfi: 'epubcfi(/6/4!/4/2)',
                fraction: 0.42,
                chapter: 'Ch 2',
                locationLabel: '10 / 24',
                readAt: 2100,
                hlc: { wall: 2100, counter: 0, node: 'devA' },
            },
        ],
        bookmarks: [
            {
                contentHash: 'bookhash1',
                cfi: 'epubcfi(/6/4!/4/2[，])',
                label: 'CJK',
                chapter: 'Ch 2',
                fraction: 0.42,
                createdAt: 2200,
                hlc: { wall: 2200, counter: 0, node: 'devA' },
                deleted: false,
            },
            {
                contentHash: 'bookhash1',
                cfi: 'epubcfi(/6/4!/4/2[😀])',
                label: 'Emoji',
                chapter: 'Ch 2',
                fraction: 0.43,
                createdAt: 2201,
                hlc: { wall: 2201, counter: 0, node: 'devA' },
                deleted: false,
            },
        ],
        groupConfig: {
            stunServers: 'stun:stun.example:3478',
            gatewayUrl: 'wss://gw.example/ws',
            hlc: { wall: 1500, counter: 0, node: 'devA' },
        },
    })

    const out = execFileSync(
        'cargo',
        ['test', '--manifest-path', 'sync-gateway/Cargo.toml', 'rich_fixture_cross_language_parity_hash', '--', '--nocapture'],
        { encoding: 'utf8' },
    )
    const match = out.match(/RICH_PARITY root=([0-9a-f]+) devices=([0-9a-f]+) books=([0-9a-f]+) groupConfig=([0-9a-f]+)/)
    assert.ok(match, `Expected RICH_PARITY line in cargo test output, got:\n${out}`)
    assert.equal(jsHashes.rootHash, match[1], 'rootHash mismatch between JS and Rust')
    assert.equal(jsHashes.hashes.devices, match[2], 'devices hash mismatch between JS and Rust')
    assert.equal(jsHashes.hashes.books, match[3], 'books hash mismatch between JS and Rust')
    assert.equal(jsHashes.hashes.groupConfig, match[4], 'groupConfig hash mismatch between JS and Rust')
})

test('cmpStr orders by Unicode code point (matching Rust UTF-8) rather than UTF-16', () => {
    assert.ok(cmpStr('epubcfi(/6/4!/4/2[，])', 'epubcfi(/6/4!/4/2[😀])') < 0)
    assert.ok(cmpStr('epubcfi(/6/4!/4/2[😀])', 'epubcfi(/6/4!/4/2[，])') > 0)
})

test('equal-HLC tie-breaks and canonical hashes converge for completed, devices, and groupConfig', () => {
    const hlc = { wall: 1000, counter: 0, node: 'local' }

    const b1 = {
        contentHash: 'b1',
        title: 'T',
        author: '',
        fileName: 't.epub',
        fileSize: 10,
        mimeType: '',
        addedAt: 1000,
        metaHlc: hlc,
        completed: false,
        completedHlc: hlc,
        coverHash: null,
        coverHlc: { wall: 0, counter: 0, node: '' },
        deleteState: null,
    }
    const b2 = { ...b1, completed: true }
    assert.notEqual(bookMetaCanonicalStr(b1), bookMetaCanonicalStr(b2))
    const m12 = mergeRemoteBookMeta(b1, serializeBookMetaForSync(b2), { myDeviceId: 'devA', now: 1100 }).book
    const m21 = mergeRemoteBookMeta(b2, serializeBookMetaForSync(b1), { myDeviceId: 'devB', now: 1100 }).book
    assert.equal(m12.completed, true)
    assert.equal(m21.completed, true)
    assert.equal(bookMetaCanonicalStr(m12), bookMetaCanonicalStr(m21))

    const d1 = { deviceId: 'devX', addedAt: 1000, removedAt: 0, name: 'Alpha', color: '#111', profileHlc: hlc, relayUrl: '', relayUpdatedAt: 0, isGateway: false }
    const d2 = { ...d1, name: 'Beta', color: '#222' }
    assert.notEqual(deviceCanonicalStr(d1), deviceCanonicalStr(d2))
    const dm12 = mergeDeviceRecord(d1, serializeDeviceForSync(d2)).record
    const dm21 = mergeDeviceRecord(d2, serializeDeviceForSync(d1)).record
    assert.equal(deviceCanonicalStr(dm12), deviceCanonicalStr(dm21))
    assert.equal(dm12.name, 'Beta')
    assert.equal(dm12.color, '#222')

    const gc1 = { stunServers: '', gatewayUrl: 'wss://a.example/ws', hlc: { wall: 0, counter: 0, node: '' } }
    const gc2 = { stunServers: '', gatewayUrl: 'wss://b.example/ws', hlc: { wall: 0, counter: 0, node: '' } }
    assert.notEqual(groupConfigCanonicalStr(gc1), groupConfigCanonicalStr(gc2))
    const gm12 = mergeGroupConfig(gc1, gc2).record
    const gm21 = mergeGroupConfig(gc2, gc1).record
    assert.equal(groupConfigCanonicalStr(gm12), groupConfigCanonicalStr(gm21))
    assert.equal(gm12.gatewayUrl, 'wss://b.example/ws')
})

test('mergeRemoteBookMeta clears stale fullAckDeliveredTo on new delete proposal and preserves coverDataHash', () => {
    const local = {
        id: 'b1',
        contentHash: 'b1',
        title: 'T',
        author: '',
        fileName: 't.epub',
        fileSize: 10,
        mimeType: '',
        addedAt: 1000,
        metaHlc: { wall: 1000, counter: 0, node: 'devA' },
        completed: false,
        completedHlc: { wall: 0, counter: 0, node: '' },
        coverHash: 'oldCov',
        coverHlc: { wall: 1000, counter: 0, node: 'devA' },
        coverDataUrl: 'data:image/webp;base64,AA==',
        coverDataHash: null,
        hiddenLocally: true,
        hasFile: false,
        fullAckDeliveredTo: ['devA'],
        deleteState: { proposedBy: 'devA', proposedAt: 2000, cancelledAt: 0, ackedBy: ['devA', 'devB'], confirmedBy: ['devA', 'devB'] },
    }
    const remote = {
        ...serializeBookMetaForSync(local),
        coverHash: 'newCov',
        coverHlc: { wall: 3000, counter: 0, node: 'devA' },
        deleteState: { proposedBy: 'devA', proposedAt: 4000, cancelledAt: 3000, ackedBy: ['devA'], confirmedBy: [] },
    }
    const res = mergeRemoteBookMeta(local, remote, { myDeviceId: 'devB', now: 4100 })
    assert.deepEqual(res.book.fullAckDeliveredTo, [])
    assert.equal(res.book.coverHash, 'newCov')
    assert.equal(res.book.coverDataHash, 'oldCov')
})
