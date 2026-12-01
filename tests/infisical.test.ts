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

    test("overrides deployment variables while protecting Infisical bootstrap settings", async () => {
        fetchSpy.mockResolvedValueOnce(Response.json({accessToken: "access-token"}))
        fetchSpy.mockResolvedValueOnce(
            Response.json({
                secrets: [
                    secret("PLS_security_sessionSecret", "direct"),
                    secret("PLS_mongodb_uri", "mongodb://infisical"),
                    secret("PLS_smtp_host", "smtp.example.com"),
                    secret("PLS_smtp_password", ""),
                    secret("PLS_spotify_credentials", '["do not normalize"]'),
                    secret("PLS_admin_google_clientSecret", "TRUE"),
                    secret("PLS_infisical_environment", "prod"),
                    secret("PLS_infisical_secretPath", "/unexpected")
                ],
                imports: [{secrets: [secret("PLS_security_sessionSecret", "imported"), secret("PLS_security_schedulerSecret", "imported")]}]
            })
        )
        const env: Record<string, string | undefined> = {
            ...settings,
            PLS_infisical_environment: "staging",
            PLS_mongodb_uri: "mongodb://local",
            PLS_smtp_host: "",
            PLS_smtp_password: "local-password",
            PLS_smtp_user: "local-user"
        }

        await preloadInfisicalSecrets(env)

        expect(env.PLS_security_sessionSecret).toBe("direct")
        expect(env.PLS_security_schedulerSecret).toBe("imported")
        expect(env.PLS_mongodb_uri).toBe("mongodb://infisical")
        expect(env.PLS_smtp_host).toBe("smtp.example.com")
        expect(env.PLS_smtp_password).toBe("")
        expect(env.PLS_smtp_user).toBe("local-user")
        expect(env.PLS_spotify_credentials).toBe('["do not normalize"]')
        expect(env.PLS_admin_google_clientSecret).toBe("TRUE")
        expect(env.PLS_infisical_environment).toBe("staging")
        expect(env.PLS_infisical_secretPath).toBeUndefined()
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

    test("fails when Infisical rejects the request", async () => {
        fetchSpy.mockResolvedValueOnce(new Response("Invalid credentials", {status: 401}))

        await expect(preloadInfisicalSecrets({...settings})).rejects.toThrow(/^Could not load Infisical secrets$/)
    })
})
