// Shared contracts implemented by each music provider adapter.
import type {Provider, ProviderAccountDocument} from "~~/shared/types/domain"

// A provider playlist summary used by the sync workflow.
export interface ProviderPlaylist {
    id: string
    name: string
    description?: string
    imageUrl?: string
    // Absent when the provider does not report a track count with the playlist.
    itemCount?: number
}

// A provider track with both display metadata and provider identifiers.
export interface ProviderTrack {
    itemId: string
    trackId: string
    canonicalKey?: string
    title: string
    artists: string[]
    album?: string
    durationMs?: number
    isrc?: string
    imageUrl?: string
    // Public page for the track, when it cannot be derived from the track ID.
    url?: string
    // The provider still lists this entry but no longer returns its track metadata.
    unavailable?: boolean
}

// Identifiers returned after tracks are added to a playlist.
export interface AddedTrackIds {
    providerTrackId: string
    providerItemId?: string
}

// Progress callback for completed track additions.
export type TrackAdditionProgress = (tracks: AddedTrackIds[]) => Promise<void>

// Progress callback for completed track removals.
export type TrackRemovalProgress = (itemIds: string[]) => Promise<void>

// Operations required to synchronize one provider's playlists.
export interface ProviderAdapter {
    provider: Provider
    // The provider API can add tracks to a playlist but not remove them, so removals stay in place.
    appendOnly?: boolean
    // The provider stores membership, not multiple occurrences of the same recording.
    uniqueTracks?: boolean
    // writableOnly limits the list to playlists the account can update. Source listings omit it.
    listPlaylists(account: ProviderAccountDocument, options?: {writableOnly?: boolean}): Promise<ProviderPlaylist[]>
    createPlaylist(account: ProviderAccountDocument, name: string, description?: string): Promise<ProviderPlaylist>
    deletePlaylist(account: ProviderAccountDocument, playlistId: string): Promise<void>
    getPlaylistItems(account: ProviderAccountDocument, playlistId: string): Promise<ProviderTrack[]>
    searchTrack(account: ProviderAccountDocument, track: ProviderTrack): Promise<ProviderTrack | null>
    searchTrackCandidates(account: ProviderAccountDocument, track: ProviderTrack): Promise<ProviderTrack[]>
    getTrackDurations(account: ProviderAccountDocument, trackIds: string[]): Promise<Map<string, number>>
    addTracks(account: ProviderAccountDocument, playlistId: string, trackIds: string[], onAdded?: TrackAdditionProgress): Promise<void>
    removePlaylistItems(account: ProviderAccountDocument, playlistId: string, itemIds: string[], onRemoved?: TrackRemovalProgress): Promise<void>
}
