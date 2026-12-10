import {describe, expect, test} from "bun:test"
import {commonTracks, reconcileOneWay, reconcileThreeWay, shareRecordingKeys, trackKey} from "../server/domain/sync/reconcile"
import type {ProviderTrack} from "../server/domain/providers"
import {accountSyncConflictMessage, accountSyncsBlockingAllPairs, allPairsBlockedMessage, findAccountSyncBetweenProviders} from "../shared/types/domain"

function track(title: string, itemId = title): ProviderTrack {
    return {itemId, trackId: title, title, artists: ["Artist"], durationMs: 180_000}
}

describe("one-way playlist mirroring", () => {
    test("uses the source playlist as the desired membership", () => {
        const kept = track("Kept")
        const added = track("Added")
        const result = reconcileOneWay([kept, added, track("Kept", "duplicate")])

        expect(result.conflicts).toEqual([])
        expect(result.desired.find((item) => item.key === trackKey(kept))?.count).toBe(2)
        expect(result.desired.map((item) => item.key)).toContain(trackKey(added))
    })

    test("omits tracks that exist only on the destination", () => {
        const master = track("Master")
        const result = reconcileOneWay([master])

        expect(result.desired).toHaveLength(1)
        expect(result.desired[0]?.key).toBe(trackKey(master))
    })
})

describe("account sync provider pairs", () => {
    const tasks = [{mode: "account" as const, sourceProvider: "youtube" as const, destinationProvider: "spotify" as const}]

    test("matches an existing all-playlists sync in the same direction", () => {
        expect(findAccountSyncBetweenProviders(tasks, "youtube", "spotify")).toBe(tasks[0])
    })

    test("matches the reverse provider pair so the mirror cannot sync back to its master", () => {
        expect(findAccountSyncBetweenProviders(tasks, "spotify", "youtube")).toBe(tasks[0])
    })

    test("ignores unrelated provider pairs and playlist tasks", () => {
        expect(findAccountSyncBetweenProviders(tasks, "spotify", "tidal")).toBeUndefined()
        expect(findAccountSyncBetweenProviders([{mode: "playlist", sourceProvider: "youtube", destinationProvider: "spotify"}], "youtube", "spotify")).toBeUndefined()
    })

    test("names the existing sync direction in the conflict message", () => {
        expect(accountSyncConflictMessage(tasks[0]!)).toBe("There's already a full sync from YouTube Music to Spotify. Delete it if you want to create another sync task between these providers.")
    })

    test("blocks all new tasks when a full sync covers the only connected provider pair", () => {
        expect(accountSyncsBlockingAllPairs(tasks, ["spotify", "youtube"])).toEqual([tasks[0]!])
        expect(allPairsBlockedMessage(accountSyncsBlockingAllPairs(tasks, ["spotify", "youtube"]))).toBe(accountSyncConflictMessage(tasks[0]!))
    })

    test("keeps task creation open while another provider pair is available", () => {
        expect(accountSyncsBlockingAllPairs(tasks, ["spotify", "youtube", "tidal"])).toEqual([])
        expect(accountSyncsBlockingAllPairs([{mode: "playlist", sourceProvider: "youtube", destinationProvider: "spotify"}], ["spotify", "youtube"])).toEqual([])
    })

    test("blocks all new tasks when full syncs cover every connected provider pair", () => {
        const fullSyncs = [...tasks, {mode: "account" as const, sourceProvider: "spotify" as const, destinationProvider: "tidal" as const}, {mode: "account" as const, sourceProvider: "tidal" as const, destinationProvider: "youtube" as const}]

        expect(accountSyncsBlockingAllPairs(fullSyncs, ["spotify", "youtube", "tidal"])).toHaveLength(3)
        expect(allPairsBlockedMessage(fullSyncs)).toBe("All your connected providers are already covered by full syncs. Delete one of them if you want to create another sync task.")
    })
})

function track(title: string, itemId = title): ProviderTrack {
    return {itemId, trackId: title, title, artists: ["Artist"], durationMs: 180_000}
}

describe("three-way playlist reconciliation", () => {
    test("a loved-track set reconciles presence per key without propagating extra occurrences", () => {
        const original = track("Loved")
        const duplicate = track("Loved", "duplicate")
        const live = track("Loved (Live)", "live")
        expect(reconcileThreeWay([original], [original, duplicate], [original], true).desired[0]?.count).toBe(1)
        expect(reconcileThreeWay([original], [original], [original, live], true).desired[0]?.count).toBe(1)
        expect(reconcileThreeWay([], [], [original, live], true).desired[0]?.count).toBe(1)
        expect(reconcileThreeWay([original], [original], [original], true).desired[0]?.count).toBe(1)
        expect(reconcileThreeWay([original], [original, duplicate], [], true)).toEqual({desired: [], conflicts: []})
        expect(reconcileThreeWay([original], [], [original, live], true)).toEqual({desired: [], conflicts: []})
    })

    test("propagates an addition made on either side", () => {
        const original = track("Original")
        const added = track("Added")
        const result = reconcileThreeWay([original], [original, added], [original])

        expect(result.desired.map((item) => item.key)).toContain(trackKey(added))
        expect(result.conflicts).toEqual([])
    })

    test("propagates a removal when the other side is unchanged", () => {
        const removed = track("Removed")
        expect(reconcileThreeWay([removed], [], [removed]).desired).toEqual([])
    })

    test("preserves data and reports contradictory changes", () => {
        const duplicate = track("Duplicate")
        const result = reconcileThreeWay([duplicate], [], [duplicate, track("Duplicate", "second")])

        expect(result.desired[0]?.count).toBe(2)
        expect(result.conflicts).toEqual([trackKey(duplicate)])
    })

    test("uses a persisted canonical alias across provider metadata", () => {
        const source = {...track("Song title"), canonicalKey: "canonical:song"}
        const destination = {...track("Artist - Song title (Official Video)"), canonicalKey: "canonical:song"}
        const result = reconcileThreeWay([source], [source], [destination])

        expect(result.desired).toHaveLength(1)
        expect(result.desired[0]?.count).toBe(1)
        expect(result.conflicts).toEqual([])
    })

    test("keeps a metadata match when only one side has an ISRC", () => {
        const source = {...track("Song (Live)"), isrc: "GB0000000001"}
        const destination = track("Song", "youtube")
        const [alignedSource, alignedDestination] = shareRecordingKeys([[source], [destination]])

        expect(trackKey(alignedSource![0]!)).toBe("meta:song:artist")
        expect(trackKey(alignedDestination![0]!)).toBe(trackKey(alignedSource![0]!))
        expect(trackKey({...track("Song"), isrc: "NOPE"})).toBe(trackKey(track("Song")))
    })

    test("uses one ISRC key when both sides carry the same valid ISRC", () => {
        const source = {...track("Song - Remastered 2011"), isrc: "GBUM71029604"}
        const destination = {...track("Other Title", "tidal"), isrc: "GB-UM7-10-29604"}
        const [alignedSource, alignedDestination] = shareRecordingKeys([[source], [destination]])

        expect(trackKey(alignedSource![0]!)).toBe("isrc:GBUM71029604")
        expect(trackKey(alignedDestination![0]!)).toBe("isrc:GBUM71029604")
    })

    test("drops a one-sided saved ISRC key so the metadata key can match", () => {
        const source = {...track("Song (Live)"), isrc: "GB0000000001", canonicalKey: "isrc:GB0000000001"}
        const destination = {...track("Song", "youtube"), canonicalKey: "meta:song:artist"}
        const [alignedSource, alignedDestination] = shareRecordingKeys([[source], [destination]])

        expect(trackKey(alignedSource![0]!)).toBe("meta:song:artist")
        expect(trackKey(alignedDestination![0]!)).toBe("meta:song:artist")
    })

    test("keeps a one-sided saved ISRC key when the other side removed the track", () => {
        const kept = {...track("Kept"), isrc: "GB0000000001", canonicalKey: "isrc:GB0000000001"}
        const removed = {...track("Removed"), isrc: "GB0000000002", canonicalKey: "isrc:GB0000000002"}
        const [alignedSource] = shareRecordingKeys([[kept, removed], [{...track("Kept", "tidal"), isrc: "GB0000000001", canonicalKey: "isrc:GB0000000001"}]])

        expect(alignedSource!.map((item) => trackKey(item))).toEqual(["isrc:GB0000000001", "isrc:GB0000000002"])
    })

    test("keeps unmatched source tracks outside the synchronized baseline", () => {
        const synchronized = {...track("Synchronized"), canonicalKey: "canonical:synchronized"}
        const unmatched = {...track("Unmatched"), canonicalKey: "canonical:unmatched"}
        const baseline = commonTracks([synchronized, unmatched], [synchronized])
        const result = reconcileThreeWay(baseline, [synchronized, unmatched], [synchronized])

        expect(baseline).toEqual([synchronized])
        expect(result.desired.map((item) => item.key)).toContain("canonical:unmatched")
    })
})
