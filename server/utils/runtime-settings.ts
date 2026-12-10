import {createHmac} from "node:crypto"
import {z} from "zod"
import {cloudflareSmtpHost, cloudflareSmtpUser, getEnvironmentConfig, isPublicAppOrigin, parseServerConfig, serverConfigPaths} from "./config"
import {readInfisicalSecrets, runtimeInfisicalConnection, saveInfisicalSecrets} from "./infisical"
import {getSettingPath, type SettingsTree} from "./settings"

export const settingGroups = [
    {label: "Spotify", fields: {spotifyClientId: {label: "Client ID"}, spotifyClientSecret: {label: "Client secret", secret: true}}},
    {label: "YouTube Music", fields: {googleClientId: {label: "Google client ID"}, googleClientSecret: {label: "Google client secret", secret: true}}},
    {label: "Amazon Music", fields: {amazonClientId: {label: "Client ID"}, amazonClientSecret: {label: "Client secret", secret: true}}},
    {label: "TIDAL", fields: {tidalClientId: {label: "Client ID"}, tidalClientSecret: {label: "Client secret", secret: true}}},
    {label: "SoundCloud", fields: {soundcloudClientId: {label: "Client ID"}, soundcloudClientSecret: {label: "Client secret", secret: true}}},
    {label: "Last.fm", fields: {lastfmApiKey: {label: "API key"}, lastfmSharedSecret: {label: "Shared secret", secret: true}}},
    {
        label: "Creem",
        fields: {
            creemApiKey: {label: "API key", secret: true},
            creemWebhookSecret: {label: "Webhook secret", secret: true},
            creemProProductId: {label: "Yearly subscription product ID"},
            creemLifetimeProductId: {label: "Lifetime product ID"},
            creemServer: {label: "Environment", hint: "prod or test"}
        }
    },
    {
        label: "Apple Music",
        fields: {
            appleTeamId: {label: "Team ID"},
            appleClientId: {label: "Client ID"},
            appleSigninKeyId: {label: "Sign-in key ID"},
            appleSigninPrivateKey: {label: "Sign-in private key", secret: true, hint: "PEM text, or a single line with escaped newlines"}
        }
    },
    {
        label: "SMTP",
        fields: {
            smtpHost: {label: "Host"},
            smtpPort: {label: "Port"},
            smtpUser: {label: "Username"},
            smtpPassword: {label: "Password", secret: true},
            smtpFrom: {label: "From address"},
            cloudflareApiToken: {label: "Cloudflare API token", secret: true, hint: "Password for the default Cloudflare SMTP host and user when Password is not set"}
        }
    },
    {
        label: "Application",
        fields: {
            appUrl: {label: "Public site origin"},
            syncIntervalMinutes: {label: "Sync interval (minutes)"},
            safeMode: {label: "Safe mode", hint: "true or false"},
            userWebhookUrls: {label: "User event webhook URLs", secret: true, hint: "Comma-separated HTTP or HTTPS URLs"},
            shutdownTimeoutSeconds: {label: "Shutdown timeout (seconds)"}
        }
    },
    {
        label: "Rate limits",
        fields: {
            spotifyMaxRequestsPerMinute: {label: "Spotify requests per minute"},
            youtubeMaxRequestsPerMinute: {label: "YouTube Music requests per minute"},
            tidalMaxRequestsPerMinute: {label: "TIDAL requests per minute"},
            soundcloudMaxRequestsPerMinute: {label: "SoundCloud requests per minute"},
            lastfmMaxRequestsPerMinute: {label: "Last.fm requests per minute"},
            appleMaxRequestsPerMinute: {label: "Apple Music requests per minute"},
            amazonMaxRequestsPerMinute: {label: "Amazon Music requests per minute"},
            userProviderRequestsPerMinute: {label: "Provider requests per user per minute"}
        }
    }
] as const satisfies readonly {label: string; fields: Partial<Record<keyof ReturnType<typeof getEnvironmentConfig>, {label: string; secret?: boolean; hint?: string}>>}[]

type FieldKeys<T> = T extends {fields: infer Fields} ? keyof Fields : never
type SettingKey = FieldKeys<(typeof settingGroups)[number]>
const settingKeys = settingGroups.flatMap(({fields}) => Object.keys(fields)) as SettingKey[]
const settingsSchema = z.partialRecord(z.enum(settingKeys), z.string())
export const settingsUpdateSchema = z.strictObject({
    revision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
    changes: z.partialRecord(z.enum(settingKeys), z.string().max(16_384)).refine((changes) => Object.keys(changes).length > 0)
})
type Settings = z.infer<typeof settingsSchema>
type SettingsUpdate = z.infer<typeof settingsUpdateSchema>

// Nest changed fields under their setting paths, which SetMeUp saves as smtp_password and so on.
function settingsTree(entries: [SettingKey, string][]): SettingsTree {
    const tree: SettingsTree = {}
    for (const [name, value] of entries) {
        const keys = serverConfigPaths[name].split(".")
        const leaf = keys.pop()!
        let node = tree
        for (const key of keys) node = (node[key] ??= {}) as SettingsTree
        node[leaf] = value
    }
    return tree
}

export class InvalidRuntimeSettings extends Error {
    constructor(readonly fields: string[]) {
        super("Invalid application settings")
    }
}

export class StaleRuntimeSettings extends Error {}

function runtimeDefaults() {
    return getEnvironmentConfig(process.env, false)
}

function fileDefaults() {
    return getEnvironmentConfig({NODE_ENV: process.env.NODE_ENV}, false)
}

// Environment variables take precedence over Infisical, so stored values apply only to fields the environment leaves at the settings file default.
export function mergeRuntimeSettings(values: Settings, environment = runtimeDefaults(), files = fileDefaults()) {
    const fromEnvironment = Object.fromEntries(Object.entries(environment).filter(([field, value]) => String(value) !== String(files[field as keyof typeof files])))
    const merged = {...files, ...values, ...fromEnvironment}
    try {
        const config = parseServerConfig(merged)
        if (process.env.NODE_ENV === "production" && !isPublicAppOrigin(config.appUrl)) throw new InvalidRuntimeSettings(["appUrl"])
        return config
    } catch (error) {
        if (error instanceof z.ZodError) throw new InvalidRuntimeSettings([...new Set(error.issues.map(({path}) => String(path[0])))])
        throw error
    }
}

// Merge the stored values that still validate, so Admin can show and repair one that no longer parses.
export function mergeValidRuntimeSettings(values: Settings) {
    const valid = {...values}
    for (;;) {
        try {
            return {config: mergeRuntimeSettings(valid), invalid: Object.keys(values).filter((name) => !Object.hasOwn(valid, name)) as SettingKey[]}
        } catch (error) {
            if (!(error instanceof InvalidRuntimeSettings)) throw error
            const stored = error.fields.filter((name) => Object.hasOwn(valid, name)) as SettingKey[]
            // The deployment defaults themselves are invalid; nothing stored in Infisical can be blamed.
            if (!stored.length) throw error
            for (const name of stored) delete valid[name]
        }
    }
}

export async function readRuntimeSettings(connection = runtimeInfisicalConnection()) {
    const values: Settings = {}
    if (!connection) return {revision: null, values}
    const secrets = await readInfisicalSecrets(connection)
    for (const name of settingKeys) {
        const value = getSettingPath(secrets, serverConfigPaths[name])
        if (typeof value === "string") values[name] = value
    }
    const revision = Object.keys(values).length ? createHmac("sha256", connection.clientSecret).update(JSON.stringify(values)).digest("hex") : null
    return {revision, values}
}

let pendingUpdate = Promise.resolve()

export function updateRuntimeSettings({revision, changes}: SettingsUpdate) {
    const update = pendingUpdate.then(async () => {
        const connection = runtimeInfisicalConnection()
        if (!connection) throw new Error("Infisical is not configured")
        const current = await readRuntimeSettings(connection)
        if (current.revision !== revision) throw new StaleRuntimeSettings()

        const entries = Object.entries(changes) as [SettingKey, string][]
        const untrimmed = entries.filter(([, value]) => value.trim() !== value)
        if (untrimmed.length) throw new InvalidRuntimeSettings(untrimmed.map(([name]) => name))
        const previous = mergeValidRuntimeSettings(current.values).config
        const next = mergeRuntimeSettings({...current.values, ...changes})
        if ((next.smtpHost !== previous.smtpHost || next.smtpPort !== previous.smtpPort) && next.smtpUser && next.smtpPassword && next.smtpPassword === previous.smtpPassword) {
            throw new InvalidRuntimeSettings(["smtpPassword"])
        }
        // CLOUDFLARE_API_TOKEN authenticates only the default Cloudflare profile, so leaving it for another relay without a password would silently send mail unauthenticated.
        const usesCloudflareToken = (config: typeof next) => config.smtpHost === cloudflareSmtpHost && config.smtpUser === cloudflareSmtpUser && !config.smtpPassword && Boolean(config.cloudflareApiToken)
        if (usesCloudflareToken(previous) && !usesCloudflareToken(next) && next.smtpUser && !next.smtpPassword) {
            throw new InvalidRuntimeSettings(["smtpPassword"])
        }
        await saveInfisicalSecrets(settingsTree(entries), connection)

        const saved = await readRuntimeSettings(connection)
        if (entries.some(([name, value]) => saved.values[name] !== value)) throw new Error("Saved settings are not yet visible in Infisical")
        return saved
    })
    pendingUpdate = update.then(
        () => undefined,
        () => undefined
    )
    return update
}
