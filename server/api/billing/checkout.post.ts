import {z} from "zod"
import {collections} from "../../data/collections"
import {noDeletionPendingFilter} from "../../domain/account-deletion-flag"
import {requireUser} from "../../domain/auth/session"
import {closedSubscriptionFilter, getCreem, hasOpenSubscription, hasPendingCheckout, noPendingCheckoutFilter, settlePendingCheckout} from "../../domain/billing/creem"
import {getServerConfig, isCreemConfigured} from "../../utils/config"
import logger from "../../utils/logger"

const bodySchema = z.object({plan: z.enum(["yearly", "lifetime"]).default("yearly")})

export default defineEventHandler(async (event) => {
    const user = await requireUser(event)
    const parsed = bodySchema.safeParse((await readBody(event)) ?? {})
    if (!parsed.success) throw createError({statusCode: 400, statusMessage: "Invalid PRO plan"})
    const {plan} = parsed.data
    const config = getServerConfig()
    const productId = plan === "yearly" ? config.creemProProductId : config.creemLifetimeProductId
    if (!isCreemConfigured(config) || !productId || (plan === "lifetime" && productId === config.creemProProductId)) {
        throw createError({statusCode: 503, statusMessage: "This PRO plan is not configured"})
    }
    if (user.creemLifetimeOrderId) {
        throw createError({statusCode: 409, statusMessage: "This account already has lifetime PRO"})
    }
    if (plan === "yearly" && hasOpenSubscription(user.creemSubscriptionStatus)) {
        throw createError({statusCode: 409, statusMessage: "Manage your existing subscription before starting a new one"})
    }
    if (!user.email) {
        throw createError({statusCode: 400, statusMessage: "Confirm an email address before purchasing PRO"})
    }
    if (hasPendingCheckout(user) && !(await settlePendingCheckout(user))) {
        throw createError({statusCode: 409, statusMessage: "A checkout is already in progress. Complete it or wait for it to expire"})
    }
    const successUrl = new URL("/account?checkout=success", config.appUrl)
    if (plan === "lifetime") successUrl.searchParams.set("plan", plan)
    const checkout = await getCreem().checkouts.create({
        productId,
        customer: user.creemCustomerId ? {id: user.creemCustomerId} : {email: user.email, name: user.displayName},
        successUrl: successUrl.href,
        metadata: {userId: user._id!.toHexString()}
    })
    if (!checkout.checkoutUrl) throw createError({statusCode: 502, statusMessage: "Creem did not return a checkout link"})
    // Record the checkout before handing out its link, so account deletion waits until it completes or expires.
    // The write refuses an account already reserved for deletion, so no payment link is returned for it.
    const now = new Date()
    const db = await collections()
    const recorded = await db.users.updateOne(
        {_id: user._id!, creemLifetimeOrderId: {$exists: false}, $and: [noDeletionPendingFilter(now), noPendingCheckoutFilter(now), ...(plan === "yearly" ? [closedSubscriptionFilter()] : [])]},
        {$set: {creemCheckoutId: checkout.id, creemCheckoutStartedAt: now}}
    )
    if (!recorded.matchedCount) {
        logger.warn("Billing.checkout", `User ${user._id!.toHexString()}`, "Account or billing state changed")
        throw createError({statusCode: 409, statusMessage: "Account or billing state changed. Refresh and try again"})
    }
    logger.info("Billing.checkout", `User ${user._id!.toHexString()}`, `Checkout ${checkout.id}`, "Checkout created")
    return {url: checkout.checkoutUrl}
})
