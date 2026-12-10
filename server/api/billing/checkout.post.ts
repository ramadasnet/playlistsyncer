// Create a hosted subscription checkout for an eligible authenticated user.
import {requireUser} from "../../domain/auth/session"
import {startCheckout} from "../../domain/billing/checkout"
import {isCreemConfigured} from "../../utils/config"
import {enforceUserRateLimit, SlidingWindowLimiter} from "../../utils/user-rate-limit"

// Each request may call Creem and write the account, so one user cannot repeat it without bound.
const checkoutLimiter = new SlidingWindowLimiter("billingCheckouts", 10, 60 * 60 * 1000)

export default defineEventHandler(async (event) => {
    const user = await requireUser(event)
    if (!isCreemConfigured()) {
        throw createError({statusCode: 503, statusMessage: "Subscriptions are not configured"})
    }
    enforceUserRateLimit(checkoutLimiter, user._id!, "Too many checkout requests. Try again later.", event)
    return {url: await startCheckout({...user, _id: user._id!})}
})
