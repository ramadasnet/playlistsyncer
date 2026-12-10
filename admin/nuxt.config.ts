import {fileURLToPath} from "node:url"
import {readSetting} from "../server/utils/settings"

const shared = fileURLToPath(new URL("../shared", import.meta.url))
const configuredAdminUrl = String(readSetting("admin.url") || "")

export default defineNuxtConfig({
    compatibilityDate: "2025-07-15",
    devtools: {enabled: false},
    vite: {
        server: {
            allowedHosts: configuredAdminUrl ? [new URL(configuredAdminUrl).hostname] : []
        }
    },
    alias: {"~~/shared": shared},
    css: ["~/assets/admin.css"],
    nitro: {preset: "bun", alias: {"~~/shared": shared}},
    app: {head: {title: "PlaylistSyncer Admin", meta: [{name: "robots", content: "noindex, nofollow"}]}},
    typescript: {strict: true, typeCheck: false}
})
