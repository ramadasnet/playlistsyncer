import {createHash} from "node:crypto"
import {createError} from "h3"
import {requireConfig} from "../../utils/config"
import {fetchWithRetry, parseRetryAfter} from "../../utils/fetch-retry"
import {getProviderRateLimiter, maxQueueWaitMs} from "./rate-limit"

// Last.fm signs the UTF-8 parameters before form encoding, excluding the response format.
export function signLastfmParams(params: Record<string, string>, secret: string): string {
    const payload = Object.keys(params)
        .sort()
        .map((key) => key + params[key])
        .join("")
    return createHash("md5")
        .update(payload + secret)
        .digest("hex")
}

// Apply the shared rate limit to Last.fm's public and signed API calls.
export async function lastfmRequest<T>(method: string, params: Record<string, string>, options: {signed?: boolean; write?: boolean; singleAttempt?: boolean} = {}): Promise<T> {
    const fields = {method, api_key: requireConfig("lastfmApiKey"), ...params}
    const form = new URLSearchParams(fields)
    if (options.signed) form.set("api_sig", signLastfmParams(fields, requireConfig("lastfmSharedSecret")))
    form.set("format", "json")
    const url = new URL("https://ws.audioscrobbler.com/2.0/")
    if (!options.write) url.search = form.toString()
    const limiter = getProviderRateLimiter("lastfm")
    const headers = {"User-Agent": "PlaylistSyncer (+https://playlistsyncer.com)"}
    const response = await fetchWithRetry(url, options.write ? {method: "POST", body: form, headers} : {headers}, {
        label: "Last.fm.request",
        maxRetries: options.singleAttempt ? 0 : 3,
        maxRetryAfterMs: maxQueueWaitMs,
        beforeAttempt: (signal) => limiter.acquire(signal),
        onRateLimited: (delay) => limiter.onRateLimited(delay)
    })
    const result = (await response.json().catch(() => null)) as (T & {error?: number}) | null
    if (response.status === 429 || result?.error === 29) {
        if (response.status !== 429) limiter.onRateLimited(parseRetryAfter(response.headers.get("Retry-After")))
        throw createError({statusCode: 429, statusMessage: "Last.fm API is rate limited; try again later"})
    }
    if (result?.error === 9) {
        throw createError({statusCode: 409, statusMessage: "Last.fm session expired or was revoked; reconnect the account"})
    }
    if (!response.ok || !result || result.error) {
        throw createError({statusCode: 502, statusMessage: `Last.fm ${method} failed (${result?.error ?? response.status})`})
    }
    return result
}
