import {expect, test} from "bun:test"
import {effectScope, ref} from "vue"
import {useAccountPlaylistSelection} from "../app/composables/useAccountPlaylistSelection"
import type {PlaylistSummary} from "../app/types/api"

const lovedTracks = {id: "loved-tracks", name: "Loved Tracks"}
const spotifyPlaylist = {id: "mix", name: "Mix"}

test("changing accounts clears the selection and its options even if the new load fails", async () => {
    const scope = effectScope()
    const accountId = ref("")
    const error = new Error("Spotify unavailable")
    const errors: unknown[] = []
    const selection = scope.run(() =>
        useAccountPlaylistSelection(
            accountId,
            async (id) => {
                if (id === "spotify") throw error
                return [lovedTracks]
            },
            (failure) => errors.push(failure)
        )
    )!
    try {
        accountId.value = "lastfm"
        await Promise.resolve()
        selection.playlistId.value = lovedTracks.id
        expect(selection.playlist.value).toEqual(lovedTracks)

        accountId.value = "spotify"
        expect(selection.playlistId.value).toBe("")
        expect(selection.playlists.value).toEqual([])
        await Promise.resolve()
        expect(selection.loaded.value).toBe(false)
        expect(selection.playlist.value).toBeUndefined()
        expect(errors).toEqual([error])
    } finally {
        scope.stop()
    }
})

test("an outdated request cannot repopulate or invalidate the current account's options", async () => {
    const scope = effectScope()
    const accountId = ref("")
    const staleSuccess = Promise.withResolvers<PlaylistSummary[]>()
    const staleFailure = Promise.withResolvers<PlaylistSummary[]>()
    const errors: unknown[] = []
    const selection = scope.run(() =>
        useAccountPlaylistSelection(
            accountId,
            (id) => (id === "old-success" ? staleSuccess.promise : id === "old-failure" ? staleFailure.promise : Promise.resolve([spotifyPlaylist])),
            (failure) => errors.push(failure)
        )
    )!
    try {
        accountId.value = "old-success"
        accountId.value = "old-failure"
        accountId.value = "spotify"
        await Promise.resolve()
        staleSuccess.resolve([lovedTracks])
        staleFailure.reject(new Error("Outdated request"))
        await Promise.resolve()
        expect(errors).toEqual([])
        expect(selection.loaded.value).toBe(true)
        expect(selection.playlists.value).toEqual([spotifyPlaylist])
        selection.playlistId.value = lovedTracks.id
        expect(selection.playlist.value).toBeUndefined()
        selection.playlistId.value = spotifyPlaylist.id
        expect(selection.playlist.value).toEqual(spotifyPlaylist)
        accountId.value = ""
        expect(selection.playlistId.value).toBe("")
        expect(selection.loaded.value).toBe(false)
    } finally {
        scope.stop()
    }
})
