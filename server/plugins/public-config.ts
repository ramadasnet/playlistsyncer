// Keep public runtime config aligned with the server environment on every request.

import {supportChatUrl} from "../../shared/support-chat"
import {getServerConfig} from "../utils/config"
import {readSetting} from "../utils/settings"

// Public settings otherwise keep their build-time values when a deployment overrides them with PLS_ variables.
export default defineNitroPlugin((nitroApp) => {
    nitroApp.hooks.hook("request", (event) => {
        const serverConfig = getServerConfig()
        const config = useRuntimeConfig(event)
        config.public.appName = String(readSetting("app.name") || config.public.appName)
        config.public.supportEmail = String(readSetting("app.supportEmail") || config.public.supportEmail)
        config.public.supportChatUrl = supportChatUrl(serverConfig.ragpulseUrl, serverConfig.ragpulseProjectId)
        config.public.siteUrl = serverConfig.appUrl
        config.public.syncIntervalMinutes = serverConfig.syncIntervalMinutes
        config.public.safeMode = serverConfig.safeMode
    })
})
