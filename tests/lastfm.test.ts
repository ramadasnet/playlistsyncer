import {afterEach, beforeEach, describe, expect, spyOn, test} from "bun:test"
import {exchangeLastfmToken, lastfmAuthorizeUrl} from "../server/domain/auth/lastfm"
import {lastfmAdapter} from "../server/domain/providers/lastfm"
import {signLastfmParams} from "../server/domain/providers/lastfm-api"
import {ProviderRateLimiter, providerRateLimiters} from "../server/domain/providers/rate-limit"
import {getServerConfig} from "../server/utils/config"
import {encryptSecret} from "../server/utils/secrets"
import type {ProviderAccountDocument} from "../shared/types/domain"

const config = getServerConfig()
const oldConfig = {lastfmApiKey: config.lastfmApiKey, lastfmSharedSecret: config.lastfmSharedSecret, tokenEncryptionKey: config.tokenEncryptionKey}
const playlistId = "loved-tracks"
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>
let account: ProviderAccountDocument
let limiter: ProviderRateLimiter
let oldLimiter: ProviderRateLimiter | undefined

describe("Last.fm", () => {
    beforeEach(async () => {
        Object.assign(config, {lastfmApiKey: "example", lastfmSharedSecret: "shared", tokenEncryptionKey: "lastfm-test-encryption-key"})
        account = {provider: "lastfm", displayName: "My Listener", externalAccountId: "my listener", accessToken: await encryptSecret("session-key")} as ProviderAccountDocument
        oldLimiter = providerRateLimiters.get("lastfm")
        limiter = new ProviderRateLimiter("lastfm", 0)
        providerRateLimiters.set("lastfm", limiter)
        fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => {
            throw new Error("Unexpected Last.fm request")
        })
    })

    afterEach(() => {
        fetchSpy.mockRestore()
        if (oldLimiter) providerRateLimiters.set("lastfm", oldLimiter)
        else providerRateLimiters.delete("lastfm")
        Object.assign(config, oldConfig)
    })

    test("includes browser state in the callback and signs a one-use session exchange", async () => {
        const authorization = new URL(lastfmAuthorizeUrl("https://example.test/api/auth/lastfm/callback", "browser-state"))
        expect(authorization.origin + authorization.pathname).toBe("https://www.last.fm/api/auth/")
        expect(authorization.searchParams.get("api_key")).toBe("example")
        expect(authorization.searchParams.get("cb")).toBe("https://example.test/api/auth/lastfm/callback?state=browser-state")
        expect(signLastfmParams({token: "1234", method: "auth.getSession", api_key: "example"}, "shared")).toBe("d87e6a3c8d6c667c37161df1f0d0c6a9")

        fetchSpy.mockResolvedValueOnce(Response.json({session: {name: "MyListener", key: "session-key"}}))
        const result = await exchangeLastfmToken("1234")
        const query = new URL(String(fetchSpy.mock.calls[0]![0])).searchParams
        expect(query.get("api_sig")).toBe("d87e6a3c8d6c667c37161df1f0d0c6a9")
        expect(query.get("format")).toBe("json")
        expect(result).toMatchObject({token: {access_token: "session-key"}, profile: {id: "mylistener", displayName: "MyListener", emailVerified: false}})
    })

    test("exposes only Loved Tracks, without playlist-level writes", async () => {
        expect(await lastfmAdapter.listPlaylists(account, {writableOnly: true})).toEqual([{id: playlistId, name: "Loved Tracks"}])
        await expect(lastfmAdapter.createPlaylist(account, "New")).rejects.toMatchObject({statusCode: 400})
        await expect(lastfmAdapter.deletePlaylist(account, playlistId)).rejects.toMatchObject({statusCode: 400})
        await expect(lastfmAdapter.getPlaylistItems(account, "other")).rejects.toMatchObject({statusCode: 404})
        expect(fetchSpy).not.toHaveBeenCalled()
    })

    test("reads all Loved Tracks pages and deduplicates across page boundaries", async () => {
        const first = {name: "First", artist: {name: "Artist"}}
        const second = {name: "Second", artist: {name: "Artist"}}
        fetchSpy.mockResolvedValueOnce(Response.json({lovedtracks: {track: first, "@attr": {page: "1", totalPages: "2"}}})).mockResolvedValueOnce(Response.json({lovedtracks: {track: [first, second], "@attr": {page: "2", totalPages: "2"}}}))
        expect((await lastfmAdapter.getPlaylistItems(account, playlistId)).map((track) => track.title)).toEqual(["First", "Second"])
        expect(fetchSpy.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("page"))).toEqual(["1", "2"])
        const params = new URL(String(fetchSpy.mock.calls[0]![0])).searchParams
        expect(params.get("method")).toBe("user.getLovedTracks")
        expect(params.get("user")).toBe("My Listener")
        expect(params.has("sk")).toBe(false)
    })

    test("matches by artist and title and sends signed UTF-8 love and unlove forms once", async () => {
        const candidate = {name: "Jóga & friends ", artist: "Björk"}
        fetchSpy.mockResolvedValueOnce(Response.json({results: {trackmatches: {track: [{...candidate, artist: "Different artist"}, candidate]}}}))
        const track = await lastfmAdapter.searchTrack(account, {trackId: "other", itemId: "other", title: candidate.name, artists: [candidate.artist], isrc: "USABC2500001"})
        expect(track?.artists).toEqual(["Björk"])
        const search = new URL(String(fetchSpy.mock.calls[0]![0])).searchParams
        expect(search.get("track")).toBe("Jóga & friends")
        expect(search.get("artist")).toBe("Björk")
        const id = track!.trackId
        fetchSpy.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}))
        const added: string[] = []
        const removed: string[] = []
        await lastfmAdapter.addTracks(account, playlistId, [id, id], async (items) => {
            added.push(...items.map((item) => item.providerItemId!))
        })
        await lastfmAdapter.removePlaylistItems(account, playlistId, [id, id], async (items) => {
            removed.push(...items)
        })
        expect(added).toEqual([id])
        expect(removed).toEqual([id])
        for (const [index, method] of ["track.love", "track.unlove"].entries()) {
            const [url, init] = fetchSpy.mock.calls[index + 1]!
            expect(String(url)).toBe("https://ws.audioscrobbler.com/2.0/")
            expect(init?.method).toBe("POST")
            const form = init?.body as URLSearchParams
            expect(form.get("method")).toBe(method)
            expect(form.get("artist")).toBe("Björk")
            expect(form.get("track")).toBe(candidate.name)
            expect(form.get("sk")).toBe("session-key")
            expect(form.get("api_sig")).toBe(index === 0 ? "908f07a30f43daeb089db2ae5ee68b62" : signLastfmParams({method, artist: candidate.artist, track: candidate.name, sk: "session-key", api_key: "example"}, "shared"))
        }
        expect(fetchSpy).toHaveBeenCalledTimes(3)
    })

    test("supports title-only manual match searches while skipping artistless automated matches", async () => {
        expect(await lastfmAdapter.searchTrack(account, {trackId: "other", itemId: "other", title: "Jóga", artists: []})).toBeNull()
        expect(fetchSpy).not.toHaveBeenCalled()

        fetchSpy.mockResolvedValueOnce(Response.json({results: {trackmatches: {track: {name: "Jóga", artist: "Björk"}}}}))
        const candidates = await lastfmAdapter.searchTrackCandidates(account, {trackId: "other", itemId: "other", title: "Jóga", artists: []})
        expect(candidates).toHaveLength(1)
        expect(candidates[0]!.artists).toEqual(["Björk"])
        const search = new URL(String(fetchSpy.mock.calls[0]![0])).searchParams
        expect(search.get("track")).toBe("Jóga")
        expect(search.has("artist")).toBe(false)
    })

    test("only exposes HTTPS Last.fm track URLs", async () => {
        fetchSpy.mockResolvedValueOnce(
            Response.json({
                results: {
                    trackmatches: {
                        track: [
                            {name: "Safe", artist: "Artist", url: "https://www.last.fm/music/Artist/_/Safe"},
                            {name: "Unsafe", artist: "Artist", url: "javascript:alert(1)"},
                            {name: "Other", artist: "Artist", url: "https://evil.example/track"}
                        ]
                    }
                }
            })
        )
        const candidates = await lastfmAdapter.searchTrackCandidates(account, {trackId: "other", itemId: "other", title: "Safe", artists: ["Artist"]})
        expect(candidates.map((track) => track.url)).toEqual(["https://www.last.fm/music/Artist/_/Safe", undefined, undefined])
    })

    test("honors Last.fm's API-level rate limit even on HTTP 200", async () => {
        fetchSpy.mockResolvedValueOnce(Response.json({error: 29}, {headers: {"Retry-After": "2"}}))
        await expect(lastfmAdapter.getPlaylistItems(account, playlistId)).rejects.toMatchObject({statusCode: 429})
        expect(limiter.pausedForMs).toBeGreaterThan(0)
        expect(fetchSpy).toHaveBeenCalledTimes(1)
    })
})
