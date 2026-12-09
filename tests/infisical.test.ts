import {afterEach, beforeEach, describe, expect, spyOn, test} from "bun:test"
import {preloadInfisicalSecrets} from "../server/utils/infisical"

const settings = {PLS_infisical_clientId: "client-id", PLS_infisical_clientSecret: "client-secret", PLS_infisical_projectId: "project-id"}

function secret(secretKey: string, secretValue: string) {
    return {secretKey, secretValue}
}

describe("Infisical secrets", () => {
    let fetchSpy: ReturnType<typeof spyOn>

    beforeEach(() => {
        fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"))
    })

    afterEach(() => {
        fetchSpy.mockRestore()
    })

    test("does nothing without a client ID", async () => {
        await preloadInfisicalSecrets({PLS_infisical_projectId: "project-id"})
        expect(fetchSpy).not.toHaveBeenCalled()
    })

    test("requires the client secret and project ID", async () => {
        await expect(preloadInfisicalSecrets({PLS_infisical_clientId: "client-id", PLS_infisical_projectId: "project-id"})).rejects.toThrow("infisical.clientSecret")
        await expect(preloadInfisicalSecrets({PLS_infisical_clientId: "client-id", PLS_infisical_clientSecret: "client-secret"})).rejects.toThrow("infisical.projectId")
        expect(fetchSpy).not.toHaveBeenCalled()
    })

    test("loads secrets as settings with SetMeUp and ignores the Infisical bootstrap settings", async () => {
        fetchSpy.mockResolvedValueOnce(Response.json({accessToken: "access-token"})).mockResolvedValueOnce(
            Response.json({
                secrets: [
                    secret("security_sessionSecret", "direct"),
                    secret("mongodb_uri", "mongodb://infisical"),
                    secret("smtp_host", "smtp.example.com"),
                    secret("smtp_password", ""),
                    secret("spotify_credentials", '["do not normalize"]'),
                    secret("admin_google_clientSecret", "TRUE"),
                    secret("infisical_secretPath", "/unexpected")
                ],
                imports: [{secrets: [secret("security_sessionSecret", "imported"), secret("security_schedulerSecret", "imported")]}]
            })
        )
        const env: Record<string, string | undefined> = {...settings, PLS_infisical_environment: "staging", PLS_smtp_user: "local-user"}

        const loaded = await preloadInfisicalSecrets(env)

        expect(loaded).toEqual({
            security: {sessionSecret: "direct", schedulerSecret: "imported"},
            mongodb: {uri: "mongodb://infisical"},
            smtp: {host: "smtp.example.com", password: ""},
            spotify: {credentials: '["do not normalize"]'},
            admin: {google: {clientSecret: "TRUE"}}
        })
        expect(env.PLS_smtp_user).toBe("local-user")
        expect(env.PLS_infisical_clientSecret).toBeUndefined()

        const [loginUrl, loginInit] = fetchSpy.mock.calls[0]!
        expect(String(loginUrl)).toBe("https://app.infisical.com/api/v1/auth/universal-auth/login")
        expect(JSON.parse(String(loginInit?.body))).toEqual({clientId: "client-id", clientSecret: "client-secret"})
        const [secretsUrl, secretsInit] = fetchSpy.mock.calls[1]!
        const url = new URL(String(secretsUrl))
        expect(url.pathname).toBe("/api/v4/secrets")
        expect(Object.fromEntries(url.searchParams)).toEqual({projectId: "project-id", environment: "staging", secretPath: "/", expandSecretReferences: "false", includeImports: "true"})
        expect(new Headers(secretsInit?.headers).get("Authorization")).toBe("Bearer access-token")
    })

    test("loads secrets with or without the PLS_ prefix, preferring the unprefixed name", async () => {
        fetchSpy.mockResolvedValueOnce(Response.json({accessToken: "access-token"})).mockResolvedValueOnce(
            Response.json({
                secrets: [
                    secret("PLS_smtp_password", "prefixed"),
                    secret("smtp_host", "smtp.example.com"),
                    secret("PLS_security_sessionSecret", "prefixed-session"),
                    secret("security_sessionSecret", "unprefixed-session"),
                    secret("PLS_admin_google_clientId", "prefixed-client"),
                    secret("PLS_infisical_secretPath", "/unexpected")
                ],
                imports: []
            })
        )

        const loaded = await preloadInfisicalSecrets({...settings})

        expect(loaded).toEqual({
            smtp: {host: "smtp.example.com", password: "prefixed"},
            security: {sessionSecret: "unprefixed-session"},
            admin: {google: {clientId: "prefixed-client"}}
        })
    })

    test("fails when Infisical rejects the request", async () => {
        fetchSpy.mockResolvedValueOnce(new Response("Invalid credentials", {status: 401}))

        await expect(preloadInfisicalSecrets({...settings})).rejects.toThrow(/^Could not load Infisical secrets$/)
    })
})
