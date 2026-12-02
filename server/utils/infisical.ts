// Load and save Infisical secrets with SetMeUp's built-in Infisical support. Secret names are setting paths
// with _ between levels and no prefix (smtp_password is smtp.password), as SetMeUp maps them.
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

export async function readInfisicalSecrets(connection: Connection): Promise<SettingsTree> {
    try {
        return (await setmeup.newInstance().loadFromInfisical({...connection, rawValues: true})) ?? {}
    } catch {
        throw new Error("Could not load Infisical secrets")
    }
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
