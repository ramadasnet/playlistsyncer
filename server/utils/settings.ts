// Read application settings with SetMeUp. settings.json holds the production defaults, settings.<NODE_ENV>.json
// the environment overrides, and any key can be overridden by PLS_ plus its path, for example PLS_smtp_password.
// An empty override is ignored, so the settings files keep providing the default. Secrets loaded from Infisical
// on startup take precedence over both.
import setmeup from "setmeup"

type Env = Record<string, string | undefined>
export type SettingsTree = Record<string, unknown>

// The preload and the bundled server each get their own module copy, so the Infisical settings live on globalThis.
const infisicalKey = Symbol.for("playlistsyncer.infisical.settings")
const state = globalThis as typeof globalThis & {[infisicalKey]?: SettingsTree}
const fileSettings = new Map<string, SettingsTree>()

function loadFiles(nodeEnv: string): SettingsTree {
    let settings = fileSettings.get(nodeEnv)
    if (!settings) {
        const instance = setmeup.newInstance()
        instance.load(["settings.json", `settings.${nodeEnv}.json`])
        settings = instance.settings as SettingsTree
        fileSettings.set(nodeEnv, settings)
    }
    return settings
}

export function getSettingPath(tree: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as SettingsTree)[key] : undefined), tree)
}

export function useInfisicalSettings(settings: SettingsTree | undefined): void {
    state[infisicalKey] = settings
}

// Environment variable that overrides a setting path, following SetMeUp's underscore nesting.
export function settingEnvName(path: string): string {
    return `PLS_${path.replaceAll(".", "_")}`
}

// Infisical applies only to the process environment, never to an explicit env passed by a caller.
export function readSetting(path: string, env: Env = process.env, infisical = env === process.env): unknown {
    const secret = infisical ? getSettingPath(state[infisicalKey], path) : undefined
    if (secret !== undefined) return secret
    const override = env[settingEnvName(path)]
    if (override !== undefined && override !== "") return override
    return getSettingPath(loadFiles(env.NODE_ENV || "development"), path)
}
