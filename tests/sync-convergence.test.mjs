import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
    PROTOCOL_VERSION,
    NUM_BUCKETS,
    cmpStr,
    canonicalJson,
    bucketForKey,
    hlcCompare,
    hlcTick,
    hlcTickMonotonic,
    mergeSyncRecord,
    recordCanonicalStr,
    hashSyncRecord,
    computeBucketHash,
    computeRootHash,
    computeSyncStateHashes,
    Keys,
    parseSyncKey,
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
    isBlockedByPurgedBook,
    bookContentHashFromKey,
    findBooksReadyForPurgeStep1,
    computeCompactionDeletes,
    detectFontMime,
    decodeDataUrlToBytes,
    isFontBundleBytes,
    packFontBundle,
    unpackFontBundle,
    packLegacyCssWithDataUrls,
    sha256Hex,
} from '../js/sync-model.js'
import { migrateLegacySnapshotToV6, migrateSyncRecordsV6ToV7, migrateV7ToV8 } from '../js/migrations.js'

test('PROTOCOL_VERSION is 18 and NUM_BUCKETS is 64', () => {
    assert.equal(PROTOCOL_VERSION, 18)
    assert.equal(NUM_BUCKETS, 64)
})

test('cmpStr orders by Unicode code point (matching Rust UTF-8) rather than UTF-16', () => {
    assert.ok(cmpStr('epubcfi(/6/4!/4/2[，])', 'epubcfi(/6/4!/4/2[😀])') < 0)
    assert.ok(cmpStr('epubcfi(/6/4!/4/2[😀])', 'epubcfi(/6/4!/4/2[，])') > 0)
})

test('canonicalJson sorts keys by code point, omits undefined, and normalizes -0', () => {
    assert.equal(
        canonicalJson({
            z: -0,
            a: 1,
            m: 0.42,
            skip: undefined,
            nested: { b: true, a: null },
            emoji: '😀',
            cjk: '，',
        }),
        '{"a":1,"cjk":"，","emoji":"😀","m":0.42,"nested":{"a":null,"b":true},"z":0}',
    )
})

test('mergeSyncRecord is commutative, associative, and idempotent across all payloads', () => {
    const hlc = { wall: 1000, counter: 0, node: 'local' }
    const a = { key: Keys.bookMeta('b1'), hlc, value: { title: 'Alpha', author: 'A', fileName: 'a.epub' } }
    const b = { key: Keys.bookMeta('b1'), hlc, value: { title: 'Beta', author: 'B', fileName: 'b.epub' } }
    const c = { key: Keys.bookMeta('b1'), hlc: { wall: 1000, counter: 1, node: 'devB' }, value: { title: 'Gamma', author: 'C', fileName: 'c.epub' } }

    const ab = mergeSyncRecord(a, b).record
    const ba = mergeSyncRecord(b, a).record
    assert.equal(recordCanonicalStr(ab), recordCanonicalStr(ba))
    assert.equal(ab.value.title, 'Beta')

    const ab_c = mergeSyncRecord(ab, c).record
    const a_bc = mergeSyncRecord(a, mergeSyncRecord(b, c).record).record
    assert.equal(recordCanonicalStr(ab_c), recordCanonicalStr(a_bc))

    const idem = mergeSyncRecord(ab_c, ab_c)
    assert.equal(idem.changed, false)
    assert.equal(recordCanonicalStr(idem.record), recordCanonicalStr(ab_c))
})

test('switching a device from P2P relay to empty GW-Sync relay converges cleanly', () => {
    const p2pRelay = {
        key: Keys.devRelay('devA'),
        hlc: { wall: 1000, counter: 0, node: 'devA' },
        value: { relayUrl: 'https://relay.example/' },
    }
    const gwRelay = {
        key: Keys.devRelay('devA'),
        hlc: hlcTick(p2pRelay.hlc, 'devA', 2000),
        value: { relayUrl: '' },
    }
    const m1 = mergeSyncRecord(p2pRelay, gwRelay).record
    const m2 = mergeSyncRecord(gwRelay, p2pRelay).record
    assert.equal(m1.value.relayUrl, '')
    assert.equal(m2.value.relayUrl, '')
    assert.equal(recordCanonicalStr(m1), recordCanonicalStr(m2))
})

test('parseSyncKey round-trips every key type', () => {
    assert.deepEqual(parseSyncKey(Keys.devMember('devA')), { kind: 'device', deviceId: 'devA', field: 'member' })
    assert.deepEqual(parseSyncKey(Keys.devProfile('devA')), { kind: 'device', deviceId: 'devA', field: 'profile' })
    assert.deepEqual(parseSyncKey(Keys.devRelay('devA')), { kind: 'device', deviceId: 'devA', field: 'relay' })
    assert.deepEqual(parseSyncKey(Keys.bookMeta('h1')), { kind: 'book', contentHash: 'h1', field: 'meta' })
    assert.deepEqual(parseSyncKey(Keys.bookCompleted('h1')), { kind: 'book', contentHash: 'h1', field: 'completed' })
    assert.deepEqual(parseSyncKey(Keys.bookCover('h1')), { kind: 'book', contentHash: 'h1', field: 'cover' })
    assert.deepEqual(parseSyncKey(Keys.bookDelete('h1')), { kind: 'book', contentHash: 'h1', field: 'delete' })
    assert.deepEqual(parseSyncKey(Keys.bookDelAck('h1', 'devA')), { kind: 'bookDelAck', contentHash: 'h1', deviceId: 'devA' })
    assert.deepEqual(parseSyncKey(Keys.position('h1', 'devA')), { kind: 'position', contentHash: 'h1', deviceId: 'devA' })
    assert.deepEqual(parseSyncKey(Keys.bookmark('h1', 'epubcfi(/6/4!/4/2)')), { kind: 'bookmark', contentHash: 'h1', cfi: 'epubcfi(/6/4!/4/2)' })
    assert.deepEqual(parseSyncKey(Keys.theme('t1')), { kind: 'theme', id: 't1' })
    assert.deepEqual(parseSyncKey(Keys.font('f1')), { kind: 'font', id: 'f1' })
    assert.deepEqual(parseSyncKey(Keys.settings('devA')), { kind: 'settings', deviceId: 'devA' })
    assert.deepEqual(parseSyncKey(Keys.groupConfig()), { kind: 'groupConfig' })
})

test('64-bucket Merkle diff + chunked sync converges 4-node multi-gateway cluster with >500 records', async () => {
    const makeNode = () => new Map()
    const put = (node, rec) => {
        const cur = node.get(rec.key) || null
        const { record, changed } = mergeSyncRecord(cur, rec)
        if (changed && record) node.set(record.key, record)
    }

    const syncPair = async (a, b) => {
        const ha = await computeSyncStateHashes([...a.values()])
        const hb = await computeSyncStateHashes([...b.values()])
        if (ha.rootHash === hb.rootHash) return 0

        const wantFromB = []
        const pushToB = []
        for (let i = 0; i < NUM_BUCKETS; i++) {
            if (ha.bucketHashes[i] === hb.bucketHashes[i]) continue
            const keys = new Set([...Object.keys(ha.buckets[i]), ...Object.keys(hb.buckets[i])])
            for (const k of keys) {
                if (ha.buckets[i][k] === hb.buckets[i][k]) continue
                if (hb.buckets[i][k]) wantFromB.push(k)
                if (ha.buckets[i][k]) pushToB.push(a.get(k))
            }
        }
        // Chunked pull & push (batch size 200)
        for (let i = 0; i < wantFromB.length; i += 200) {
            for (const k of wantFromB.slice(i, i + 200)) put(a, b.get(k))
        }
        for (let i = 0; i < pushToB.length; i += 200) {
            for (const r of pushToB.slice(i, i + 200)) put(b, r)
        }
        return wantFromB.length + pushToB.length
    }

    // Topology: clientA <-> gw1 <-> gw2 <-> clientB
    const clientA = makeNode()
    const gw1 = makeNode()
    const gw2 = makeNode()
    const clientB = makeNode()

    // Seed 520 records across clientA and clientB including concurrent edits & global delete tombstones
    for (let i = 0; i < 260; i++) {
        put(clientA, {
            key: Keys.bookMeta(`book${i}`),
            hlc: { wall: 1000 + i, counter: 0, node: 'clientA' },
            value: { title: `Book A ${i}`, author: 'Auth', fileName: `b${i}.epub`, fileSize: 100 + i, mimeType: 'application/epub+zip', addedAt: 1000 + i },
        })
        put(clientB, {
            key: Keys.bookmark(`book${i}`, `epubcfi(/6/${i})`),
            hlc: { wall: 2000 + i, counter: 0, node: 'clientB' },
            value: { label: '', chapter: `Ch ${i}`, fraction: 0.25, createdAt: 2000 + i, deleted: i % 5 === 0 },
        })
    }
    // Global delete on book0 acked by clientA & gw1, clientB & gw2 (no purge deadlock!)
    put(clientA, {
        key: Keys.bookDelete('book0'),
        hlc: { wall: 5000, counter: 0, node: 'clientA' },
        value: { proposedBy: 'clientA', proposedAt: 5000, cancelledAt: 0 },
    })
    put(clientA, { key: Keys.bookDelAck('book0', 'clientA'), hlc: { wall: 5000, counter: 0, node: 'clientA' }, value: { proposalKey: 'clientA:5000', acked: true } })
    put(gw1, { key: Keys.bookDelAck('book0', 'gw1'), hlc: { wall: 5001, counter: 0, node: 'gw1' }, value: { proposalKey: 'clientA:5000', acked: true } })
    put(gw2, { key: Keys.bookDelAck('book0', 'gw2'), hlc: { wall: 5002, counter: 0, node: 'gw2' }, value: { proposalKey: 'clientA:5000', acked: true } })
    put(clientB, { key: Keys.bookDelAck('book0', 'clientB'), hlc: { wall: 5003, counter: 0, node: 'clientB' }, value: { proposalKey: 'clientA:5000', acked: true } })

    // Run 2 rounds of chain sync: A<->GW1, B<->GW2, GW1<->GW2, A<->GW1, B<->GW2
    await syncPair(clientA, gw1)
    await syncPair(clientB, gw2)
    await syncPair(gw1, gw2)
    await syncPair(clientA, gw1)
    await syncPair(clientB, gw2)

    const [ha, hgw1, hgw2, hb] = await Promise.all([
        computeSyncStateHashes([...clientA.values()]),
        computeSyncStateHashes([...gw1.values()]),
        computeSyncStateHashes([...gw2.values()]),
        computeSyncStateHashes([...clientB.values()]),
    ])
    assert.equal(ha.rootHash, hgw1.rootHash)
    assert.equal(hgw1.rootHash, hgw2.rootHash)
    assert.equal(hgw2.rootHash, hb.rootHash)
    // Subsequent sync is 0 work (1-RTT fast path)
    assert.equal(await syncPair(clientA, gw1), 0)
    assert.equal(await syncPair(gw1, gw2), 0)
    assert.equal(await syncPair(clientB, gw2), 0)
})

test('JS and Rust compute identical v10 rootHash, buckets, and groupId on rich fixture', async () => {
    const records = [
        { key: Keys.devMember('devA'), hlc: { wall: 1000, counter: 0, node: 'devA' }, value: { active: true } },
        { key: Keys.devProfile('devA'), hlc: { wall: 1000, counter: 0, node: 'devA' }, value: { name: 'Reader A', color: '#2e7d32', isGateway: false } },
        { key: Keys.devRelay('devA'), hlc: { wall: 1100, counter: 0, node: 'devA' }, value: { relayUrl: 'https://relay.example/' } },
        { key: Keys.devRelay('devB'), hlc: { wall: 1200, counter: 0, node: 'devB' }, value: { relayUrl: '' } },
        {
            key: Keys.bookMeta('bookhash1'),
            hlc: { wall: 2000, counter: 0, node: 'devA' },
            value: {
                title: 'Dune',
                author: 'Frank Herbert',
                fileName: 'dune.epub',
                fileSize: 12345,
                mimeType: 'application/epub+zip',
                addedAt: 2000,
            },
        },
        { key: Keys.bookCompleted('bookhash1'), hlc: { wall: 2500, counter: 1, node: 'devA' }, value: { completed: true } },
        { key: Keys.bookCover('bookhash1'), hlc: { wall: 2000, counter: 0, node: 'devA' }, value: { coverHash: 'coverhash1' } },
        {
            key: Keys.position('bookhash1', 'devA'),
            hlc: { wall: 2100, counter: 0, node: 'devA' },
            value: {
                cfi: 'epubcfi(/6/4!/4/2)',
                fraction: 0.42,
                chapter: 'Ch 2',
                locationLabel: '10 / 24',
                readAt: 2100,
            },
        },
        {
            key: Keys.bookmark('bookhash1', 'epubcfi(/6/4!/4/2[，])'),
            hlc: { wall: 2200, counter: 0, node: 'devA' },
            value: { label: 'CJK', chapter: 'Ch 2', fraction: 0, createdAt: 2200, deleted: false },
        },
        {
            key: Keys.bookmark('bookhash1', 'epubcfi(/6/4!/4/2[😀])'),
            hlc: { wall: 2201, counter: 0, node: 'devA' },
            value: { label: 'Emoji', chapter: 'Ch 2', fraction: 1, createdAt: 2201, deleted: false },
        },
        {
            key: Keys.groupConfig(),
            hlc: { wall: 1500, counter: 0, node: 'devA' },
            value: { stunServers: 'stun:stun.example:3478', gatewayUrl: 'wss://gw.example/ws' },
        },
    ]

    const jsHashes = await computeSyncStateHashes(records)
    const jsDerivedGid = await deriveInitialGroupId(['devB', 'devA'])
    const out = execFileSync(
        'cargo',
        ['test', '--manifest-path', 'sync-gateway/Cargo.toml', 'rich_fixture_cross_language_parity_hash', '--', '--nocapture'],
        { encoding: 'utf8' },
    )
    const match = out.match(/RICH_PARITY_V10 root=([0-9a-f]+) b0=([0-9a-f]*) b_cjk=(\d+) b_emoji=(\d+) gid=([0-9a-f]+)/)
    assert.ok(match, `Expected RICH_PARITY_V10 line in cargo test output, got:\n${out}`)
    assert.equal(jsHashes.rootHash, match[1], 'rootHash mismatch between JS and Rust')
    assert.equal(jsHashes.bucketHashes[0], match[2], 'bucket 0 hash mismatch between JS and Rust')
    assert.equal(bucketForKey('bm:bookhash1:epubcfi(/6/4!/4/2[，])'), Number(match[3]), 'CJK bucket mismatch')
    assert.equal(bucketForKey('bm:bookhash1:epubcfi(/6/4!/4/2[😀])'), Number(match[4]), 'Emoji bucket mismatch')
    assert.equal(jsDerivedGid, match[5], 'deriveInitialGroupId mismatch between JS and Rust')
})

test('hlcTickMonotonic stays strictly increasing under backward wall-clock skew', () => {
    const h1 = hlcTickMonotonic(null, null, 'devA', 5000)
    const h2 = hlcTickMonotonic(h1, null, 'devA', 4000)
    const h3 = hlcTickMonotonic(h2, { wall: 4999, counter: 5, node: 'devB' }, 'devA', 3000)
    assert.ok(hlcCompare(h2, h1) > 0)
    assert.ok(hlcCompare(h3, h2) > 0)
    assert.equal(h3.wall, 5000)
    assert.equal(h3.counter, 2)
})

test('genCompare orders (gen, genId) deterministically for split-brain rollovers', () => {
    assert.ok(genCompare({ gen: 1, genId: 'z' }, { gen: 2, genId: 'a' }) < 0)
    assert.ok(genCompare({ gen: 2, genId: 'devA:100' }, { gen: 2, genId: 'devB:100' }) < 0)
    assert.equal(genCompare({ gen: 2, genId: 'devA:100' }, { gen: 2, genId: 'devA:100' }), 0)
})

test('3-node cluster compacts single-key tombstones & 2-step books without resurrection', async () => {
    const makePeer = (id, groupId) => ({
        id,
        records: new Map(),
        lastLocalHlc: null,
        gcState: normalizeGcState({ groupId, gen: 1, genId: '' }),
    })

    const writeLocal = (node, key, value, now) => {
        const existing = node.records.get(key) || null
        const hlc = hlcTickMonotonic(node.lastLocalHlc, existing?.hlc, node.id, now)
        const { record, changed } = mergeSyncRecord(existing, { key, hlc, value })
        if (changed && record) {
            node.records.set(key, record)
            node.lastLocalHlc = record.hlc
            node.gcState = recordSelfLocalWrite(node.gcState, node.id, record.hlc).state
        }
        return record
    }

    const activeIdsOf = node => {
        const out = []
        for (const r of node.records.values()) {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'device' && p.field === 'member' && r.value?.active) out.push(p.deviceId)
        }
        return out
    }

    const applyIncoming = (node, incoming) => {
        const myFloor = computeCompactedFloor(node.gcState, node.id)
        const purgedDeletes = new Map()
        for (const r of node.records.values()) {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'book' && p.field === 'delete' && r.value?.purged) {
                purgedDeletes.set(p.contentHash, r)
            }
        }
        for (const rec of incoming) {
            const p = parseSyncKey(rec.key)
            if (p?.kind === 'book' && p.field === 'delete') {
                const { record: winner } = mergeSyncRecord(node.records.get(rec.key) || null, rec)
                if (winner?.value?.purged) purgedDeletes.set(p.contentHash, winner)
                else purgedDeletes.delete(p.contentHash)
            }
        }
        for (const rec of incoming) {
            const local = node.records.get(rec.key) || null
            if (!local && isHlcAtOrBelowFloor(rec.hlc, myFloor)) continue
            const ch = bookContentHashFromKey(rec.key)
            if (ch && purgedDeletes.has(ch) && isBlockedByPurgedBook(rec, purgedDeletes.get(ch))) continue
            const { record, changed } = mergeSyncRecord(local, rec)
            if (changed && record) node.records.set(record.key, record)
        }
    }

    const runCompaction = (node, now) => {
        const active = activeIdsOf(node)
        const { state: nextGc, stable } = advanceGcFloor(node.gcState, active)
        node.gcState = nextGc
        for (const { contentHash, deleteRecord } of findBooksReadyForPurgeStep1([...node.records.values()], active, stable)) {
            let maxBookHlc = deleteRecord.hlc
            for (const r of node.records.values()) {
                if (bookContentHashFromKey(r.key) === contentHash && hlcCompare(r.hlc, maxBookHlc) > 0) {
                    maxBookHlc = r.hlc
                }
            }
            const hlc = hlcTickMonotonic(node.lastLocalHlc, maxBookHlc, node.id, now)
            const { record, changed } = mergeSyncRecord(deleteRecord, {
                key: Keys.bookDelete(contentHash),
                hlc,
                value: { ...deleteRecord.value, purged: true },
            })
            if (changed && record) {
                node.records.set(record.key, record)
                node.lastLocalHlc = record.hlc
                node.gcState = recordSelfLocalWrite(node.gcState, node.id, record.hlc).state
            }
        }
        const toDel = computeCompactionDeletes([...node.records.values()], node.gcState.gcFloor)
        for (const k of toDel) node.records.delete(k)
        return toDel.length
    }

    const syncNodes = async (a, b, now) => {
        // Exchange gcState (SYNC_HELLO)
        a.gcState = mergeGcStateSameGen(a.gcState, b.gcState, a.id).state
        b.gcState = mergeGcStateSameGen(b.gcState, a.gcState, b.id).state
        runCompaction(a, now)
        runCompaction(b, now)

        let ha = await computeSyncStateHashes([...a.records.values()])
        let hb = await computeSyncStateHashes([...b.records.values()])

        if (ha.rootHash !== hb.rootHash) {
            const bFloor = computeCompactedFloor(b.gcState, b.id)
            const aFloor = computeCompactedFloor(a.gcState, a.id)
            const pushToB = []
            const pushToA = []
            for (const [k, rec] of a.records.entries()) {
                if (!b.records.has(k) && isHlcAtOrBelowFloor(rec.hlc, bFloor)) {
                    a.records.delete(k)
                } else {
                    pushToB.push(rec)
                }
            }
            for (const [k, rec] of b.records.entries()) {
                if (!a.records.has(k) && isHlcAtOrBelowFloor(rec.hlc, aFloor)) {
                    b.records.delete(k)
                } else {
                    pushToA.push(rec)
                }
            }
            applyIncoming(b, pushToB)
            applyIncoming(a, pushToA)
            ha = await computeSyncStateHashes([...a.records.values()])
            hb = await computeSyncStateHashes([...b.records.values()])
        }

        if (ha.rootHash === hb.rootHash) {
            a.gcState = advanceSelfSeenFromPeer(a.gcState, a.id, b.id, b.gcState).state
            b.gcState = advanceSelfSeenFromPeer(b.gcState, b.id, a.id, a.gcState).state
            runCompaction(a, now)
            runCompaction(b, now)
        }
    }

    const gid = 'group-test-1'
    const A = makePeer('devA', gid)
    const G = makePeer('gw1', gid)
    const B = makePeer('devB', gid)

    // Pair all 3 devices
    for (const dev of ['devA', 'gw1', 'devB']) {
        writeLocal(A, Keys.devMember(dev), { active: true }, 1000)
    }
    // Live book1, book2, bookmark, theme
    writeLocal(A, Keys.bookMeta('book1'), { title: 'Dune', author: 'FH', fileName: 'dune.epub', fileSize: 100, mimeType: '', addedAt: 1000 }, 1010)
    writeLocal(A, Keys.bookMeta('book2'), { title: 'Foundation', author: 'IA', fileName: 'f.epub', fileSize: 100, mimeType: '', addedAt: 1011 }, 1011)
    writeLocal(A, Keys.bookmark('book1', 'cfi1'), { label: 'L1', chapter: 'C1', fraction: 0.1, createdAt: 1012, deleted: false }, 1012)
    writeLocal(A, Keys.theme('t1'), { name: 'Custom', deleted: false }, 1013)

    // Converge initial state
    await syncNodes(A, G, 1100)
    await syncNodes(B, G, 1101)
    await syncNodes(A, G, 1102)
    await syncNodes(B, G, 1103)

    // Delete bookmark, theme, and propose global delete on book2
    writeLocal(B, Keys.bookmark('book1', 'cfi1'), { label: 'L1', chapter: 'C1', fraction: 0.1, createdAt: 1012, deleted: true }, 2000)
    writeLocal(A, Keys.theme('t1'), { name: 'Custom', deleted: true }, 2001)
    writeLocal(A, Keys.bookDelete('book2'), { proposedBy: 'devA', proposedAt: 2005, cancelledAt: 0 }, 2005)
    writeLocal(A, Keys.bookDelAck('book2', 'devA'), { proposalKey: 'devA:2005', acked: true }, 2006)
    writeLocal(G, Keys.bookDelAck('book2', 'gw1'), { proposalKey: 'devA:2005', acked: true }, 2007)

    // Sync without B's ack -> single-key tombstones purge, but book2 MUST NOT purge yet!
    for (let r = 0; r < 3; r++) {
        await syncNodes(A, G, 2100 + r)
        await syncNodes(B, G, 2110 + r)
    }
    assert.equal(A.records.has(Keys.bookmark('book1', 'cfi1')), false, 'deleted bookmark should be purged')
    assert.equal(B.records.has(Keys.theme('t1')), false, 'deleted theme should be purged')
    assert.equal(A.records.has(Keys.bookMeta('book2')), true, 'book2 must NOT purge before B acks')

    // Now B acks book2 deletion -> 2-step purge drops all book2 keys cleanly!
    writeLocal(B, Keys.bookDelAck('book2', 'devB'), { proposalKey: 'devA:2005', acked: true }, 3000)
    for (let r = 0; r < 5; r++) {
        await syncNodes(A, G, 3100 + r)
        await syncNodes(B, G, 3110 + r)
    }
    for (const node of [A, G, B]) {
        assert.equal(node.records.has(Keys.bookMeta('book2')), false, `${node.id} should purge book2 meta`)
        assert.equal(node.records.has(Keys.bookDelete('book2')), false, `${node.id} should purge book2 delete tombstone`)
        assert.equal(node.records.has(Keys.bookDelAck('book2', 'devA')), false, `${node.id} should purge book2 delack`)
        assert.equal(node.records.has(Keys.bookMeta('book1')), true, `${node.id} must retain live book1`)
    }
    const [ha, hg, hb] = await Promise.all([
        computeSyncStateHashes([...A.records.values()]),
        computeSyncStateHashes([...G.records.values()]),
        computeSyncStateHashes([...B.records.values()]),
    ])
    assert.equal(ha.rootHash, hg.rootHash)
    assert.equal(hg.rootHash, hb.rootHash)

    // Anti-resurrection test: remove B while offline, delete another bookmark on A,
    // compact on {A, G}, then re-add B holding stale pre-delete bookmark + new offline bookmark
    writeLocal(B, Keys.bookmark('book1', 'cfi_old'), { label: 'Old', chapter: 'C1', fraction: 0.2, createdAt: 4000, deleted: false }, 4000)
    for (let r = 0; r < 3; r++) {
        await syncNodes(B, G, 4100 + r)
        await syncNodes(A, G, 4110 + r)
    }
    // Remove B while B is offline
    writeLocal(A, Keys.devMember('devB'), { active: false }, 5000)
    writeLocal(A, Keys.bookmark('book1', 'cfi_old'), { label: 'Old', chapter: 'C1', fraction: 0.2, createdAt: 4000, deleted: true }, 5001)
    for (let r = 0; r < 3; r++) {
        await syncNodes(A, G, 5100 + r)
    }
    assert.equal(A.records.has(Keys.bookmark('book1', 'cfi_old')), false, 'cfi_old should be compacted on {A, G}')

    // While offline, B creates a genuinely new bookmark cfi_new
    writeLocal(B, Keys.bookmark('book1', 'cfi_new'), { label: 'New', chapter: 'C2', fraction: 0.5, createdAt: 5500, deleted: false }, 5500)
    assert.equal(B.records.has(Keys.bookmark('book1', 'cfi_old')), true, 'stale B still holds pre-delete cfi_old')

    // Re-add B and sync with A
    writeLocal(A, Keys.devMember('devB'), { active: true }, 6000)
    await syncNodes(A, B, 6010)
    await syncNodes(A, B, 6011)
    assert.equal(A.records.has(Keys.bookmark('book1', 'cfi_old')), false, 'cfi_old MUST NOT resurrect on A')
    assert.equal(B.records.has(Keys.bookmark('book1', 'cfi_old')), false, 'stale cfi_old must be dropped on B')
    assert.equal(A.records.has(Keys.bookmark('book1', 'cfi_new')), true, 'genuine offline cfi_new must be preserved on A')

    // Brand-new device E joins after compaction (seen = 0 => compactedFloor = 0):
    // must receive live book1 authored before gcFloor without falsely dropping it!
    const E = makePeer('devE', gid)
    writeLocal(A, Keys.devMember('devE'), { active: true }, 7000)
    await syncNodes(E, A, 7010)
    await syncNodes(E, A, 7011)
    assert.equal(E.records.has(Keys.bookMeta('book1')), true, 'brand-new device E must receive live book1')
    assert.equal(E.records.has(Keys.bookmark('book1', 'cfi_new')), true, 'brand-new device E must receive cfi_new')
    assert.equal(E.records.has(Keys.bookmark('book1', 'cfi_old')), false, 'brand-new device E must not have purged cfi_old')
})

test('compact gcState encoding uses min-base deltas, round-trips losslessly, and matches Rust byte-for-byte + gcHash', async () => {
    const gcFloor = {
        devA: { wall: 1000, counter: 0, node: 'devA' },
        devB: { wall: 2000, counter: 2, node: 'devB' },
        devC: { wall: 3000, counter: 0, node: 'devC' },
        local: { wall: 500, counter: 0, node: 'local' },
    }
    const abRow = {
        ...gcFloor,
        devA: { wall: 1500, counter: 1, node: 'devA' },
        devB: { wall: 2500, counter: 0, node: 'devB' },
    }
    const dRow = {
        devA: gcFloor.devA,
        devB: gcFloor.devB,
        devC: gcFloor.devC,
    }
    const eRow = {
        devE: { wall: 9000, counter: 0, node: 'devE' },
    }
    const state = {
        groupId: 'grp-compact-1',
        gen: 2,
        genId: 'devA:999',
        seenMatrix: {
            devA: abRow,
            devB: abRow,
            devC: { ...gcFloor },
            devD: dRow,
            devE: eRow,
        },
        gcFloor,
    }

    const encoded = encodeGcState(state)
    // Verify base = min wall (500) and floor entries are deltas from base
    assert.equal(encoded.base, 500)
    // nodes = ['devA', 'devB', 'devC', 'devD', 'devE', 'local']
    assert.deepEqual(encoded.floor, [500, [1500, 2], 2500, null, null, 0])
    // Verify lossless round-trip
    assert.deepEqual(normalizeGcState(encoded), state)
    // Legacy v10 verbose format still decodes identically
    assert.deepEqual(normalizeGcState(state), state)

    // Verify exact JS <-> Rust parity on compact wire JSON, static-meta gc.id, AND frozen retired origins
    const jsGcHash = await computeGcStateHash(state)
    const withRetiredFloor = {
        devA: { wall: 1798196361568, counter: 0, node: 'devA' },
        devB: { wall: 1798195877104, counter: 0, node: 'devB' },
        retOld: { wall: 1797821059988, counter: 0, node: 'retOld' },
        retLocal: { wall: 1798051509991, counter: 2, node: 'retLocal' },
    }
    const withRetired = {
        groupId: 'grp-frozen',
        gen: 1,
        genId: '',
        gcFloor: withRetiredFloor,
        seenMatrix: {
            devA: { ...withRetiredFloor, devA: { wall: 1798224526959, counter: 0, node: 'devA' } },
            devB: { ...withRetiredFloor },
        },
    }
    const jsFrozenHash = await computeGcStateHash(withRetired)
    const jsFrozenData = encodeGcData(withRetired)
    assert.equal(jsFrozenData.floor.length, 2, 'retired origins should be excluded from inline floor')
    assert.equal(jsFrozenData.base, 1798195877104, 'base should ignore frozen retired origins')
    assert.deepEqual(decodeGcDataWithMeta(jsFrozenData, withRetired), withRetired)

    // Updating an active device keeps gc.id unchanged; mutating a frozen origin changes gc.id
    const withRetiredEdited = {
        ...withRetired,
        seenMatrix: {
            ...withRetired.seenMatrix,
            devB: { ...withRetired.seenMatrix.devB, devB: { wall: 1798225000000, counter: 0, node: 'devB' } },
        },
    }
    assert.equal(await computeGcStateHash(withRetiredEdited), jsFrozenHash)
    assert.deepEqual(decodeGcDataWithMeta(encodeGcData(withRetiredEdited), withRetired), withRetiredEdited)

    const onlyFrozen = {
        groupId: 'grp-only-frozen',
        gen: 1,
        genId: '',
        gcFloor: { ret1: { wall: 5000, counter: 0, node: 'ret1' } },
        seenMatrix: { devA: { ret1: { wall: 5000, counter: 0, node: 'ret1' } } },
    }
    assert.deepEqual(decodeGcDataWithMeta(encodeGcData(onlyFrozen), onlyFrozen), onlyFrozen)

    const out = execFileSync(
        'cargo',
        ['test', '--manifest-path', 'sync-gateway/Cargo.toml', 'compact_gc_state_roundtrip_legacy_and_parity', '--', '--nocapture'],
        { encoding: 'utf8' },
    )
    const match = out.match(/COMPACT_GC_PARITY_V17 hash=([0-9a-f]+) fhash=([0-9a-f]+) fdata=(\{[^\r\n]+\}) json=(\{[^\r\n]+\})/)
    assert.ok(match, `Expected COMPACT_GC_PARITY_V17 line in cargo output, got:\n${out}`)
    assert.equal(jsGcHash, match[1], 'gc.id mismatch between JS and Rust')
    assert.equal(jsFrozenHash, match[2], 'frozen gc.id mismatch between JS and Rust')
    assert.equal(canonicalJson(jsFrozenData), match[3], 'frozen inline gcData mismatch between JS and Rust')
    assert.equal(canonicalJson(encoded), match[4], 'Compact gcState JSON mismatch between JS and Rust')

    // Mutating timestamps with the same {groupId, gen, genId, nodes} keeps gcHash unchanged
    // and round-trips losslessly through inline encodeGcData + decodeGcDataWithMeta
    const updatedState = {
        ...state,
        seenMatrix: {
            ...state.seenMatrix,
            devA: { ...state.seenMatrix.devA, devA: { wall: 9999, counter: 3, node: 'devA' } },
        },
    }
    assert.equal(await computeGcStateHash(updatedState), jsGcHash)
    const inlineGc = encodeGcData(updatedState)
    assert.equal('nodes' in inlineGc, false)
    assert.equal('groupId' in inlineGc, false)
    assert.deepEqual(decodeGcDataWithMeta(inlineGc, state), updatedState)

    // Adding a new node changes gcHash (triggers GET_GC_STATE)
    const expandedState = {
        ...state,
        seenMatrix: {
            ...state.seenMatrix,
            devNew: { devNew: { wall: 10000, counter: 0, node: 'devNew' } },
        },
    }
    assert.notEqual(await computeGcStateHash(expandedState), jsGcHash)

    // Edge cases: empty state and zero-wall non-empty-node HLC
    const emptyEncoded = encodeGcState(normalizeGcState(null))
    assert.deepEqual(emptyEncoded, { groupId: '', gen: 1 })
    assert.deepEqual(normalizeGcState(emptyEncoded), { groupId: '', gen: 1, genId: '', seenMatrix: {}, gcFloor: {} })

    const zeroWallState = {
        groupId: 'grp-edge',
        gen: 1,
        genId: '',
        seenMatrix: { devA: { devA: { wall: 0, counter: 0, node: 'devA' } } },
        gcFloor: {},
    }
    assert.deepEqual(normalizeGcState(encodeGcState(zeroWallState)), zeroWallState)

    // Retired-row pruning removes retired rows while keeping self and gcFloor
    const pruned = pruneRetiredSeenRows(state, ['devD', 'devA'], 'devA')
    assert.equal(pruned.changed, true)
    assert.equal(Boolean(pruned.state.seenMatrix.devA), true)
    assert.equal(Boolean(pruned.state.seenMatrix.devD), false)
    assert.deepEqual(pruned.state.gcFloor, state.gcFloor)

    // Size benchmark: realistic 6-device cluster with 64-char hex EndpointIds
    const ids = Array.from({ length: 6 }, (_, i) => i.toString(16).repeat(64))
    const bigFloor = {}
    for (let i = 0; i < ids.length; i++) {
        bigFloor[ids[i]] = { wall: 1735149000000 + i * 1000, counter: 0, node: ids[i] }
    }
    const converged = {
        groupId: 'a1b2c3d4e5f67890',
        gen: 1,
        genId: '',
        gcFloor: bigFloor,
        seenMatrix: Object.fromEntries(ids.map(id => [id, { ...bigFloor }])),
    }
    const encodedBig = encodeGcState(converged)
    assert.equal(encodedBig.base, 1735149000000)
    assert.deepEqual(encodedBig.floor, [0, 1000, 2000, 3000, 4000, 5000])
    const verboseBytes = JSON.stringify(converged).length
    const compactBytes = JSON.stringify(encodedBig).length
    assert.ok(compactBytes * 12 < verboseBytes, `Expected >12x reduction, got ${verboseBytes} -> ${compactBytes}`)
    assert.deepEqual(normalizeGcState(encodedBig), converged)
})

test('binary font MIME detection, data URL decoding, and ERFB v1 bundle round-trip', () => {
    assert.equal(detectFontMime(new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0])), 'font/woff2')
    assert.equal(detectFontMime(new Uint8Array([0x77, 0x4f, 0x46, 0x46, 0])), 'font/woff')
    assert.equal(detectFontMime(new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 0])), 'font/otf')
    assert.equal(detectFontMime(new Uint8Array([0x00, 0x01, 0x00, 0x00, 0])), 'font/ttf')
    assert.equal(detectFontMime(new Uint8Array([0xde, 0xad, 0xbe, 0xef])), 'application/octet-stream')

    const woff2A = new Uint8Array(2048)
    woff2A.set([0x77, 0x4f, 0x46, 0x32], 0)
    for (let i = 4; i < woff2A.length; i++) woff2A[i] = (i * 31) & 0xff

    const woff2B = new Uint8Array(1024)
    woff2B.set([0x4f, 0x54, 0x54, 0x4f], 0)
    for (let i = 4; i < woff2B.length; i++) woff2B[i] = (i * 17 + 7) & 0xff

    const b64A = Buffer.from(woff2A).toString('base64')
    const b64B = Buffer.from(woff2B).toString('base64')

    const decodedA = decodeDataUrlToBytes(`data:font/woff2;base64,${b64A}`)
    assert.equal(decodedA.mimeType, 'font/woff2')
    assert.deepEqual(decodedA.bytes, woff2A)

    const legacyCss = [
        `@font-face { font-family: 'TestFont'; font-weight: 400; src: url(data:font/woff2;base64,${b64A}) format('woff2'); }`,
        `@font-face { font-family: 'TestFont'; font-weight: 400; font-style: normal; src: url("data:font/woff2;base64,${b64A}") format('woff2'); }`,
        `@font-face { font-family: 'TestFont'; font-weight: 700; src: url('data:application/octet-stream;base64,${b64B}') format('opentype'); }`,
    ].join('\n')

    const packed = packLegacyCssWithDataUrls(legacyCss)
    assert.equal(packed.assetCount, 2, 'identical data URLs should be deduplicated')
    assert.equal(isFontBundleBytes(packed.bytes), true)
    assert.ok(
        packed.bytes.byteLength < legacyCss.length * 0.6,
        `Expected ERFB bundle (${packed.bytes.byteLength}B) to be much smaller than legacy Base64 CSS (${legacyCss.length}B)`,
    )

    const unpacked = unpackFontBundle(packed.bytes)
    assert.ok(unpacked)
    assert.equal(unpacked.assets.length, 2)
    assert.equal(unpacked.assets[0].mimeType, 'font/woff2')
    assert.deepEqual(unpacked.assets[0].bytes, woff2A)
    assert.equal(unpacked.assets[1].mimeType, 'font/otf')
    assert.deepEqual(unpacked.assets[1].bytes, woff2B)
    assert.ok(unpacked.css.includes('url("__ERFB_0__")'))
    assert.ok(unpacked.css.includes('url("__ERFB_1__")'))
    assert.ok(!unpacked.css.includes('data:'))

    // Direct pack/unpack sanity
    const direct = packFontBundle('@font-face { src: url("__ERFB_0__"); }', [{ bytes: woff2A, mimeType: 'font/woff2' }])
    const directUnpacked = unpackFontBundle(direct)
    assert.equal(directUnpacked.css, '@font-face { src: url("__ERFB_0__"); }')
    assert.deepEqual(directUnpacked.assets[0].bytes, woff2A)
})

test('migrateLegacySnapshotToV6 consolidates v1..v5 legacy stores into zero-duplication out-of-line v6 stores', async () => {
    const epubBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6])
    const expectedHash = await sha256Hex(epubBytes)
    const epubBlob = new Blob([epubBytes], { type: 'application/epub+zip' })

    const coverBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 20, 30, 40])
    const expectedCoverHash = await sha256Hex(coverBytes)
    const coverDataUrl = `data:image/png;base64,${Buffer.from(coverBytes).toString('base64')}`

    const fontBytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 9, 8, 7, 6, 5])
    const expectedFontHash = await sha256Hex(fontBytes)
    const fontDataUrl = `data:font/woff2;base64,${Buffer.from(fontBytes).toString('base64')}`
    const legacyFontHash = await sha256Hex(fontDataUrl)

    const googleCss = `@font-face { font-family: 'Literata'; src: url(${fontDataUrl}); }`
    const legacyCssHash = await sha256Hex(googleCss)

    const snapshot = {
        settings: [
            ['reader', {
                key: 'reader',
                value: {
                    fontSize: 20,
                    marginX: 8,
                    marginY: 5,
                    fontFamily: 'custom',
                    customFontName: 'MyFont',
                    customFontDataUrl: fontDataUrl,
                    customThemes: [{ id: 't1', name: 'Warm', bg: '#f4ecd8', fg: '#3b2f2f' }],
                    customFonts: [],
                    _fontsMigrated: true,
                },
            }],
            ['sync', {
                key: 'sync',
                value: {
                    enabled: true,
                    endpointId: 'devSelf',
                    deviceName: 'My Reader',
                },
            }],
            ['groupConfig', {
                key: 'groupConfig',
                value: {
                    stunServers: 'stun:s.example:3478',
                    gatewayUrl: 'wss://gw.example/ws',
                    hlc: { wall: 5000, counter: 0, node: 'devSelf' },
                },
            }],
        ],
        books: [
            ['legacy-book-id', {
                id: 'legacy-book-id',
                title: 'Legacy Book',
                author: 'Ada',
                fileName: 'legacy.epub',
                fileBlob: epubBlob,
                coverDataUrl,
                addedAt: 1000,
                lastOpenedAt: 2000,
                deviceStates: {
                    local: { cfi: 'epubcfi(/6/4)', fraction: 0.25, chapter: 'Ch 1', updatedAt: 1500 },
                },
                bookmarks: [
                    { cfi: 'epubcfi(/6/4!/2)', label: 'Note', chapter: 'Ch 1', fraction: 0.25, createdAt: 1600 },
                ],
                bookmarkTombstones: {
                    'epubcfi(/6/2!/1)': 1700,
                },
            }],
            ['dup-book-id', {
                id: 'dup-book-id',
                contentHash: expectedHash,
                title: 'Duplicate Stub',
                hasFile: false,
                hiddenLocally: true,
                addedAt: 900,
            }],
        ],
        bookFiles: [],
        positions: [],
        bookmarks: [],
        devices: [
            ['devPeer', {
                deviceId: 'devPeer',
                addedAt: 1000,
                removedAt: 0,
                name: 'Phone',
                color: '#2e7d32',
                lastSeenAt: 9999,
            }],
        ],
        syncPeers: [
            ['devOldPeer', {
                endpointId: 'devOldPeer',
                addedAt: 800,
                removedAt: 0,
                name: 'Tablet',
                lastSeenAt: 4444,
            }],
        ],
        themes: [],
        fonts: [
            ['f-file', { id: 'f-file', name: 'MyFont', kind: 'file', blobHash: legacyFontHash, blobSize: fontDataUrl.length, hlc: { wall: 1000, counter: 0, node: 'devSelf' }, deleted: false }],
            ['f-css', { id: 'f-css', name: 'Literata', kind: 'css', blobHash: legacyCssHash, blobSize: googleCss.length, hlc: { wall: 1001, counter: 0, node: 'devSelf' }, deleted: false }],
        ],
        fontBlobs: [
            [legacyFontHash, { blobHash: legacyFontHash, payload: fontDataUrl }],
            [legacyCssHash, { blobHash: legacyCssHash, payload: googleCss }],
            ['orphan-font-hash', { blobHash: 'orphan-font-hash', payload: 'orphan' }],
        ],
        coverBlobs: [
            ['orphan-cover-hash', { coverHash: 'orphan-cover-hash', dataUrl: coverDataUrl, mimeType: 'image/png' }],
        ],
        deviceSettings: [],
        syncRecords: [
            [`pos:${expectedHash}:local`, {
                key: `pos:${expectedHash}:local`,
                seq: 1,
                hlc: { wall: 1200, counter: 0, node: 'local' },
                value: { cfi: 'epubcfi(/6/2)', fraction: 0.1, chapter: 'Intro', locationLabel: '', readAt: 1200 },
            }],
        ],
    }

    const v6 = await migrateLegacySnapshotToV6(snapshot, { now: 10000 })

    // 1. Out-of-line settings: no { key, value } wrapper, no legacy fields
    const reader = v6.settings.get('reader')
    assert.equal(reader.marginLeft, 8)
    assert.equal(reader.marginRight, 8)
    assert.equal(reader.marginTop, 5)
    assert.equal(reader.marginBottom, 5)
    assert.equal(reader.customFontId, 'f-file')
    assert.equal('marginX' in reader, false)
    assert.equal('marginY' in reader, false)
    assert.equal('customThemes' in reader, false)
    assert.equal('customFonts' in reader, false)
    assert.equal('customFontDataUrl' in reader, false)
    assert.equal('customFontCSS' in reader, false)
    assert.equal('_fontsMigrated' in reader, false)

    const sync = v6.settings.get('sync')
    assert.equal(sync.syncMode, 'on')
    assert.equal('enabled' in sync, false)
    assert.equal(v6.settings.has('groupConfig'), false)

    // 2. Book deduplicated and keyed strictly by SHA-256 contentHash
    assert.equal(v6.localBooks.size, 1)
    assert.equal(v6.localBooks.has(expectedHash), true)
    const lb = v6.localBooks.get(expectedHash)
    assert.equal(lb.hasFile, true)
    assert.equal('id' in lb, false)
    assert.equal('contentHash' in lb, false)
    assert.equal('coverDataUrl' in lb, false)
    assert.equal('fileBlob' in lb, false)

    // 3. Raw Blobs in bookFiles, coverBlobs, fontBlobs (zero wrapper objects, orphans GC'd)
    assert.ok(v6.bookFiles.get(expectedHash) instanceof Blob)
    assert.equal(v6.coverBlobs.size, 1)
    assert.ok(v6.coverBlobs.get(expectedCoverHash) instanceof Blob)
    assert.equal(v6.coverBlobs.has('orphan-cover-hash'), false)

    assert.equal(v6.fontBlobs.size, 2)
    assert.ok(v6.fontBlobs.get(expectedFontHash) instanceof Blob)
    assert.equal(v6.fontBlobs.has(legacyFontHash), false)
    assert.equal(v6.fontBlobs.has(legacyCssHash), false)
    assert.equal(v6.fontBlobs.has('orphan-font-hash'), false)

    const cssFontRec = v6.syncRecords.get(Keys.font('f-css'))
    assert.ok(cssFontRec)
    const cssBlob = v6.fontBlobs.get(cssFontRec.value.blobHash)
    assert.ok(cssBlob instanceof Blob)
    const cssBundleBytes = new Uint8Array(await cssBlob.arrayBuffer())
    assert.equal(isFontBundleBytes(cssBundleBytes), true)
    const unpacked = unpackFontBundle(cssBundleBytes)
    assert.equal(unpacked.assets.length, 1)
    assert.deepEqual(unpacked.assets[0].bytes, fontBytes)

    // 4. Unified syncRecords: zero `key` inside value, monotonic seq, rekeyed local position
    for (const [k, rec] of v6.syncRecords) {
        assert.equal('key' in rec, false, `syncRecord value for ${k} must not duplicate key`)
        assert.equal(typeof rec.seq, 'number')
    }
    assert.equal(v6.syncRecords.has(Keys.position(expectedHash, 'local')), false)
    assert.equal(v6.syncRecords.has(Keys.position(expectedHash, 'devSelf')), true)
    assert.equal(v6.syncRecords.has(Keys.bookMeta(expectedHash)), true)
    assert.equal(v6.syncRecords.has(Keys.bookmark(expectedHash, 'epubcfi(/6/4!/2)')), true)
    assert.equal(v6.syncRecords.get(Keys.bookmark(expectedHash, 'epubcfi(/6/2!/1)')).value.deleted, true)
    assert.equal(v6.syncRecords.has(Keys.theme('t1')), true)
    assert.equal(v6.syncRecords.has(Keys.devMember('devPeer')), true)
    assert.equal(v6.syncRecords.has(Keys.devMember('devOldPeer')), true)
    assert.equal(v6.syncRecords.get(Keys.groupConfig()).value.gatewayUrl, 'wss://gw.example/ws')

    // 5. peerMeta stores only { lastSeenAt } without duplicated deviceId
    assert.deepEqual(v6.peerMeta.get('devPeer'), { lastSeenAt: 9999 })
    assert.deepEqual(v6.peerMeta.get('devOldPeer'), { lastSeenAt: 4444 })
})

test('migrateSyncRecordsV6ToV7 and incremental bucket hashes match computeSyncStateHashes', async () => {
    const v6Entries = [
        [Keys.bookMeta('book1'), { seq: 1, hlc: { wall: 1000, counter: 0, node: 'devA' }, value: { title: 'Dune', author: 'Frank Herbert' } }],
        [Keys.position('book1', 'devA'), { seq: 2, hlc: { wall: 1100, counter: 0, node: 'devA' }, value: { cfi: 'epubcfi(/6/4!/4/2[😀])', fraction: 0.25 } }],
        [Keys.bookmark('book1', 'epubcfi(/6/4!/4/2[，])'), { seq: 3, hlc: { wall: 1200, counter: 0, node: 'devA' }, value: { label: 'Quote', deleted: false } }],
        [Keys.bookmark('book1', 'epubcfi(/6/4!/4/2[😀])'), { seq: 4, hlc: { wall: 1201, counter: 0, node: 'devA' }, value: { label: 'Emoji', deleted: false } }],
        [Keys.theme('t1'), { seq: 5, hlc: { wall: 1300, counter: 0, node: 'devA' }, value: { name: 'Warm', bg: '#f4ecd8', fg: '#3b2f2f', deleted: false } }],
    ]

    const v7Map = await migrateSyncRecordsV6ToV7(v6Entries)
    assert.equal(v7Map.size, v6Entries.length)

    const hydrated = [...v7Map.entries()].map(([key, v]) => ({ key, hlc: v.hlc, value: v.value }))
    const expected = await computeSyncStateHashes(hydrated)

    // Verify each v7 row stores exact bucket & recHash and builds identical 64-bucket Merkle root
    const bucketPairs = Array.from({ length: NUM_BUCKETS }, () => [])
    for (const [key, v] of v7Map.entries()) {
        assert.equal(v.bucket, bucketForKey(key))
        assert.equal(v.recHash, expected.keyHashes.get(key))
        assert.equal('key' in v, false)
        bucketPairs[v.bucket].push([key, v.recHash])
    }
    const incBucketHashes = new Array(NUM_BUCKETS)
    for (let b = 0; b < NUM_BUCKETS; b++) {
        incBucketHashes[b] = await computeBucketHash(bucketPairs[b])
    }
    assert.deepEqual(incBucketHashes, expected.bucketHashes)
    assert.equal(await computeRootHash(incBucketHashes), expected.rootHash)

    // Simulate incremental update + delete refreshing ONLY dirty buckets
    const updatedKey = Keys.position('book1', 'devA')
    const updatedRec = { key: updatedKey, hlc: { wall: 2000, counter: 1, node: 'devB' }, value: { cfi: 'epubcfi(/6/8)', fraction: 0.75 } }
    const deletedKey = Keys.theme('t1')

    v7Map.set(updatedKey, {
        seq: 6,
        hlc: updatedRec.hlc,
        value: updatedRec.value,
        bucket: bucketForKey(updatedKey),
        recHash: await hashSyncRecord(updatedRec),
    })
    v7Map.delete(deletedKey)

    const dirty = new Set([bucketForKey(updatedKey), bucketForKey(deletedKey)])
    for (const b of dirty) {
        const pairs = []
        for (const [k, v] of v7Map.entries()) {
            if (v.bucket === b) pairs.push([k, v.recHash])
        }
        incBucketHashes[b] = await computeBucketHash(pairs)
    }
    const incRootAfter = await computeRootHash(incBucketHashes)

    const expectedAfter = await computeSyncStateHashes(
        [...v7Map.entries()].map(([key, v]) => ({ key, hlc: v.hlc, value: v.value })),
    )
    assert.deepEqual(incBucketHashes, expectedAfter.bucketHashes)
    assert.equal(incRootAfter, expectedAfter.rootHash)
})

test('migrateV7ToV8 computes monotonic syncSeq and unifies legacy localStorage peer cache into peerMeta', () => {
    const legacyJson = JSON.stringify({
        files: {
            peerA: { hash: 'h1', list: ['book1', 'book2'] },
            peerB: { hash: 'h2', list: ['book3'] },
        },
        seqs: {
            peerA: 42,
            peerC: 7,
        },
    })

    const res = migrateV7ToV8({
        maxRecordSeq: 120,
        storedSyncSeq: 150,
        peerMetaEntries: [
            ['peerA', { lastSeenAt: 9999 }],
            ['peerD', { lastSeenAt: 5555, availableFiles: ['existing'], localFilesHash: 'hd', lastRemoteSeq: 10 }],
        ],
        legacyPeerCacheJson: legacyJson,
    })

    assert.equal(res.syncSeq, 150)
    assert.deepEqual(res.peerMeta.get('peerA'), {
        lastSeenAt: 9999,
        availableFiles: ['book1', 'book2'],
        localFilesHash: 'h1',
        lastRemoteSeq: 42,
    })
    assert.deepEqual(res.peerMeta.get('peerB'), {
        lastSeenAt: 0,
        availableFiles: ['book3'],
        localFilesHash: 'h2',
        lastRemoteSeq: null,
    })
    assert.deepEqual(res.peerMeta.get('peerC'), {
        lastSeenAt: 0,
        availableFiles: [],
        localFilesHash: '',
        lastRemoteSeq: 7,
    })
    assert.deepEqual(res.peerMeta.get('peerD'), {
        lastSeenAt: 5555,
        availableFiles: ['existing'],
        localFilesHash: 'hd',
        lastRemoteSeq: 10,
    })
})

test('db.js v8: monotonic syncSeq across compaction, key-cursor bucketHash, multi-tab BroadcastChannel, and unified peerMeta', async () => {
    // Minimal faithful in-memory IndexedDB + IDBKeyRange + BroadcastChannel mock
    function idbCmp(a, b) {
        if (Array.isArray(a) && Array.isArray(b)) {
            const len = Math.min(a.length, b.length)
            for (let i = 0; i < len; i++) {
                const c = idbCmp(a[i], b[i])
                if (c !== 0) return c
            }
            return a.length - b.length
        }
        if (typeof a === 'number' && typeof b === 'number') return a - b
        if (a < b) return -1
        if (a > b) return 1
        return 0
    }
    function matchRange(k, range) {
        if (!range) return true
        if (range.lower !== undefined) {
            const c = idbCmp(k, range.lower)
            if (range.lowerOpen ? c <= 0 : c < 0) return false
        }
        if (range.upper !== undefined) {
            const c = idbCmp(k, range.upper)
            if (range.upperOpen ? c >= 0 : c > 0) return false
        }
        return true
    }
    function evalKeyPath(obj, kp) {
        if (Array.isArray(kp)) return kp.map(k => obj?.[k])
        return obj?.[kp]
    }
    function makeReq(exec) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null }
        queueMicrotask(() => {
            try {
                req.result = exec()
                req.onsuccess?.({ target: req })
            } catch (err) {
                req.error = err
                req.onerror?.({ target: req })
            }
        })
        return req
    }
    let openCursorCallsOnBucketHash = 0
    let openKeyCursorCallsOnBucketHash = 0
    let readwriteTxCount = 0
    const databases = new Map()
    function createStoreData() {
        return { data: new Map(), indexes: new Map() }
    }
    function wrapStore(sd, tx) {
        const track = req => {
            tx._pending += 1
            const origOk = () => {
                tx._pending -= 1
                if (tx._pending === 0) queueMicrotask(() => { if (tx._pending === 0) tx.oncomplete?.() })
            }
            const origSet = Object.getOwnPropertyDescriptor(req, 'onsuccess')
            let userOk = null
            Object.defineProperty(req, 'onsuccess', {
                get: () => userOk,
                set: fn => { userOk = fn },
                configurable: true,
            })
            queueMicrotask(() => {
                try {
                    req.result = req._exec()
                    userOk?.({ target: req })
                    origOk()
                } catch (err) {
                    req.error = err
                    req.onerror?.({ target: req })
                    tx.onerror?.({ target: tx })
                }
            })
            return req
        }
        const makeTracked = exec => track({ _exec: exec, result: undefined, error: null, onerror: null })
        const makeCursorReq = (list, keyOnly, onUpdate) => {
            const req = { result: null, error: null, onsuccess: null, onerror: null }
            tx._pending += 1
            let idx = 0
            const step = () => {
                queueMicrotask(() => {
                    if (idx >= list.length) {
                        req.result = null
                        req.onsuccess?.({ target: req })
                        tx._pending -= 1
                        if (tx._pending === 0) queueMicrotask(() => { if (tx._pending === 0) tx.oncomplete?.() })
                        return
                    }
                    const item = list[idx++]
                    let continued = false
                    const next = () => { continued = true; step() }
                    const cursor = keyOnly
                        ? { key: item.indexKey, primaryKey: item.primaryKey, continue: next }
                        : {
                            key: item.indexKey,
                            primaryKey: item.primaryKey,
                            value: item.value,
                            update: v => onUpdate(item.primaryKey, v),
                            continue: next,
                        }
                    req.result = cursor
                    req.onsuccess?.({ target: req })
                    if (!continued) {
                        tx._pending -= 1
                        if (tx._pending === 0) queueMicrotask(() => { if (tx._pending === 0) tx.oncomplete?.() })
                    }
                })
            }
            step()
            return req
        }
        return {
            indexNames: { contains: name => sd.indexes.has(name) },
            createIndex(name, keyPath) { sd.indexes.set(name, { keyPath }) },
            deleteIndex(name) { sd.indexes.delete(name) },
            get: key => makeTracked(() => sd.data.get(key)),
            put: (val, key) => makeTracked(() => { sd.data.set(key, structuredClone(val)); return key }),
            delete: key => makeTracked(() => { sd.data.delete(key) }),
            clear: () => makeTracked(() => { sd.data.clear() }),
            getAllKeys: range => makeTracked(() => [...sd.data.keys()].filter(k => matchRange(k, range)).sort(idbCmp)),
            getAll: range => makeTracked(() => [...sd.data.entries()].filter(([k]) => matchRange(k, range)).sort((a, b) => idbCmp(a[0], b[0])).map(([, v]) => structuredClone(v))),
            openCursor: (range, dir = 'next') => {
                const items = [...sd.data.entries()]
                    .filter(([k]) => matchRange(k, range))
                    .sort((a, b) => (dir === 'prev' ? -idbCmp(a[0], b[0]) : idbCmp(a[0], b[0])))
                    .map(([k, v]) => ({ indexKey: k, primaryKey: k, value: structuredClone(v) }))
                return makeCursorReq(items, false, (pk, v) => sd.data.set(pk, structuredClone(v)))
            },
            index(name) {
                const def = sd.indexes.get(name)
                if (!def) throw new Error(`Index ${name} not found`)
                const listFor = (range, dir = 'next') => [...sd.data.entries()]
                    .map(([pk, v]) => ({ indexKey: evalKeyPath(v, def.keyPath), primaryKey: pk, value: structuredClone(v) }))
                    .filter(it => it.indexKey !== undefined && matchRange(it.indexKey, range))
                    .sort((a, b) => {
                        const c = idbCmp(a.indexKey, b.indexKey) || idbCmp(a.primaryKey, b.primaryKey)
                        return dir === 'prev' ? -c : c
                    })
                return {
                    openCursor(range, dir = 'next') {
                        if (name === 'bucketHash') openCursorCallsOnBucketHash += 1
                        return makeCursorReq(listFor(range, dir), false, (pk, v) => sd.data.set(pk, structuredClone(v)))
                    },
                    openKeyCursor(range, dir = 'next') {
                        if (name === 'bucketHash') openKeyCursorCallsOnBucketHash += 1
                        return makeCursorReq(listFor(range, dir), true, () => {})
                    },
                }
            },
        }
    }
    function makeDbHandle(entry) {
        return {
            get version() { return entry.version },
            get objectStoreNames() {
                const names = [...entry.stores.keys()]
                names.contains = n => entry.stores.has(n)
                return names
            },
            createObjectStore(name) {
                const sd = createStoreData()
                entry.stores.set(name, sd)
                return wrapStore(sd, { _pending: 0 })
            },
            deleteObjectStore(name) { entry.stores.delete(name) },
            transaction(storeNames, mode) {
                if (mode === 'readwrite') readwriteTxCount += 1
                const tx = { _pending: 0, oncomplete: null, onerror: null, objectStore: name => wrapStore(entry.stores.get(name), tx) }
                return tx
            },
            close() {},
            onversionchange: null,
        }
    }

    const bcChannels = new Map()
    class MockBroadcastChannel {
        constructor(name) {
            this.name = name
            this.onmessage = null
            if (!bcChannels.has(name)) bcChannels.set(name, new Set())
            bcChannels.get(name).add(this)
        }
        postMessage(data) {
            for (const ch of bcChannels.get(this.name) || []) {
                if (ch !== this) ch.onmessage?.({ data: structuredClone(data) })
            }
        }
        close() { bcChannels.get(this.name)?.delete(this) }
    }

    const prevIdb = globalThis.indexedDB
    const prevKeyRange = globalThis.IDBKeyRange
    const prevBc = globalThis.BroadcastChannel
    globalThis.IDBKeyRange = {
        only: v => ({ lower: v, upper: v, lowerOpen: false, upperOpen: false }),
        lowerBound: (v, open = false) => ({ lower: v, lowerOpen: open }),
        bound: (l, u, lo = false, uo = false) => ({ lower: l, upper: u, lowerOpen: lo, upperOpen: uo }),
    }
    globalThis.BroadcastChannel = MockBroadcastChannel
    globalThis.indexedDB = {
        open(name, version) {
            const req = { result: null, transaction: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null }
            queueMicrotask(() => {
                let entry = databases.get(name)
                if (!entry) {
                    entry = { version: version || 1, stores: new Map() }
                    databases.set(name, entry)
                    const db = makeDbHandle(entry)
                    req.result = db
                    if (version !== undefined) {
                        const tx = db.transaction()
                        req.transaction = tx
                        req.onupgradeneeded?.({ oldVersion: 0, target: req })
                    }
                    req.onsuccess?.({ target: req })
                    return
                }
                const oldVersion = entry.version
                const db = makeDbHandle(entry)
                req.result = db
                if (version !== undefined && version > oldVersion) {
                    entry.version = version
                    const tx = db.transaction()
                    req.transaction = tx
                    req.onupgradeneeded?.({ oldVersion, target: req })
                }
                req.onsuccess?.({ target: req })
            })
            return req
        },
    }

    try {
        const dbMod = await import('../js/db.js')
        const siblingChannel = new MockBroadcastChannel('foliate-pwa-db-sync')
        const broadcasts = []
        siblingChannel.onmessage = e => broadcasts.push(e.data)

        // 1. Write 2 records -> seq = 1, 2
        const r1 = { key: Keys.bookMeta('b1'), hlc: { wall: 1000, counter: 0, node: 'devA' }, value: { title: 'Dune' } }
        const r2 = { key: Keys.bookmark('b1', 'cfi-1'), hlc: { wall: 1001, counter: 0, node: 'devA' }, value: { label: 'L1', deleted: true } }
        const w1 = await dbMod.putSyncRecordsBatch([r1, r2])
        assert.equal(w1.seq, 2)
        assert.equal(await dbMod.getLatestSyncSeq(), 2)

        // 2. Delete the highest-seq record (simulating compaction) -> latest seq MUST NOT regress!
        await dbMod.deleteSyncRecordsBatch([r2.key])
        assert.equal(await dbMod.getLatestSyncSeq(), 2)

        // 3. Subsequent write MUST get seq = 3 (strictly monotonic, never reusing seq = 2)
        const r3 = { key: Keys.theme('t1'), hlc: { wall: 1002, counter: 0, node: 'devA' }, value: { name: 'Dark', deleted: false } }
        const w2 = await dbMod.putSyncRecordsBatch([r3])
        assert.equal(w2.seq, 3)
        assert.equal(w2.written[0].seq, 3)
        assert.equal(await dbMod.getLatestSyncSeq(), 3)

        // 4. Merkle root matches computeSyncStateHashes and uses openKeyCursor (0 openCursor calls on bucketHash)
        const merkle = await dbMod.getSyncRootAndBuckets()
        const expected = await computeSyncStateHashes([r1, r3])
        assert.equal(merkle.rootHash, expected.rootHash)
        assert.deepEqual(merkle.bucketHashes, expected.bucketHashes)
        assert.ok(openKeyCursorCallsOnBucketHash > 0, 'expected index-only openKeyCursor on bucketHash')
        assert.equal(openCursorCallsOnBucketHash, 0, 'must not call value-deserializing openCursor on bucketHash')

        // 5. Multi-tab coherence: sibling tab writes directly to IDB and broadcasts dirty bucket
        assert.ok(broadcasts.some(b => b.type === 'dirty-buckets'))
        const r4 = { key: Keys.theme('t2'), hlc: { wall: 2000, counter: 0, node: 'devB' }, value: { name: 'Light', deleted: false } }
        const b4 = bucketForKey(r4.key)
        const h4 = await hashSyncRecord(r4)
        databases.get('foliate-pwa-db').stores.get('syncRecords').data.set(r4.key, {
            seq: 4, hlc: r4.hlc, value: r4.value, bucket: b4, recHash: h4,
        })
        siblingChannel.postMessage({ type: 'dirty-buckets', buckets: [b4] })
        const merkleAfterSibling = await dbMod.getSyncRootAndBuckets()
        const expectedAfterSibling = await computeSyncStateHashes([r1, r3, r4])
        assert.equal(merkleAfterSibling.rootHash, expectedAfterSibling.rootHash)

        // 6. Unified peerMeta preserves lastSeenAt alongside availableFiles/localFilesHash/lastRemoteSeq
        await dbMod.setPeerLastSeen('peer1', 123456)
        await dbMod.updatePeerMeta('peer1', { availableFiles: ['b1'], localFilesHash: 'fh1', lastRemoteSeq: 9 })
        await dbMod.setPeerLastSeen('peer1', 234567)
        const pm = await dbMod.getPeerMeta('peer1')
        assert.deepEqual(pm, {
            lastSeenAt: 234567,
            availableFiles: ['b1'],
            localFilesHash: 'fh1',
            lastRemoteSeq: 9,
        })
        await dbMod.clearPeerLastRemoteSeqs()
        assert.equal((await dbMod.getPeerMeta('peer1')).lastRemoteSeq, null)
        assert.deepEqual((await dbMod.getPeerMeta('peer1')).availableFiles, ['b1'])

        // 7. Exact exclusive UTF-16 prefixUpperBound & prefixRange (includes \uffff+suffix, excludes next code unit)
        assert.equal(dbMod.prefixUpperBound('book:'), 'book;')
        assert.equal(dbMod.prefixUpperBound('a\uffff'), 'b')
        assert.equal(dbMod.prefixUpperBound('\uffff'), null)
        assert.equal(dbMod.prefixUpperBound(''), null)
        const bmEdge = { key: 'bm:b1:\ufffftail', hlc: { wall: 3000, counter: 0, node: 'devA' }, value: { label: 'Edge', deleted: false } }
        const bmNext = { key: 'bm:b1;other', hlc: { wall: 3001, counter: 0, node: 'devA' }, value: { label: 'Other', deleted: false } }
        await dbMod.putSyncRecordsBatch([bmEdge, bmNext])
        const b1Bookmarks = await dbMod.getSyncRecordsByPrefix('bm:b1:')
        assert.deepEqual(b1Bookmarks.map(r => r.key), ['bm:b1:\ufffftail'])

        // 8. Atomic multi-store transactions (single readwrite tx per batch)
        await dbMod.updateLocalBook('b1', { hasFile: true })
        await dbMod.updateLocalBook('bDrop', { hasFile: true })
        await dbMod.saveBookFile('bDrop', { size: 42 })
        await dbMod.updatePeerMeta('peerDrop', { lastSeenAt: 10, lastRemoteSeq: 5 })
        await dbMod.updatePeerMeta('peerKeep', { lastSeenAt: 20, lastRemoteSeq: 8 })

        // 8a. putSyncRecordsBatch commits records + deleteKeys + syncSettings + gcState + localBookUpdates in ONE tx
        const txBeforePut = readwriteTxCount
        const putRes = await dbMod.putSyncRecordsBatch(
            [{ key: Keys.theme('t3'), hlc: { wall: 4000, counter: 0, node: 'devA' }, value: { name: 'Atomic', deleted: false } }],
            {
                deleteKeys: ['bm:b1;other'],
                syncSettings: { deviceName: 'AtomicReader', lastSyncedSeq: 99 },
                gcState: { groupId: 'g1', gen: 2 },
                localBookUpdates: [['b1', { syncedGroupId: 'g1', syncedGen: 2 }]],
            },
        )
        assert.equal(readwriteTxCount - txBeforePut, 1, 'putSyncRecordsBatch must commit in a single readwrite tx')
        assert.equal(await dbMod.getSyncRecord('bm:b1;other'), null)
        assert.equal((await dbMod.getSyncSettings()).deviceName, 'AtomicReader')
        assert.deepEqual(await dbMod.getGcState(), { groupId: 'g1', gen: 2 })
        assert.equal((await dbMod.getLocalBook('b1')).syncedGen, 2)
        assert.equal(putRes.written.length, 1)

        // 8b. saveSyncMetadata commits syncSettings + gcState in ONE tx
        const txBeforeMeta = readwriteTxCount
        await dbMod.saveSyncMetadata({
            syncSettings: { deviceName: 'MetaReader', lastSyncedSeq: 100 },
            gcState: { groupId: 'g1', gen: 3 },
        })
        assert.equal(readwriteTxCount - txBeforeMeta, 1, 'saveSyncMetadata must commit in a single readwrite tx')
        assert.equal((await dbMod.getSyncSettings()).deviceName, 'MetaReader')
        assert.equal((await dbMod.getGcState()).gen, 3)

        // 8c. deleteSyncRecordsBatch commits deletes + localBooks/bookFiles + peerMeta + clearPeerLastRemoteSeqs + gcState + syncSettings in ONE tx
        const txBeforeDel = readwriteTxCount
        await dbMod.deleteSyncRecordsBatch(['bm:b1:\ufffftail'], {
            deleteLocalBooks: ['bDrop'],
            localBookUpdates: [['b1', { syncedGen: 4 }]],
            deletePeerMetaIds: ['peerDrop'],
            clearPeerLastRemoteSeqs: true,
            gcState: { groupId: 'g1', gen: 4 },
            syncSettings: { deviceName: 'Compacted', lastSyncedSeq: 101 },
        })
        assert.equal(readwriteTxCount - txBeforeDel, 1, 'deleteSyncRecordsBatch must commit in a single readwrite tx')
        assert.equal(await dbMod.getSyncRecord('bm:b1:\ufffftail'), null)
        assert.equal(await dbMod.getLocalBook('bDrop'), null)
        assert.equal(await dbMod.getBookFile('bDrop'), null)
        assert.equal((await dbMod.getLocalBook('b1')).syncedGen, 4)
        assert.equal(await dbMod.getPeerMeta('peerDrop'), null)
        assert.equal((await dbMod.getPeerMeta('peerKeep')).lastRemoteSeq, null)
        assert.equal((await dbMod.getGcState()).gen, 4)

        // 8d. replaceSyncRecordsBatch commits snapshot + callback syncSettings(seq) + gcState + peerMeta in ONE tx
        await dbMod.updatePeerMeta('peerKeep', { lastRemoteSeq: 77 })
        const txBeforeReplace = readwriteTxCount
        let seenSeqInCb = null
        await dbMod.replaceSyncRecordsBatch([r1, r3], {
            clearPeerLastRemoteSeqIds: ['peerKeep'],
            gcState: { groupId: 'g2', gen: 1 },
            syncSettings: seq => {
                seenSeqInCb = seq
                return { deviceName: 'SnapReader', lastGroupId: 'g2', lastGroupGen: 1, lastSyncedSeq: seq }
            },
        })
        assert.equal(readwriteTxCount - txBeforeReplace, 1, 'replaceSyncRecordsBatch must commit in a single readwrite tx')
        assert.equal(seenSeqInCb, 2)
        assert.equal((await dbMod.getSyncSettings()).lastSyncedSeq, 2)
        assert.equal((await dbMod.getGcState()).groupId, 'g2')
        assert.equal((await dbMod.getPeerMeta('peerKeep')).lastRemoteSeq, null)

        siblingChannel.close()
    } finally {
        globalThis.indexedDB = prevIdb
        globalThis.IDBKeyRange = prevKeyRange
        globalThis.BroadcastChannel = prevBc
    }
})

test('sw.js caches IndexedDB handle across media fetches and releases immediately on versionchange', async () => {
    const fs = await import('node:fs')
    const vm = await import('node:vm')
    const swCode = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8')

    let openCalls = 0
    let closeCalls = 0
    let currentDb = null
    let failNextTxWithInvalidState = false
    const coverData = new Map([
        ['aaaa', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' })],
        ['bbbb', new Blob([new Uint8Array([4, 5, 6])], { type: 'image/jpeg' })],
    ])

    const listeners = new Map()
    const sandbox = {
        URL,
        Blob,
        Response,
        Headers,
        Uint8Array,
        DataView,
        TextDecoder,
        decodeURIComponent,
        Number,
        Promise,
        caches: {
            open: async () => ({ match: async () => null, put: async () => {} }),
            match: async () => null,
            keys: async () => [],
            delete: async () => true,
        },
        fetch: async () => new Response('', { status: 404 }),
        indexedDB: {
            open() {
                openCalls += 1
                const req = { result: null, onsuccess: null, onerror: null }
                queueMicrotask(() => {
                    const db = {
                        closed: false,
                        onversionchange: null,
                        onclose: null,
                        objectStoreNames: { contains: name => name === 'coverBlobs' || name === 'fontBlobs' },
                        transaction(storeName) {
                            if (failNextTxWithInvalidState || db.closed) {
                                failNextTxWithInvalidState = false
                                const err = new Error('The database connection is closing.')
                                err.name = 'InvalidStateError'
                                throw err
                            }
                            return {
                                objectStore: () => ({
                                    get(key) {
                                        const getReq = { result: null, onsuccess: null, onerror: null }
                                        queueMicrotask(() => {
                                            getReq.result = storeName === 'coverBlobs' ? (coverData.get(key) || null) : null
                                            getReq.onsuccess?.({ target: getReq })
                                        })
                                        return getReq
                                    },
                                }),
                            }
                        },
                        close() {
                            if (!db.closed) {
                                db.closed = true
                                closeCalls += 1
                            }
                        },
                    }
                    currentDb = db
                    req.result = db
                    req.onsuccess?.({ target: req })
                })
                return req
            },
        },
        self: {
            location: { origin: 'https://reader.local' },
            addEventListener(type, fn) { listeners.set(type, fn) },
            skipWaiting: () => Promise.resolve(),
            clients: { claim: () => Promise.resolve() },
        },
    }
    vm.runInNewContext(swCode, sandbox)
    const fetchHandler = listeners.get('fetch')
    assert.ok(fetchHandler)

    const fetchCover = hash => new Promise(resolve => {
        fetchHandler({
            request: { method: 'GET', url: `https://reader.local/covers/${hash}` },
            respondWith: p => resolve(p),
        })
    })

    // 1. Multiple cover fetches share a single IndexedDB connection
    const [r1, r2, r3] = await Promise.all([fetchCover('aaaa'), fetchCover('bbbb'), fetchCover('aaaa')])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(r3.status, 200)
    assert.equal(openCalls, 1, 'should reuse cached IndexedDB handle across fetches')
    assert.equal(closeCalls, 0)

    // 2. Tab schema upgrade triggers onversionchange -> SW closes DB immediately and reopens on next fetch
    assert.equal(typeof currentDb.onversionchange, 'function')
    currentDb.onversionchange()
    assert.equal(closeCalls, 1, 'versionchange must close cached handle immediately')

    const r4 = await fetchCover('aaaa')
    assert.equal(r4.status, 200)
    assert.equal(openCalls, 2, 'should reopen cleanly after versionchange')

    // 3. InvalidStateError race recovers transparently by reopening once
    failNextTxWithInvalidState = true
    const r5 = await fetchCover('bbbb')
    assert.equal(r5.status, 200)
    assert.equal(openCalls, 3, 'should retry once after InvalidStateError')
})
