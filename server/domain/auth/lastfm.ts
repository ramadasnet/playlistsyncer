import {createError} from "h3"
import {requireConfig} from "../../utils/config"
import {lastfmRequest} from "../providers/lastfm-api"
import type {OAuthProfile} from "./providers"

// Last.fm echoes state as part of the callback URL rather than as an authorization parameter.
export function lastfmAuthorizeUrl(callback: string, state: string): string {
    const url = new URL("https://www.last.fm/api/auth/")
    const returnUrl = new URL(callback)
    returnUrl.searchParams.set("state", state)
    url.searchParams.set("api_key", requireConfig("lastfmApiKey"))
    url.searchParams.set("cb", returnUrl.href)
    return url.href
}

// Exchange a one-use authorization token for a revocable, non-expiring session key.
export async function exchangeLastfmToken(code: string): Promise<{token: {access_token: string; refresh_token?: never; expires_in?: never; scope?: never}; profile: OAuthProfile; scopes: string[]}> {
    const {session} = await lastfmRequest<{session?: {name?: string; key?: string}}>("auth.getSession", {token: code}, {signed: true, singleAttempt: true})
    if (!session?.name || !session.key) {
        throw createError({statusCode: 502, statusMessage: "Last.fm did not return a session"})
    }
    return {token: {access_token: session.key}, profile: {id: session.name.toLowerCase(), displayName: session.name, emailVerified: false}, scopes: []}
}
