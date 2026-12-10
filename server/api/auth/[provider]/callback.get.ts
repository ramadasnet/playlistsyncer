// Complete the provider OAuth callback and redirect to the application.
import {z} from "zod"
import {finishOAuth} from "../../../domain/auth/oauth"
import {getProviderParam} from "../../../utils/provider-param"

const callbackSchema = z.object({
    code: z.string().min(1).optional(),
    token: z.string().min(1).optional(),
    state: z.string().min(1)
})

// Validate callback parameters before consuming the OAuth transaction.
export default defineEventHandler(async (event) => {
    const query = callbackSchema.parse(getQuery(event))
    const provider = getProviderParam(event)
    const code = provider === "lastfm" ? query.token : query.code
    if (!code) throw createError({statusCode: 400, statusMessage: "Missing authorization code"})
    const redirect = await finishOAuth(event, provider, code, query.state)
    return sendRedirect(event, redirect)
})
