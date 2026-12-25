import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
    PROTOCOL_VERSION,
    NUM_BUCKETS,
    cmpStr,
    canonicalJson,
    bucketForKey,
    hlcTick,
    mergeSyncRecord,
    recordCanonicalStr,
    computeSyncStateHashes,
    Keys,
    parseSyncKey,
} from '../js/sync-model.js'

test('PROTOCOL_VERSION is 9 and NUM_BUCKETS is 64', () => {
    assert.equal(PROTOCOL_VERSION, 9)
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

test('JS and Rust compute identical v9 rootHash and bucket indices on rich fixture', async () => {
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
    const out = execFileSync(
        'cargo',
        ['test', '--manifest-path', 'sync-gateway/Cargo.toml', 'rich_fixture_cross_language_parity_hash', '--', '--nocapture'],
        { encoding: 'utf8' },
    )
    const match = out.match(/RICH_PARITY_V9 root=([0-9a-f]+) b0=([0-9a-f]*) b_cjk=(\d+) b_emoji=(\d+)/)
    assert.ok(match, `Expected RICH_PARITY_V9 line in cargo test output, got:\n${out}`)
    assert.equal(jsHashes.rootHash, match[1], 'rootHash mismatch between JS and Rust')
    assert.equal(jsHashes.bucketHashes[0], match[2], 'bucket 0 hash mismatch between JS and Rust')
    assert.equal(bucketForKey('bm:bookhash1:epubcfi(/6/4!/4/2[，])'), Number(match[3]), 'CJK bucket mismatch')
    assert.equal(bucketForKey('bm:bookhash1:epubcfi(/6/4!/4/2[😀])'), Number(match[4]), 'Emoji bucket mismatch')
})
