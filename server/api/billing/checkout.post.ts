// Create a hosted subscription checkout for an eligible authenticated user.
import {requireUser} from "../../domain/auth/session"
import {getCreem, hasOpenSubscription} from "../../domain/billing/creem"
import {getServerConfig, isCreemConfigured, requireConfig} from "../../utils/config"
import logger from "../../utils/logger"

export default defineEventHandler(async (event) => {
    const user = await requireUser(event)
    if (!isCreemConfigured()) {
        throw createError({statusCode: 503, statusMessage: "Subscriptions are not configured"})
    }
    if (hasOpenSubscription(user.creemSubscriptionStatus)) {
        throw createError({statusCode: 409, statusMessage: "Manage your existing subscription before starting a new one"})
    }
    if (!user.email) {
        throw createError({statusCode: 400, statusMessage: "Confirm an email address before subscribing"})
    }
    const checkout = await getCreem().checkouts.create({
        productId: requireConfig("creemProProductId"),
        customer: user.creemCustomerId ? {id: user.creemCustomerId} : {email: user.email, name: user.displayName},
        successUrl: `${getServerConfig().appUrl}/account?checkout=success`,
        metadata: {userId: user._id!.toHexString()}
    })
    logger.info("Billing.checkout", `User ${user._id!.toHexString()}`, "Checkout created")
    if (!checkout.checkoutUrl) throw createError({statusCode: 502, statusMessage: "Creem did not return a checkout link"})
    return {url: checkout.checkoutUrl}
})
