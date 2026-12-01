// Read application settings with SetMeUp. settings.json holds the production defaults, settings.<NODE_ENV>.json
// the environment overrides, and any key can be overridden by PLS_ plus its path, for example PLS_smtp_password.
// An empty override is ignored, so the settings files keep providing the default.
import setmeup from "setmeup"

type Env = Record<string, string | undefined>
type Tree = Record<string, unknown>

const fileSettings = new Map<string, Tree>()

function loadFiles(nodeEnv: string): Tree {
    let settings = fileSettings.get(nodeEnv)
    if (!settings) {
        const instance = setmeup.newInstance()
        instance.load(["settings.json", `settings.${nodeEnv}.json`])
        settings = instance.settings as Tree
        fileSettings.set(nodeEnv, settings)
    }
    return settings
}

// Environment variable that overrides a setting path, following SetMeUp's underscore nesting.
export function settingEnvName(path: string): string {
    return `PLS_${path.replaceAll(".", "_")}`
}

export function readSetting(path: string, env: Env = process.env): unknown {
    const override = env[settingEnvName(path)]
    if (override !== undefined && override !== "") return override
    return path.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Tree)[key] : undefined), loadFiles(env.NODE_ENV || "development"))
}
