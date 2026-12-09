// Load and save Infisical secrets with SetMeUp's built-in Infisical support. Secret names are setting paths
// with _ between levels (smtp_password is smtp.password), as SetMeUp maps them. The PLS_ prefix is optional
// (PLS_smtp_password also loads as smtp.password); when both names exist, the unprefixed secret wins.
import setmeup from "setmeup"
import {readSetting, useInfisicalSettings, type SettingsTree} from "./settings"

type Env = Record<string, string | undefined>
type Connection = setmeup.InfisicalOptions & {clientId: string; clientSecret: string; projectId: string}

const connectionKey = Symbol.for("playlistsyncer.infisical.connection")
const state = globalThis as typeof globalThis & {[connectionKey]?: Connection}

function infisicalConnection(env: Env): Connection | undefined {
    const setting = (key: string) => String(readSetting(`infisical.${key}`, env, false) ?? "")
    const [clientId, clientSecret, projectId] = [setting("clientId"), setting("clientSecret"), setting("projectId")]
    if (!clientId) return undefined
    if (!clientSecret || !projectId) throw new Error("infisical.clientSecret and infisical.projectId are required when infisical.clientId is set")
    return {
        clientId,
        clientSecret,
        projectId,
        environment: setting("environment"),
        secretPath: setting("secretPath"),
        siteUrl: setting("siteUrl"),
        expandSecretReferences: false
    }
}

export function runtimeInfisicalConnection() {
    return state[connectionKey] ?? infisicalConnection(process.env)
}

const isTree = (value: unknown): value is SettingsTree => Boolean(value) && typeof value === "object" && !Array.isArray(value)

// Fill the settings missing from target with those from source, recursively; existing values are kept.
function fillMissing(target: SettingsTree, source: SettingsTree): SettingsTree {
    for (const [key, value] of Object.entries(source)) {
        const current = target[key]
        if (current === undefined) target[key] = value
        else if (isTree(current) && isTree(value)) fillMissing(current, value)
    }
    return target
}

// SetMeUp maps PLS_smtp_password to PLS.smtp.password, so fold that branch into the unprefixed settings.
export function withoutPrefix(secrets: SettingsTree): SettingsTree {
    const {PLS: prefixed, ...settings} = secrets
    return isTree(prefixed) ? fillMissing(settings, prefixed) : secrets
}

export async function readInfisicalSecrets(connection: Connection): Promise<SettingsTree> {
    let secrets: SettingsTree | null
    try {
        secrets = await setmeup.newInstance().loadFromInfisical({...connection, rawValues: true})
    } catch {
        throw new Error("Could not load Infisical secrets")
    }
    return withoutPrefix(secrets ?? {})
}

export async function saveInfisicalSecrets(values: SettingsTree, connection: Connection) {
    try {
        await setmeup.newInstance().saveToInfisical(values, connection)
    } catch {
        throw new Error("Could not save Infisical secrets")
    }
}

// Called once on startup by server/preload.ts; the Infisical connection settings themselves are never read from Infisical.
export async function preloadInfisicalSecrets(env: Env = process.env): Promise<SettingsTree | undefined> {
    const connection = infisicalConnection(env)
    if (!connection) return undefined
    const {infisical: _bootstrap, ...settings} = await readInfisicalSecrets(connection)
    delete env.PLS_infisical_clientSecret
    if (env === process.env) {
        state[connectionKey] = connection
        useInfisicalSettings(settings)
    }
    return settings
}
