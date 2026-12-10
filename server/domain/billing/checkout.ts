// Hand out one hosted subscription checkout per account at a time.
import {createError} from "h3"
import type {ObjectId} from "mongodb"
import type {UserDocument} from "~~/shared/types/domain"
import {collections} from "../../data/collections"
import {getServerConfig, requireConfig} from "../../utils/config"
import logger from "../../utils/logger"
import {isUserDeletionPending, noDeletionPendingFilter} from "../account-deletion-flag"
import {closedSubscriptionFilter, getCreem, hasOpenSubscription, hasPendingCheckout, noPendingCheckoutFilter, readPendingCheckout} from "./creem"

const openSubscriptionMessage = "Manage your existing subscription before starting a new one"
const checkoutInProgressMessage = "A checkout is already in progress. Finish it, or try again later"
const checkoutProcessingMessage = "Your payment is being processed. Your subscription will show up in a moment"

function conflict(userId: ObjectId, statusMessage: string): Error {
    logger.warn("Billing.checkout", `User ${userId.toHexString()}`, statusMessage)
    return createError({statusCode: 409, statusMessage})
}

/**
 * Return a checkout link for an account without an open subscription.
 * A checkout that can still be paid is handed out again instead of opening a second one. Otherwise the account is reserved
 * in one conditional write before Creem is asked for a checkout, so concurrent requests, account deletion and a subscription
 * stored meanwhile cannot leave a payable checkout untracked.
 */
export async function startCheckout(user: UserDocument & {_id: ObjectId}): Promise<string> {
    if (hasOpenSubscription(user.creemSubscriptionStatus)) throw conflict(user._id, openSubscriptionMessage)
    if (!user.email) throw createError({statusCode: 400, statusMessage: "Confirm an email address before subscribing"})
    const productId = requireConfig("creemProProductId")

    const pending = await readPendingCheckout(user)
    if (pending.state === "open" && pending.checkoutUrl && pending.productId === productId) {
        logger.info("Billing.checkout", `User ${user._id.toHexString()}`, `Checkout ${user.creemCheckoutId}`, "Pending checkout reused")
        return pending.checkoutUrl
    }
    if (pending.state === "processing") throw conflict(user._id, checkoutProcessingMessage)
    if (pending.state !== "none") throw conflict(user._id, checkoutInProgressMessage)

    const db = await collections()
    const now = new Date()
    const reserved = await db.users.updateOne({_id: user._id, $and: [closedSubscriptionFilter(), noPendingCheckoutFilter(now), noDeletionPendingFilter(now)]}, {$set: {creemCheckoutStartedAt: now}, $unset: {creemCheckoutId: ""}})
    if (!reserved.matchedCount) {
        const latest = await db.users.findOne({_id: user._id})
        if (!latest || isUserDeletionPending(latest, now)) throw conflict(user._id, "This account is being deleted")
        if (hasOpenSubscription(latest.creemSubscriptionStatus)) throw conflict(user._id, openSubscriptionMessage)
        if (hasPendingCheckout(latest, now)) throw conflict(user._id, checkoutInProgressMessage)
        throw conflict(user._id, "The account changed while the checkout was being prepared. Try again")
    }

    let checkout: Awaited<ReturnType<ReturnType<typeof getCreem>["checkouts"]["create"]>>
    try {
        checkout = await getCreem().checkouts.create({
            productId,
            customer: user.creemCustomerId ? {id: user.creemCustomerId} : {email: user.email, name: user.displayName},
            successUrl: `${getServerConfig().appUrl}/account?checkout=success`,
            metadata: {userId: user._id.toHexString()}
        })
    } catch (error) {
        // No checkout exists, so the account is free for a new attempt or deletion.
        await db.users.updateOne({_id: user._id, creemCheckoutStartedAt: now, creemCheckoutId: {$exists: false}}, {$unset: {creemCheckoutStartedAt: ""}})
        throw error
    }

    // Track the checkout before handing out its link, so account deletion and later requests ask Creem about it first.
    const recorded = await db.users.findOneAndUpdate({_id: user._id, creemCheckoutStartedAt: now}, {$set: {creemCheckoutId: checkout.id}}, {returnDocument: "after"})
    if (!recorded) throw conflict(user._id, "The account changed while the checkout was being prepared. Try again")
    if (!checkout.checkoutUrl) throw createError({statusCode: 502, statusMessage: "Creem did not return a checkout link"})
    // A webhook may have stored a subscription while Creem created the checkout. The checkout stays tracked until it expires.
    if (hasOpenSubscription(recorded.creemSubscriptionStatus)) throw conflict(user._id, openSubscriptionMessage)
    logger.info("Billing.checkout", `User ${user._id.toHexString()}`, `Checkout ${checkout.id}`, "Checkout created")
    return checkout.checkoutUrl
}
