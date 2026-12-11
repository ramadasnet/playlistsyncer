import {describe, expect, test} from "bun:test"

// The middleware module relies on Nuxt auto-imports; stub the one used at module scope.
;(globalThis as Record<string, unknown>).defineEventHandler = (handler: unknown) => handler

const {contentSecurityPolicy} = await import("../server/middleware/security")

describe("content security policy", () => {
    test("allows the support chat iframe instead of falling back to default-src", () => {
        const frameSrc = contentSecurityPolicy()
            .split("; ")
            .find((directive) => directive.startsWith("frame-src "))

        expect(frameSrc).toContain("https://chat.ragpulse.dev")
    })

    test("allows the Umami analytics script and its event requests", () => {
        const directives = contentSecurityPolicy().split("; ")
        const scriptSrc = directives.find((directive) => directive.startsWith("script-src "))
        const connectSrc = directives.find((directive) => directive.startsWith("connect-src "))

        expect(scriptSrc).toContain("https://todeolho.ramadas.net")
        expect(connectSrc).toContain("https://todeolho.ramadas.net")
    })

    test("still forbids framing the app itself", () => {
        expect(contentSecurityPolicy()).toContain("frame-ancestors 'none'")
    })
})
