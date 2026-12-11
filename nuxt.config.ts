// https://nuxt.com/docs/api/configuration/nuxt-config
import {umamiOrigin, umamiWebsiteId} from "./shared/analytics"
import {isPublicSafeMode, parseBooleanEnvFlag} from "./shared/env-flag"
import {supportChatUrl} from "./shared/support-chat"
import {defaultSyncIntervalMinutes} from "./shared/sync-cadence"
import {readSetting} from "./server/utils/settings"

const appUrl = String(readSetting("app.url"))
const appHost = new URL(appUrl).hostname
const syncIntervalMinutes = Number(readSetting("sync.intervalMinutes") || defaultSyncIntervalMinutes)

export default defineNuxtConfig({
    compatibilityDate: "2025-07-15",
    ignore: ["admin/**"],
    app: {
        head: {
            htmlAttrs: {lang: "en"},
            meta: [{name: "theme-color", content: "#1d6b45"}],
            link: [
                {rel: "icon", type: "image/svg+xml", href: "/logo-mark.svg"},
                {rel: "apple-touch-icon", href: "/apple-touch-icon.png"}
            ],
            script: [{src: `${umamiOrigin}/script.js`, defer: true, "data-website-id": umamiWebsiteId}]
        }
    },
    css: ["~/assets/css/main.css"],
    // DevTools instruments the whole app; keep it opt-in so idle `nuxt dev` stays lean.
    devtools: {enabled: parseBooleanEnvFlag(readSetting("app.devtools")) === true},
    modules: ["@pinia/nuxt"],
    sourcemap: {
        server: false
    },
    vite: {
        server: {
            allowedHosts: process.env.NODE_ENV === "production" ? [appHost] : true,
            headers: {
                "Cache-Control": "no-store, max-age=0",
                "CDN-Cache-Control": "no-store",
                "Cloudflare-CDN-Cache-Control": "no-store"
            }
        },
        preview: {
            allowedHosts: process.env.NODE_ENV === "production" ? [appHost] : true
        }
    },
    nitro: {
        preset: "bun",
        sourceMap: false
    },
    routeRules: {"/support": {redirect: {to: "/help", statusCode: 301}}},
    runtimeConfig: {
        public: {
            appName: String(readSetting("app.name") || "PlaylistSyncer"),
            supportEmail: String(readSetting("app.supportEmail") ?? ""),
            supportChatUrl: supportChatUrl(readSetting("ragpulse.url"), readSetting("ragpulse.projectId")),
            siteUrl: appUrl,
            syncIntervalMinutes: Number.isInteger(syncIntervalMinutes) && syncIntervalMinutes > 0 ? syncIntervalMinutes : defaultSyncIntervalMinutes,
            safeMode: isPublicSafeMode(readSetting("app.safeMode"))
        }
    },
    typescript: {
        strict: true,
        tsConfig: {exclude: ["../admin/**"]},
        // Skip the persistent vue-tsc watcher during `nuxt dev` / `nuxt build`.
        // Typecheck with `bun run typecheck` or `bun run check` instead.
        typeCheck: false
    }
})
