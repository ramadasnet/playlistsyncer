import {z} from "zod"
import {readSetting} from "../../../server/utils/settings"

/** Validate the independent admin application's settings (settings.json and PLS_admin_* overrides). */
export function parseAdminConfig(env: Record<string, string | undefined>) {
    const production = env.NODE_ENV === "production"
    return z
        .object({
            url: z
                .url()
                .refine((value) => {
                    const url = new URL(value)
                    return url.pathname === "/" && !url.search && !url.hash && (production ? url.protocol === "https:" : ["http:", "https:"].includes(url.protocol))
                }, "Admin URL must be an origin, using HTTPS in production")
                .transform((value) => new URL(value).origin),
            googleClientId: z.string().default(""),
            googleClientSecret: z.string().default(""),
            allowedEmails: z.array(z.email().transform((value) => value.toLowerCase())),
            sessionHours: z.coerce.number().int().min(1).max(24).default(8)
        })
        .parse({
            url: readSetting("admin.url", env) || (production ? "" : "http://localhost:3009"),
            googleClientId: readSetting("admin.google.clientId", env),
            googleClientSecret: readSetting("admin.google.clientSecret", env),
            allowedEmails: allowedEmails(readSetting("admin.allowedEmails", env)),
            sessionHours: readSetting("admin.sessionHours", env)
        })
}

// Comma-separated in PLS_admin_allowedEmails, an array in the settings files.
function allowedEmails(value: unknown): unknown {
    if (typeof value !== "string") return value
    return value
        .split(",")
        .map((email) => email.trim())
        .filter(Boolean)
}

/** Resolve settings on the server only; no credentials enter runtimeConfig.public. */
export function adminConfig() {
    return parseAdminConfig(process.env)
}

/** Deny access by default and compare normalized, verified Google email addresses. */
export function isAllowedAdmin(email: string, verified: boolean, config = adminConfig()): boolean {
    return verified && config.allowedEmails.includes(email.trim().toLowerCase())
}
