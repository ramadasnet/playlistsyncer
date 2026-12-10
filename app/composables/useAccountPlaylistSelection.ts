import {computed, ref, shallowRef, watch, type Ref} from "vue"
import type {PlaylistSummary} from "../types/api"

export function useAccountPlaylistSelection(accountId: Ref<string>, fetchPlaylists: (accountId: string) => Promise<PlaylistSummary[]>, onError: (error: unknown) => void) {
    const playlistId = ref("")
    const loadedPlaylists = shallowRef<PlaylistSummary[]>()
    const playlists = computed(() => loadedPlaylists.value ?? [])
    const playlist = computed(() => loadedPlaylists.value?.find((item) => item.id === playlistId.value))
    const loaded = computed(() => loadedPlaylists.value !== undefined)

    watch(
        accountId,
        async (id, _previousId, onCleanup) => {
            playlistId.value = ""
            loadedPlaylists.value = undefined
            if (!id) return

            let current = true
            onCleanup(() => {
                current = false
            })
            try {
                const items = await fetchPlaylists(id)
                if (current) loadedPlaylists.value = items
            } catch (error) {
                if (current) onError(error)
            }
        },
        {flush: "sync"}
    )

    return {playlistId, playlists, playlist, loaded}
}
