<script setup lang="ts">
const config = useRuntimeConfig()
const chatUrl = computed(() => config.public.supportChatUrl || "")
const supportEmail = computed(() => config.public.supportEmail || "")
const description = computed(() => {
    if (chatUrl.value) return "Chat with PlaylistSyncer support or email us if you need a human follow-up."
    if (supportEmail.value) return "Email PlaylistSyncer support if you need help."
    return "Find help for PlaylistSyncer."
})

usePageSeo({
    title: "Help",
    description
})
</script>

<template>
    <div class="shell page-shell support-page">
        <PageHeading title="Help" :description="description" />
        <iframe v-if="chatUrl" class="support-frame" :src="chatUrl" title="PlaylistSyncer support chat" loading="eager" referrerpolicy="strict-origin-when-cross-origin" allow="clipboard-write" />
        <p v-else-if="supportEmail" class="support-email">
            <a :href="`mailto:${supportEmail}`">{{ supportEmail }}</a>
        </p>
        <p v-else class="support-email">PlaylistSyncer is open source, please check our <a href="https://github.com/ramadasnet/playlistsyncer" target="_blank" rel="noopener noreferrer">GitHub</a> if you need support.</p>
    </div>
</template>
