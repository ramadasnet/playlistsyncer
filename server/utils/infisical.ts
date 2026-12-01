import setmeup from "setmeup"
import {readSetting} from "./settings"

type Env = Record<string, string | undefined>
type SecretValues = Record<string, string>
type Connection = setmeup.InfisicalOptions & {clientId: string; clientSecret: string; projectId: string}

const preloadStateKey = Symbol.for("playlistsyncer.infisical.preload")
const state = globalThis as typeof globalThis & {[preloadStateKey]?: {fallback: Env; connection: Connection}}

function infisicalConnection(env: Env): Connection | undefined {
    const setting = (key: string) => String(readSetting(`infisical.${key}`, env) ?? "")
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
    return state[preloadStateKey]?.connection ?? infisicalConnection(process.env)
}

export function infisicalFallback(name: string) {
    const fallback = state[preloadStateKey]?.fallback
    return fallback && Object.hasOwn(fallback, name) ? fallback[name] : process.env[name]
}

function flatten(data: unknown, values: SecretValues, prefix = "") {
    if (!data || typeof data !== "object") return
    for (const [part, value] of Object.entries(data)) {
        const name = prefix + part
        if (typeof value === "string") values[name] = value
        else if (value && typeof value === "object") flatten(value, values, name + "_")
    }
}

export async function readInfisicalSecrets(connection: Connection): Promise<SecretValues> {
    const values: SecretValues = Object.create(null)
    try {
        flatten(await setmeup.newInstance().loadFromInfisical({...connection, rawValues: true}), values)
    } catch {
        throw new Error("Could not load Infisical secrets")
    }
    return values
}

export async function saveInfisicalSecrets(values: SecretValues, connection: Connection) {
    const nested: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(values)) {
        const parts = name.split("_")
        const key = parts.pop()!
        let target = nested
        for (const part of parts) target = (target[part] ??= {}) as Record<string, unknown>
        target[key] = value
    }
    try {
        await setmeup.newInstance().saveToInfisical(nested, connection)
    } catch {
        throw new Error("Could not save Infisical secrets")
    }
}

const bootstrapKeys = new Set(["PLS_infisical_clientId", "PLS_infisical_clientSecret", "PLS_infisical_projectId", "PLS_infisical_environment", "PLS_infisical_secretPath", "PLS_infisical_siteUrl"])

export async function preloadInfisicalSecrets(env: Env = process.env) {
    const connection = infisicalConnection(env)
    if (!connection) return
    const fallback: Env = Object.create(null)
    for (const [name, value] of Object.entries(await readInfisicalSecrets(connection))) {
        if (bootstrapKeys.has(name)) continue
        fallback[name] = env[name]
        env[name] = value
    }
    delete env.PLS_infisical_clientSecret
    if (env === process.env) state[preloadStateKey] = {connection, fallback}
}
