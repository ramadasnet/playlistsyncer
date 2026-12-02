import {describe, expect, test} from "bun:test"
import {isPublicSafeMode, parseBooleanEnvFlag} from "../shared/env-flag"
import {checkStartupConfig, getEnvironmentConfig, parseServerConfig} from "../server/utils/config"

const productionValues = {
    appUrl: "https://playlistsyncer.com",
    mongodbUri: "mongodb://db.example.com:27017/playlistsync",
    sessionSecret: "session-secret",
    tokenEncryptionKey: "encryption-key",
    schedulerSecret: "scheduler-secret"
}

describe("server configuration", () => {
    test("treats blank optional credentials as unconfigured", () => {
        const config = parseServerConfig({spotifyCredentials: "", tokenEncryptionKey: ""})

        expect(config.spotifyCredentials).toEqual([])
        expect(config.tokenEncryptionKey).toBeUndefined()
        expect(config.mongodbDatabase).toBe("playlistsyncer")
        expect(config.smtpHost).toBe("smtp.mx.cloudflare.net")
        expect(config.smtpUser).toBe("api_token")
        expect(config.smtpPort).toBe(465)
        expect(config.syncIntervalMinutes).toBe(720)
    })

    test("defaults SMTP to Cloudflare and preserves explicit overrides", () => {
        const config = parseServerConfig({smtpHost: "smtp.example.com", smtpUser: "custom-user"})

        expect(config.smtpHost).toBe("smtp.example.com")
        expect(config.smtpUser).toBe("custom-user")
    })

    test("defaults an unspecified or blank MongoDB database and preserves custom names", () => {
        expect(parseServerConfig({}).mongodbDatabase).toBe("playlistsyncer")
        expect(parseServerConfig({mongodbDatabase: ""}).mongodbDatabase).toBe("playlistsyncer")
        expect(parseServerConfig({mongodbDatabase: "custom-database"}).mongodbDatabase).toBe("custom-database")
    })

    test("parses the automatic sync interval in minutes", () => {
        expect(parseServerConfig({syncIntervalMinutes: "90"}).syncIntervalMinutes).toBe(90)
        expect(() => parseServerConfig({syncIntervalMinutes: 0})).toThrow()
        expect(() => parseServerConfig({syncIntervalMinutes: 1.5})).toThrow()
    })

    test("parses provider request limits per minute with defaults", () => {
        const defaults = parseServerConfig({spotifyMaxRequestsPerMinute: ""})
        const config = parseServerConfig({spotifyMaxRequestsPerMinute: "90", tidalMaxRequestsPerMinute: "0"})

        expect([defaults.spotifyMaxRequestsPerMinute, defaults.youtubeMaxRequestsPerMinute, defaults.tidalMaxRequestsPerMinute, defaults.soundcloudMaxRequestsPerMinute, defaults.amazonMaxRequestsPerMinute]).toEqual([120, 300, 60, 60, 60])
        expect(config.spotifyMaxRequestsPerMinute).toBe(90)
        expect(config.tidalMaxRequestsPerMinute).toBe(0)
        expect(() => parseServerConfig({youtubeMaxRequestsPerMinute: "-1"})).toThrow()
    })

    test("parses the per-user provider request limit with a default", () => {
        expect(parseServerConfig({}).userProviderRequestsPerMinute).toBe(40)
        expect(parseServerConfig({userProviderRequestsPerMinute: "0"}).userProviderRequestsPerMinute).toBe(0)
        expect(() => parseServerConfig({userProviderRequestsPerMinute: "-1"})).toThrow()
    })

    test("uses the configured application origin", () => {
        expect(getEnvironmentConfig({PLS_app_url: "https://dev.playlistsyncer.com"}).appUrl).toBe("https://dev.playlistsyncer.com")
        expect(parseServerConfig({appUrl: "https://dev.playlistsyncer.com/"}).appUrl).toBe("https://dev.playlistsyncer.com")
        expect(() => parseServerConfig({appUrl: "https://dev.playlistsyncer.com/base"})).toThrow()
    })

    test("reads defaults from settings.json and settings.<NODE_ENV>.json, with PLS_ overrides", () => {
        expect(getEnvironmentConfig({}).appUrl).toBe("http://localhost:3007")
        expect(getEnvironmentConfig({NODE_ENV: "development"}).mongodbUri).toBe("mongodb://localhost:27017/playlistsync")
        expect(getEnvironmentConfig({NODE_ENV: "production"}).appUrl).toBe("https://playlistsyncer.com")
        expect(getEnvironmentConfig({NODE_ENV: "production"}).mongodbUri).toBe("")
        expect(getEnvironmentConfig({NODE_ENV: "production", PLS_app_url: ""}).appUrl).toBe("https://playlistsyncer.com")
        expect(getEnvironmentConfig({NODE_ENV: "production", PLS_app_url: "https://custom.example.com"}).appUrl).toBe("https://custom.example.com")
        expect(getEnvironmentConfig({NODE_ENV: "production", PLS_smtp_port: "587"}).smtpPort).toBe("587")
        expect(parseServerConfig({}).smtpPort).toBe(465)
    })

    test("refuses a production start without secrets or a public app URL", () => {
        const website = checkStartupConfig(parseServerConfig({appUrl: "http://localhost:3007"}), "website", true)
        const jobs = checkStartupConfig(parseServerConfig({appUrl: "http://localhost:3007"}), "jobs", true)

        expect(website.errors).toEqual(["PLS_mongodb_uri is required", "PLS_security_tokenEncryptionKey is required", "PLS_security_sessionSecret is required", "PLS_app_url must be the public https origin, not http://localhost:3007"])
        expect(jobs.errors).toContain("PLS_security_schedulerSecret is required")
        expect(jobs.errors).not.toContain("PLS_security_sessionSecret is required")
        expect(checkStartupConfig(parseServerConfig({...productionValues, appUrl: "http://playlistsyncer.com"}), "website", true).errors).toHaveLength(1)
        expect(checkStartupConfig(parseServerConfig({...productionValues, appUrl: "https://127.0.0.1:3007"}), "website", true).errors).toHaveLength(1)
    })

    test("rejects app URLs on private, loopback, link-local, or unspecified addresses", () => {
        const errorsFor = (appUrl: string) => checkStartupConfig(parseServerConfig({...productionValues, appUrl}), "website", true).errors
        const nonPublic = [
            "https://0.0.0.0",
            "https://10.1.2.3",
            "https://100.64.0.1",
            "https://127.0.0.2",
            "https://169.254.169.254",
            "https://172.16.0.1",
            "https://172.31.255.255",
            "https://192.168.1.1",
            "https://0xc0.0xa8.1.1",
            "https://localhost.",
            "https://app.localhost",
            "https://app.localhost.",
            "https://[::]",
            "https://[::1]",
            "https://[fd12::1]",
            "https://[fe80::1]",
            "https://[::ffff:192.168.1.1]"
        ]

        for (const appUrl of nonPublic) {
            expect(errorsFor(appUrl)).toEqual([expect.stringContaining("PLS_app_url must be the public https origin")])
        }
        for (const appUrl of ["https://playlistsyncer.com", "https://playlistsyncer.com.", "https://8.8.8.8", "https://172.32.0.1", "https://[2001:4860::8888]"]) {
            expect(errorsFor(appUrl)).toEqual([])
        }
    })

    test("accepts production configuration with default SMTP settings", () => {
        const website = checkStartupConfig(parseServerConfig(productionValues), "website", true)
        const jobs = checkStartupConfig(parseServerConfig(productionValues), "jobs", true)

        expect(website.errors).toEqual([])
        expect(jobs.errors).toEqual([])
        expect(website.warnings).toEqual([])
        expect(jobs.warnings).toEqual([])
        expect(checkStartupConfig(parseServerConfig({...productionValues, smtpHost: "smtp.example.com"}), "website", true).warnings).toEqual([])
    })

    test("parses the shutdown timeout in seconds", () => {
        expect(parseServerConfig({}).shutdownTimeoutSeconds).toBe(8)
        expect(parseServerConfig({shutdownTimeoutSeconds: "110"}).shutdownTimeoutSeconds).toBe(110)
        expect(() => parseServerConfig({shutdownTimeoutSeconds: "0"})).toThrow()
    })

    test("parses PLS_app_safeMode as a boolean flag", () => {
        expect(parseServerConfig({}).safeMode).toBe(false)
        expect(parseServerConfig({safeMode: ""}).safeMode).toBe(false)
        expect(parseServerConfig({safeMode: "false"}).safeMode).toBe(false)
        expect(parseServerConfig({safeMode: "true"}).safeMode).toBe(true)
        expect(parseServerConfig({safeMode: "1"}).safeMode).toBe(true)
        expect(parseServerConfig({safeMode: "yes"}).safeMode).toBe(true)
        expect(parseServerConfig({safeMode: "on"}).safeMode).toBe(true)
        expect(parseServerConfig({safeMode: true}).safeMode).toBe(true)
        expect(() => parseServerConfig({safeMode: "maybe"})).toThrow()
    })

    test("parses the Spotify credential pool and per-app user limit", () => {
        const defaults = parseServerConfig({})
        expect(defaults.spotifyCredentials).toEqual([])
        expect(defaults.spotifyMaxUsersPerApp).toBe(5)

        const config = parseServerConfig({spotifyCredentials: " second-id:second-secret , third-id:third-secret", spotifyMaxUsersPerApp: "25"})
        expect(config.spotifyCredentials).toEqual([
            {clientId: "second-id", clientSecret: "second-secret"},
            {clientId: "third-id", clientSecret: "third-secret"}
        ])
        expect(config.spotifyMaxUsersPerApp).toBe(25)
        expect(() => parseServerConfig({spotifyCredentials: "id-without-secret"})).toThrow()
        expect(() => parseServerConfig({spotifyCredentials: ":secret-only"})).toThrow()
        expect(() => parseServerConfig({spotifyMaxUsersPerApp: "0"})).toThrow()
    })

    test("parses user webhook URLs over http and https", () => {
        expect(parseServerConfig({}).userWebhookUrls).toEqual([])
        const config = parseServerConfig({userWebhookUrls: "https://example.com/hook, http://internal:9000/hook"})
        expect(config.userWebhookUrls).toEqual(["https://example.com/hook", "http://internal:9000/hook"])
        expect(() => parseServerConfig({userWebhookUrls: "ftp://example.com"})).toThrow()
        expect(() => parseServerConfig({userWebhookUrls: "not-a-url"})).toThrow()
    })

    test("resolves PLS_app_safeMode for the public header flag", () => {
        expect(isPublicSafeMode(true)).toBe(true)
        expect(isPublicSafeMode("true")).toBe(true)
        expect(isPublicSafeMode("false")).toBe(false)
        expect(parseBooleanEnvFlag("maybe")).toBeUndefined()
    })
})
