import {createError} from "h3"
import {searchableTitle} from "../../../shared/catalog-search"
import {providerFlags} from "../../../shared/types/domain"
import {lastfmRequest} from "./lastfm-api"
import {findBestTrackMatch} from "./matching"
import {getAccessToken} from "./token"
import type {ProviderAdapter, ProviderTrack} from "./types"

type LastfmTrack = {name: string; artist: string | {name: string}; url?: string}
const lovedPlaylist = {id: providerFlags.lastfm.virtualPlaylistId!, name: "Loved Tracks"}

function checkPlaylist(id: string) {
    if (id !== lovedPlaylist.id) throw createError({statusCode: 404, statusMessage: "Last.fm API request failed (404): only Loved Tracks is available"})
}

function unsupportedPlaylistWrite(): never {
    throw createError({statusCode: 400, statusMessage: "Last.fm has one Loved Tracks playlist. It cannot be created or deleted."})
}

function toTrack(track: LastfmTrack): ProviderTrack {
    const artist = typeof track.artist === "string" ? track.artist : track.artist.name
    const trackId = `lastfm:${Buffer.from(JSON.stringify([artist, track.name])).toString("base64url")}`
    const url = track.url?.startsWith("https://www.last.fm/") ? track.url : undefined
    return {trackId, itemId: trackId, title: track.name, artists: [artist], ...(url ? {url} : {})}
}

function trackParams(id: string): {artist: string; track: string} {
    if (id.startsWith("lastfm:")) {
        try {
            const [artist, track] = JSON.parse(Buffer.from(id.slice("lastfm:".length), "base64url").toString("utf8"))
            if (typeof artist === "string" && artist && typeof track === "string" && track) return {artist, track}
        } catch {}
    }
    throw createError({statusCode: 400, statusMessage: "Invalid Last.fm track ID"})
}

export const lastfmAdapter: ProviderAdapter = {
    provider: "lastfm",
    uniqueTracks: true,
    async listPlaylists() {
        return [{...lovedPlaylist}]
    },
    async createPlaylist() {
        unsupportedPlaylistWrite()
    },
    async deletePlaylist() {
        unsupportedPlaylistWrite()
    },
    async getPlaylistItems(account, playlistId) {
        checkPlaylist(playlistId)
        const tracks = new Map<string, ProviderTrack>()
        for (let page = 1; ; page++) {
            const {lovedtracks} = await lastfmRequest<{lovedtracks: {track?: LastfmTrack | LastfmTrack[]; "@attr": {page: string; totalPages: string}}}>("user.getLovedTracks", {
                user: account.displayName,
                limit: "50",
                page: String(page)
            })
            const totalPages = Number(lovedtracks?.["@attr"]?.totalPages)
            if (!lovedtracks || !Number.isSafeInteger(totalPages) || totalPages < 0 || Number(lovedtracks["@attr"].page) !== page || (!lovedtracks.track && totalPages > 0)) {
                throw createError({statusCode: 502, statusMessage: "Last.fm returned an invalid Loved Tracks page"})
            }
            for (const item of lovedtracks.track ? [lovedtracks.track].flat() : []) {
                const track = toTrack(item)
                const key = JSON.stringify([track.artists[0]!.toLowerCase(), track.title.toLowerCase()])
                if (!tracks.has(key)) tracks.set(key, track)
            }
            if (page >= totalPages) break
        }
        return [...tracks.values()]
    },
    async searchTrackCandidates(_account, track) {
        const title = searchableTitle(track.title)
        const artist = track.artists[0]?.trim()
        if (!title) return []
        const {results} = await lastfmRequest<{results?: {trackmatches?: {track?: LastfmTrack | LastfmTrack[]}}}>("track.search", {track: title, ...(artist ? {artist} : {}), limit: "10"})
        const matches = results?.trackmatches?.track
        return matches ? [matches].flat().map(toTrack) : []
    },
    async searchTrack(account, track) {
        if (!track.artists[0]?.trim()) return null
        return findBestTrackMatch(track, await this.searchTrackCandidates(account, track))
    },
    async getTrackDurations() {
        return new Map()
    },
    async addTracks(account, playlistId, trackIds, onAdded) {
        checkPlaylist(playlistId)
        const sk = await getAccessToken(account)
        for (const id of new Set(trackIds)) {
            await lastfmRequest("track.love", {...trackParams(id), sk}, {signed: true, write: true})
            await onAdded?.([{providerTrackId: id, providerItemId: id}])
        }
    },
    async removePlaylistItems(account, playlistId, itemIds, onRemoved) {
        checkPlaylist(playlistId)
        const sk = await getAccessToken(account)
        for (const id of new Set(itemIds)) {
            await lastfmRequest("track.unlove", {...trackParams(id), sk}, {signed: true, write: true})
            await onRemoved?.([id])
        }
    }
}
