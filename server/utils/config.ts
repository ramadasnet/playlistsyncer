// Parse and cache the server settings loaded by SetMeUp (settings files and PLS_ environment overrides).

import {BlockList, isIP} from "node:net"
import {z} from "zod"
import {parseBooleanEnvFlag} from "../../shared/env-flag"
import logger from "./logger"
import {readSetting, settingEnvName} from "./settings"

const optionalCredential = z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional())
// A PEM key kept on one line in .env or a secret store uses literal \n separators.
const optionalPrivateKey = optionalCredential.transform((value) => value?.replace(/\\n/g, "\n"))
// User event webhooks may point at internal receivers, so plain http is allowed.
const webhookUrlList = z.preprocess(
    (value) =>
        typeof value === "string"
            ? value
                  .split(",")
                  .map((url) => url.trim())
                  .filter(Boolean)
            : value,
    z.array(z.url({protocol: /^https?$/}))
)
const port = z.coerce.number().int().min(1).max(65535)
const booleanFlag = z.preprocess((value) => {
    const parsed = parseBooleanEnvFlag(value)
    return parsed === undefined ? value : parsed
}, z.boolean())
// Requests per minute allowed for a provider API; 0 disables pacing but keeps the rate limit cooldown.
const requestsPerMinute = z.coerce.number().int().min(0)
const originUrl = (settingPath: string) =>
    z
        .string()
        .url()
        .refine((value) => new URL(value).pathname === "/" && !new URL(value).search && !new URL(value).hash, {
            message: `${settingPath} must contain only an origin`
        })
        .transform((value) => new URL(value).origin)
const appUrl = originUrl("app.url")

export const cloudflareSmtpHost = "smtp.mx.cloudflare.net"
export const cloudflareSmtpUser = "api_token"

const serverConfigSchema = z.object({
    appUrl,
    mongodbUri: optionalCredential,
    mongodbDatabase: z.string().min(1),
    ragpulseProjectId: optionalCredential,
    ragpulseUrl: originUrl("ragpulse.url"),
    sessionSecret: optionalCredential,
    tokenEncryptionKey: optionalCredential,
    schedulerSecret: optionalCredential,
    spotifyClientId: optionalCredential,
    spotifyClientSecret: optionalCredential,
    creemApiKey: optionalCredential,
    creemWebhookSecret: optionalCredential,
    creemProProductId: optionalCredential,
    creemLifetimeProductId: optionalCredential,
    creemServer: z.enum(["test", "prod"]),
    googleClientId: optionalCredential,
    googleClientSecret: optionalCredential,
    amazonClientId: optionalCredential,
    amazonClientSecret: optionalCredential,
    amazonMusicApiBaseUrl: optionalCredential,
    tidalClientId: optionalCredential,
    tidalClientSecret: optionalCredential,
    soundcloudClientId: optionalCredential,
    soundcloudClientSecret: optionalCredential,
    lastfmApiKey: optionalCredential,
    lastfmSharedSecret: optionalCredential,
    appleTeamId: optionalCredential,
    appleClientId: optionalCredential,
    appleSigninKeyId: optionalCredential,
    appleSigninPrivateKey: optionalPrivateKey,
    spotifyMaxRequestsPerMinute: requestsPerMinute,
    youtubeMaxRequestsPerMinute: requestsPerMinute,
    tidalMaxRequestsPerMinute: requestsPerMinute,
    soundcloudMaxRequestsPerMinute: requestsPerMinute,
    lastfmMaxRequestsPerMinute: requestsPerMinute,
    appleMaxRequestsPerMinute: requestsPerMinute,
    amazonMaxRequestsPerMinute: requestsPerMinute,
    userProviderRequestsPerMinute: requestsPerMinute,
    syncIntervalMinutes: z.coerce.number().int().min(1),
    smtpHost: optionalCredential,
    smtpPort: port,
    smtpUser: optionalCredential,
    smtpPassword: optionalCredential,
    smtpFrom: optionalCredential,
    cloudflareApiToken: optionalCredential,
    safeMode: booleanFlag,
    userWebhookUrls: webhookUrlList,
    // Seconds a stopping process waits for in-flight sync runs; keep it below the container's stop grace period.
    shutdownTimeoutSeconds: z.coerce.number().int().min(1)
})

export type ServerConfig = z.infer<typeof serverConfigSchema>

// Validate configuration values over the defaults from the settings files; a blank value, such as one cleared in Admin, uses the default.
export function parseServerConfig(values: Record<string, unknown>): ServerConfig {
    const defined = Object.entries(values).filter(([, value]) => value !== undefined && value !== "")
    return serverConfigSchema.parse({...getEnvironmentConfig({NODE_ENV: process.env.NODE_ENV}), ...Object.fromEntries(defined)})
}

let cachedConfig: ServerConfig | undefined

export function applyServerConfig(config: ServerConfig): void {
    cachedConfig = config
}

// Drop the cached configuration so a test can observe environment changes.
export function clearServerConfigCache(): void {
    cachedConfig = undefined
}

// Setting path of each config field in settings.json.
export const serverConfigPaths = {
    appUrl: "app.url",
    mongodbUri: "mongodb.uri",
    mongodbDatabase: "mongodb.database",
    ragpulseProjectId: "ragpulse.projectId",
    ragpulseUrl: "ragpulse.url",
    sessionSecret: "security.sessionSecret",
    tokenEncryptionKey: "security.tokenEncryptionKey",
    schedulerSecret: "security.schedulerSecret",
    spotifyClientId: "spotify.clientId",
    spotifyClientSecret: "spotify.clientSecret",
    creemApiKey: "creem.apiKey",
    creemWebhookSecret: "creem.webhookSecret",
    creemProProductId: "creem.proProductId",
    creemLifetimeProductId: "creem.lifetimeProductId",
    creemServer: "creem.server",
    googleClientId: "google.clientId",
    googleClientSecret: "google.clientSecret",
    amazonClientId: "amazon.clientId",
    amazonClientSecret: "amazon.clientSecret",
    amazonMusicApiBaseUrl: "amazon.musicApiBaseUrl",
    tidalClientId: "tidal.clientId",
    tidalClientSecret: "tidal.clientSecret",
    soundcloudClientId: "soundcloud.clientId",
    soundcloudClientSecret: "soundcloud.clientSecret",
    lastfmApiKey: "lastfm.apiKey",
    lastfmSharedSecret: "lastfm.sharedSecret",
    appleTeamId: "apple.teamId",
    appleClientId: "apple.clientId",
    appleSigninKeyId: "apple.signinKeyId",
    appleSigninPrivateKey: "apple.signinPrivateKey",
    spotifyMaxRequestsPerMinute: "spotify.maxRequestsPerMinute",
    youtubeMaxRequestsPerMinute: "youtube.maxRequestsPerMinute",
    tidalMaxRequestsPerMinute: "tidal.maxRequestsPerMinute",
    soundcloudMaxRequestsPerMinute: "soundcloud.maxRequestsPerMinute",
    lastfmMaxRequestsPerMinute: "lastfm.maxRequestsPerMinute",
    appleMaxRequestsPerMinute: "apple.maxRequestsPerMinute",
    amazonMaxRequestsPerMinute: "amazon.maxRequestsPerMinute",
    userProviderRequestsPerMinute: "users.providerRequestsPerMinute",
    syncIntervalMinutes: "sync.intervalMinutes",
    smtpHost: "smtp.host",
    smtpPort: "smtp.port",
    smtpUser: "smtp.user",
    smtpPassword: "smtp.password",
    smtpFrom: "smtp.from",
    cloudflareApiToken: "cloudflare.apiToken",
    safeMode: "app.safeMode",
    userWebhookUrls: "app.userWebhookUrls",
    shutdownTimeoutSeconds: "app.shutdownTimeoutSeconds"
} as const

type ServerConfigField = keyof typeof serverConfigPaths

// Environment variable and Infisical secret name of each field, such as PLS_smtp_password.
export const serverConfigKeys = Object.fromEntries(Object.entries(serverConfigPaths).map(([field, path]) => [field, settingEnvName(path)])) as Record<ServerConfigField, string>

// Read the settings files, environment overrides and (for the process environment) the Infisical secrets loaded on startup.
// CLOUDFLARE_API_TOKEN is the shared fallback when cloudflare.apiToken is not set.
export function getEnvironmentConfig(env: Record<string, string | undefined> = process.env, infisical = env === process.env): Record<ServerConfigField, unknown> {
    const values = Object.fromEntries(Object.entries(serverConfigPaths).map(([field, path]) => [field, readSetting(path, env, infisical)])) as Record<ServerConfigField, unknown>
    return {...values, cloudflareApiToken: values.cloudflareApiToken || env.CLOUDFLARE_API_TOKEN}
}

// Keep synchronous consumers on the last validated configuration.
export function getServerConfig(): ServerConfig {
    return (cachedConfig ??= parseServerConfig(getEnvironmentConfig()))
}

export function isCreemConfigured(config = getServerConfig()): boolean {
    return Boolean(config.creemApiKey && config.creemWebhookSecret && config.creemProProductId)
}

// Unspecified, private, shared (CGNAT), loopback, and link-local ranges cannot be a public origin.
const nonPublicAddresses = new BlockList()
for (const [address, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16]
] as const) {
    nonPublicAddresses.addSubnet(address, prefix, "ipv4")
}
for (const [address, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["fc00::", 7],
    ["fe80::", 10]
] as const) {
    nonPublicAddresses.addSubnet(address, prefix, "ipv6")
}

// Whether a URL hostname (already normalized by URL) names this machine or a non-public network.
function isNonPublicHostname(hostname: string): boolean {
    // URL keeps one trailing dot, so localhost. is still the loopback name.
    const dnsName = hostname.replace(/\.$/, "")
    if (dnsName === "localhost" || dnsName.endsWith(".localhost")) {
        return true
    }
    const address = hostname.replace(/^\[|\]$/g, "")
    const version = isIP(address)
    // IPv4-mapped IPv6 is rejected outright; Bun's BlockList would match every IPv4 address against a mapped range.
    if (version === 6 && address.startsWith("::ffff:")) {
        return true
    }
    return version !== 0 && nonPublicAddresses.check(address, version === 6 ? "ipv6" : "ipv4")
}

export function isPublicAppOrigin(origin: string): boolean {
    const url = new URL(origin)
    return url.protocol === "https:" && !isNonPublicHostname(url.hostname)
}

/**
 * Lists configuration problems for one process before it starts serving.
 * @param config Parsed server configuration.
 * @param role Process being started; the website needs sessions, the jobs process needs the scheduler secret.
 * @param production Whether this is a production start, where errors must stop the process.
 * @returns Errors that block a production start, and warnings that are only logged.
 */
export function checkStartupConfig(config: ServerConfig, role: "website" | "jobs", production = process.env.NODE_ENV === "production"): {errors: string[]; warnings: string[]} {
    const errors: string[] = []
    const warnings: string[] = []
    if (!production) {
        return {errors, warnings}
    }

    const required = {
        [serverConfigKeys.mongodbUri]: config.mongodbUri,
        [serverConfigKeys.tokenEncryptionKey]: config.tokenEncryptionKey,
        ...(role === "website" ? {[serverConfigKeys.sessionSecret]: config.sessionSecret} : {[serverConfigKeys.schedulerSecret]: config.schedulerSecret})
    }
    for (const [name, value] of Object.entries(required)) {
        if (!value) errors.push(`${name} is required`)
    }
    if (!isPublicAppOrigin(config.appUrl)) {
        errors.push(`${serverConfigKeys.appUrl} must be the public https origin, not ${config.appUrl}`)
    }
    if ((config.creemApiKey || config.creemWebhookSecret || config.creemProProductId || config.creemLifetimeProductId) && !isCreemConfigured(config)) {
        warnings.push("Creem subscriptions are disabled: configure creem.apiKey, creem.webhookSecret, and creem.proProductId together")
    }
    if (!config.smtpHost) {
        warnings.push(
            role === "website"
                ? `${serverConfigKeys.smtpHost} is not set; no email is sent, so users whose provider shares no email (all SoundCloud users) cannot confirm one or enable weekly summaries`
                : `${serverConfigKeys.smtpHost} is not set; weekly sync summaries are not sent`
        )
    }
    return {errors, warnings}
}

// Log startup configuration warnings, and throw when this process must not start.
export function assertStartupConfig(role: "website" | "jobs"): void {
    const {errors, warnings} = checkStartupConfig(getServerConfig(), role)
    for (const warning of warnings) {
        logger.warn("Config.startup", warning)
    }
    if (errors.length) {
        throw new Error(`Invalid production configuration: ${errors.join("; ")}`)
    }
}

// Return a required setting or fail with a service-unavailable response.
export function requireConfig<K extends keyof ServerConfig>(key: K): NonNullable<ServerConfig[K]> {
    const value = getServerConfig()[key]
    if (!value) {
        throw createError({statusCode: 503, statusMessage: `Missing required configuration: ${key}`})
    }
    return value as NonNullable<ServerConfig[K]>
}
