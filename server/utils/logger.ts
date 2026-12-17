// Configure structured, secret-masking application logging.
import logger from "anyhow"
import {parseBooleanEnvFlag} from "../../shared/env-flag"
import {readSetting} from "./settings"

// Keys are compared lowercased, so camelCase and snake_case spellings of the same field both match.
const maskedFields = new Set(
    [
        "accessToken",
        "access_token",
        "refreshToken",
        "refresh_token",
        "id_token",
        "token",
        "authorization",
        "password",
        "secret",
        "clientSecret",
        "client_secret",
        "codeVerifier",
        "code_verifier",
        "sessionSecret",
        "tokenEncryptionKey",
        "schedulerSecret",
        "smtpPassword",
        "cloudflareApiToken",
        "cloudflare_api_token",
        "emailVerificationTokenHash",
        "confirmationToken"
    ].map((field) => field.toLowerCase())
)

const redacted = "[***]"
const truncated = "[truncated]"

// Return a copy of plain objects and arrays with secret fields replaced, leaving class instances such as ObjectId untouched.
function maskSecrets(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== "object") {
        return value
    }
    // A deeper object is omitted whole, so a buried secret cannot be logged unchanged.
    if (depth > 10) {
        return truncated
    }
    if (Array.isArray(value)) {
        return value.map((item) => maskSecrets(item, depth + 1))
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
        return value
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskedFields.has(key.toLowerCase()) ? redacted : maskSecrets(item, depth + 1)]))
}

logger.setup("console")
logger.setOptions({
    appName: "PlaylistSync",
    timestamp: process.env.NODE_ENV !== "production",
    levelOnConsole: true,
    // anyhow's built-in maskSecrets does not redact whole secret objects, so masking runs as a custom preprocessor.
    preprocessors: ["friendlyErrors", (args: unknown[]) => args.map((arg) => maskSecrets(arg))],
    uncaughtExceptions: true,
    unhandledRejections: true
})

// anyhow 4 skips custom preprocessors on debug(), so its arguments are masked before they reach anyhow.
const debug = logger.debug
logger.debug = (...args: unknown[]) => debug(...args.map((arg) => maskSecrets(arg)))

if (process.env.NODE_ENV === "production" && parseBooleanEnvFlag(readSetting("logging.json")) === true) {
    logger.setOptions({levelOnConsole: false})
    logger.setup({
        name: "gcloud",
        log(level: string, message: string) {
            const severity = level.toUpperCase() === "WARN" ? "WARNING" : level.toUpperCase()
            console.log(JSON.stringify({severity, message}))
        }
    })
}

export default logger
