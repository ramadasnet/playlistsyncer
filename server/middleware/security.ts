// Add browser security headers, a strict CSP, and reject cross-site state mutations.
import {randomBytes} from "node:crypto"
import type {H3Event} from "h3"
import {umamiOrigin} from "../../shared/analytics"
import {supportChatOrigin} from "../../shared/support-chat"
import {getServerConfig} from "../utils/config"

const mutationMethods = new Set(["POST", "PUT", "PATCH", "DELETE"])
// Sign in with Apple posts its callback from appleid.apple.com; the handler only redirects to the GET callback.
const externalRoutes = new Set(["/api/auth/apple/callback", "/api/webhooks/creem"])
const csrfCookie = "ps_csrf"
const csrfHeader = "x-csrf-token"

// Strict default CSP; inline styles and scripts stay allowed because Nuxt ships them during hydration.
export function contentSecurityPolicy(): string {
    const {ragpulseUrl, ragpulseProjectId} = getServerConfig()
    const supportFrame = supportChatOrigin(ragpulseUrl, ragpulseProjectId)
    return [
        "default-src 'self'",
        // MusicKit JS asks the browser for Apple Music access; its authorization runs in an Apple popup.
        // Umami analytics loads its script and posts page events to the same self-hosted origin.
        `script-src 'self' 'unsafe-inline' https://js-cdn.music.apple.com ${umamiOrigin}`,
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data: https://fonts.gstatic.com",
        `connect-src 'self'${process.env.NODE_ENV === "production" ? "" : " ws:"} https://api.music.apple.com ${umamiOrigin}`,
        // The help page embeds the RAGPulse assistant when configured; its origin needs an explicit frame-src allowance.
        `frame-src 'self'${supportFrame ? ` ${supportFrame}` : ""} https://authorize.music.apple.com`,
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'"
    ].join("; ")
}

// Issue the double-submit CSRF cookie the first time the browser loads the app.
function issueCsrfCookie(event: H3Event) {
    if (!getCookie(event, csrfCookie)) {
        setCookie(event, csrfCookie, randomBytes(32).toString("base64url"), {
            httpOnly: false,
            secure: process.env.NODE_ENV === "production",
            sameSite: "strict",
            path: "/"
        })
    }
}

// Protect browser-originated mutations while allowing signed external callbacks.
export default defineEventHandler((event) => {
    setResponseHeaders(event, {
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": contentSecurityPolicy()
    })
    const path = getRequestURL(event).pathname
    if (!mutationMethods.has(event.method) || externalRoutes.has(path)) {
        issueCsrfCookie(event)
        return
    }
    const fetchSite = getHeader(event, "sec-fetch-site")
    const origin = getHeader(event, "origin")
    if (fetchSite === "cross-site" || (origin && origin !== new URL(getServerConfig().appUrl).origin)) {
        throw createError({statusCode: 403, statusMessage: "Cross-site mutation rejected"})
    }
    // Double-submit validation pairs the cookie issued on page loads with a request header.
    const cookieToken = getCookie(event, csrfCookie)
    const headerToken = getHeader(event, csrfHeader)
    if (!cookieToken || headerToken !== cookieToken) {
        throw createError({statusCode: 403, statusMessage: "Missing or invalid CSRF token"})
    }
})
