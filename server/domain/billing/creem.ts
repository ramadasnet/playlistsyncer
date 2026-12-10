// Store signed Creem subscription updates.
import {Creem, HTTPClient} from "creem"
import type {CheckoutEntity, SubscriptionEntity, WebhookEventEntity} from "creem/models/components"
import {CreemError} from "creem/models/errors"
import {createError} from "h3"
import {ObjectId, type Filter} from "mongodb"
import type {UserDocument} from "~~/shared/types/domain"
import {collections} from "../../data/collections"
import {getServerConfig, isCreemConfigured, requireConfig} from "../../utils/config"
import {fetchWithRetry} from "../../utils/fetch-retry"
import logger from "../../utils/logger"
import {isDuplicateKeyError} from "../../utils/mongodb"
import {isUserDeletionPending, noDeletionPendingFilter} from "../account-deletion-flag"

let creemClient: Creem | undefined

// Lazily initialize the configured Creem client.
export function getCreem(): Creem {
    if (!creemClient) {
        const server = getServerConfig().creemServer
        // Route SDK requests through the shared retry policy; the SDK's own retries stay disabled.
        const httpClient = new HTTPClient({fetcher: (input, init) => fetchWithRetry(input instanceof Request ? input : new Request(input, init), {}, {label: "Creem.request"})})
        creemClient = new Creem({apiKey: requireConfig("creemApiKey"), server, httpClient})
        logger.info("Creem.init", `Server ${server}`)
    }
    return creemClient
}

type CreemSubscription = Pick<SubscriptionEntity, "id" | "customer" | "status"> &
    Partial<Pick<SubscriptionEntity, "updatedAt" | "lastTransactionDate" | "nextTransactionDate" | "currentPeriodStartDate" | "currentPeriodEndDate" | "canceledAt" | "metadata">>
type ApplySubscriptionOptions = {
    userId?: ObjectId
    replaceDates?: boolean
    // Skip the write when the account already stores a Creem update newer than this snapshot.
    ifNotNewerThan?: Date
    // Skip the write when the account no longer has this subscription id and Creem update time.
    onlyIfUnchanged?: {subscriptionId: string; subscriptionUpdatedAt?: Date}
}
export type ApplySubscriptionOutcome = "updated" | "unchanged" | "missing" | "skipped"
const paidStatuses = new Set(["active", "trialing", "scheduled_cancel"])
const closedStatuses = ["canceled", "expired"]
const subscriptionDateFields = [
    ["lastTransactionDate", "creemLastTransactionDate"],
    ["nextTransactionDate", "creemNextTransactionDate"],
    ["currentPeriodStartDate", "creemCurrentPeriodStartDate"],
    ["currentPeriodEndDate", "creemCurrentPeriodEndDate"],
    ["canceledAt", "creemCanceledAt"]
] as const

// A checkout opened this long ago no longer blocks account deletion, even when Creem never reported it expired.
export const creemCheckoutPendingMs = 24 * 60 * 60 * 1000

// Identify active subscriptions when choosing between multiple Creem records.
export function isPaidSubscription(status: string): boolean {
    return paidStatuses.has(status)
}

export function hasOpenSubscription(status?: string): boolean {
    return Boolean(status && !closedStatuses.includes(status))
}

// Matches users whose stored subscription status is not open, the database form of !hasOpenSubscription.
export function closedSubscriptionFilter(): Filter<UserDocument> {
    return {$or: [{creemSubscriptionStatus: {$exists: false}}, {creemSubscriptionStatus: {$in: ["", ...closedStatuses]}}]}
}

// True while a checkout this account opened may still turn into a subscription.
export function hasPendingCheckout(user: Pick<UserDocument, "creemCheckoutStartedAt">, now = new Date()): boolean {
    return user.creemCheckoutStartedAt instanceof Date && now.getTime() - user.creemCheckoutStartedAt.getTime() < creemCheckoutPendingMs
}

// Matches users with no checkout in progress.
export function noPendingCheckoutFilter(now = new Date()): Filter<UserDocument> {
    return {$or: [{creemCheckoutStartedAt: {$exists: false}}, {creemCheckoutStartedAt: {$lt: new Date(now.getTime() - creemCheckoutPendingMs)}}]}
}

// A checkout reservation without a Creem checkout id this old belongs to a request that died before Creem answered.
export const creemCheckoutCreateTimeoutMs = 10 * 60 * 1000

/**
 * What the account's pending checkout can still do:
 * none when there is no checkout or it can no longer be paid (it is then forgotten), open while it can be paid,
 * processing after payment until its webhook is applied, and creating while another request is still asking Creem for it.
 */
export type PendingCheckout = {state: "none"} | {state: "open"; checkoutUrl?: string; productId?: string} | {state: "processing"} | {state: "creating"}

/**
 * Ask Creem what the account's pending checkout can still do, and forget it when it can no longer be paid.
 * Throws a 503 when Creem cannot be asked, so nothing proceeds on an unknown checkout.
 */
export async function readPendingCheckout(user: UserDocument, now = new Date()): Promise<PendingCheckout> {
    if (!user._id || !hasPendingCheckout(user, now)) return {state: "none"}
    const db = await collections()
    if (!user.creemCheckoutId) {
        if (now.getTime() - user.creemCheckoutStartedAt!.getTime() < creemCheckoutCreateTimeoutMs) return {state: "creating"}
        await db.users.updateOne({_id: user._id, creemCheckoutStartedAt: user.creemCheckoutStartedAt, creemCheckoutId: {$exists: false}}, {$unset: {creemCheckoutStartedAt: ""}})
        logger.warn("Creem.pendingCheckout", `User ${user._id.toHexString()}`, "Abandoned checkout reservation cleared")
        return {state: "none"}
    }
    if (!isCreemConfigured()) return {state: "processing"}
    let checkout: CheckoutEntity | undefined
    try {
        checkout = await getCreem().checkouts.retrieve(user.creemCheckoutId)
    } catch (error) {
        if (!(error instanceof CreemError && error.statusCode === 404)) {
            logger.warn("Creem.pendingCheckout", `User ${user._id.toHexString()}`, `Checkout ${user.creemCheckoutId}`, error)
            throw createError({statusCode: 503, statusMessage: "Could not confirm the checkout status with Creem. Try again later"})
        }
        // Creem cannot complete a checkout it does not know.
    }
    if (checkout?.status === "pending") {
        return {state: "open", checkoutUrl: checkout.checkoutUrl, productId: typeof checkout.product === "string" ? checkout.product : checkout.product?.id}
    }
    // A paid checkout stays reserved until checkout.completed applies the subscription and clears it.
    if (checkout && checkout.status !== "expired") return {state: "processing"}
    await db.users.updateOne({_id: user._id, creemCheckoutId: user.creemCheckoutId}, {$unset: {creemCheckoutId: "", creemCheckoutStartedAt: ""}})
    logger.info("Creem.pendingCheckout", `User ${user._id.toHexString()}`, `Checkout ${user.creemCheckoutId}`, "Expired checkout cleared")
    return {state: "none"}
}

/**
 * Ask Creem whether the account's pending checkout can still be paid, and forget it when it cannot.
 * @returns True when the checkout expired and was cleared. False while it may still create a subscription.
 */
export async function settlePendingCheckout(user: UserDocument): Promise<boolean> {
    return (await readPendingCheckout(user)).state === "none"
}

function customerId(customer: CreemSubscription["customer"]): string {
    return typeof customer === "string" ? customer : customer.id
}

function sameInstant(left: unknown, right: Date | null): boolean {
    const leftTime = left instanceof Date ? left.getTime() : undefined
    const rightTime = right instanceof Date ? right.getTime() : undefined
    return leftTime === rightTime
}

// A Date is stored, null clears the stored date, and undefined leaves it alone.
function dateUpdate(subscription: CreemSubscription, key: (typeof subscriptionDateFields)[number][0], replaceMissing: boolean): Date | null | undefined {
    const value = subscription[key]
    if (value instanceof Date) return value
    if (value === null || replaceMissing) return null
    return undefined
}

function keepsNewerSubscription(user: UserDocument, snapshotUpdatedAt: Date | undefined): boolean {
    return snapshotUpdatedAt instanceof Date && user.creemSubscriptionUpdatedAt instanceof Date && user.creemSubscriptionUpdatedAt.getTime() > snapshotUpdatedAt.getTime()
}

function subscriptionUnchanged(user: UserDocument, expected: {subscriptionId: string; subscriptionUpdatedAt?: Date}): boolean {
    return user.creemSubscriptionId === expected.subscriptionId && sameInstant(user.creemSubscriptionUpdatedAt, expected.subscriptionUpdatedAt ?? null)
}

function deletionPendingError(userId: ObjectId): Error {
    // Thrown, not skipped, so a webhook is delivered again and finds either the account restored or gone.
    return new Error(`User ${userId.toHexString()} is being deleted; subscription update deferred`)
}

/**
 * Persist subscription status and payment dates.
 * Dates included on the subscription replace the stored ones. A full Creem read can also clear dates the payload omits.
 * Within one subscription id, a snapshot older than the stored Creem update time is left unused, so a payment webhook is not overwritten.
 * A different subscription id replaces the stored one only if the account still holds the subscription this call read.
 * Throws while the account is being deleted, so the update is retried instead of lost.
 * @param options.userId Account to update when it is not yet linked by Creem customer id.
 * @param options.replaceDates Clear stored dates that this subscription does not include.
 * @param options.ifNotNewerThan Creem update time of the snapshot. A newer stored update of the same subscription wins.
 * @param options.onlyIfUnchanged Subscription id and Creem update time that must still be stored.
 */
export async function applySubscription(subscription: CreemSubscription, status: string = subscription.status, options?: ApplySubscriptionOptions): Promise<ApplySubscriptionOutcome> {
    const db = await collections()
    const customer = customerId(subscription.customer)
    const user = await db.users.findOne(options?.userId ? {_id: options.userId} : {creemCustomerId: customer})
    if (!user?._id) {
        logger.warn("Creem.applySubscription", `Customer ${customer}`, "User not found")
        return "missing"
    }
    if (!options?.userId && user.creemSubscriptionId && user.creemSubscriptionId !== subscription.id) {
        logger.info("Creem.applySubscription", `User ${user._id.toHexString()}`, `Subscription ${subscription.id}`, "Kept the linked subscription")
        return "skipped"
    }
    return writeSubscription(user, subscription, status, options)
}

async function writeSubscription(user: UserDocument & {_id: ObjectId}, subscription: CreemSubscription, status: string, options?: ApplySubscriptionOptions): Promise<ApplySubscriptionOutcome> {
    const db = await collections()
    const now = new Date()
    if (isUserDeletionPending(user, now)) throw deletionPendingError(user._id)
    const customer = customerId(subscription.customer)
    const sameSubscription = user.creemSubscriptionId === subscription.id
    const snapshotUpdatedAt = options?.ifNotNewerThan ?? subscription.updatedAt
    // Update times of two different subscriptions say nothing about which one the account should hold.
    if (sameSubscription && keepsNewerSubscription(user, snapshotUpdatedAt)) {
        logger.info("Creem.applySubscription", `User ${user._id.toHexString()}`, `Subscription ${subscription.id}`, "Kept a newer subscription update")
        return "skipped"
    }
    if (options?.onlyIfUnchanged && !subscriptionUnchanged(user, options.onlyIfUnchanged)) {
        logger.info("Creem.applySubscription", `User ${user._id.toHexString()}`, `Subscription ${subscription.id}`, "Kept a subscription change made after the missing check")
        return "skipped"
    }

    const set: Partial<UserDocument> = {
        creemSubscriptionId: subscription.id,
        creemSubscriptionStatus: status
    }
    if (customer) set.creemCustomerId = customer
    if (subscription.updatedAt instanceof Date) set.creemSubscriptionUpdatedAt = subscription.updatedAt

    let changed = false
    for (const [key, value] of Object.entries(set) as [keyof UserDocument, unknown][]) {
        if (value instanceof Date) {
            if (!sameInstant(user[key], value)) changed = true
        } else if (user[key] !== value) changed = true
    }
    const unset: {[key: string]: ""} = {}
    for (const [sourceKey, storedKey] of subscriptionDateFields) {
        const value = dateUpdate(subscription, sourceKey, options?.replaceDates ?? false)
        if (value === undefined) continue
        if (value instanceof Date) {
            set[storedKey] = value
            if (!sameInstant(user[storedKey], value)) changed = true
        } else {
            unset[storedKey] = ""
            if (user[storedKey] instanceof Date) changed = true
        }
    }

    if (changed) {
        set.updatedAt = now
        // Account deletion runs in other processes and reserves the account in one write, so this write must refuse a reserved account the same way.
        const conditions: Filter<UserDocument>[] = [noDeletionPendingFilter(now)]
        if (options?.onlyIfUnchanged) {
            conditions.push({creemSubscriptionId: options.onlyIfUnchanged.subscriptionId, creemSubscriptionUpdatedAt: options.onlyIfUnchanged.subscriptionUpdatedAt ?? {$exists: false}})
        } else if (sameSubscription) {
            conditions.push({creemSubscriptionId: subscription.id})
            if (snapshotUpdatedAt instanceof Date) conditions.push({$or: [{creemSubscriptionUpdatedAt: {$exists: false}}, {creemSubscriptionUpdatedAt: {$lte: snapshotUpdatedAt}}]})
        } else {
            // A replacement subscription only overwrites the subscription state read above.
            conditions.push({creemSubscriptionId: user.creemSubscriptionId ?? {$exists: false}, creemSubscriptionUpdatedAt: user.creemSubscriptionUpdatedAt ?? {$exists: false}})
        }
        const written = await db.users.updateOne({_id: user._id, $and: conditions}, Object.keys(unset).length ? {$set: set, $unset: unset} : {$set: set})
        if (!written.matchedCount) {
            const latest = await db.users.findOne({_id: user._id}, {projection: {deletionStartedAt: 1}})
            if (latest && isUserDeletionPending(latest)) throw deletionPendingError(user._id)
            logger.info("Creem.applySubscription", `User ${user._id.toHexString()}`, `Subscription ${subscription.id}`, "Kept a newer subscription update")
            return "skipped"
        }
        logger.info("Creem.applySubscription", `User ${user._id.toHexString()}`, `Subscription ${subscription.id}`, `Status ${status}`)
    }
    return changed ? "updated" : "unchanged"
}

// Paid subscriptions outrank open unpaid ones, which outrank closed ones.
export function subscriptionRank(status?: string): number {
    if (status && isPaidSubscription(status)) return 2
    return hasOpenSubscription(status) ? 1 : 0
}

function metadataUserId(metadata: {[key: string]: unknown} | undefined): ObjectId | undefined {
    const userId = metadata?.userId
    return typeof userId === "string" && ObjectId.isValid(userId) ? new ObjectId(userId) : undefined
}

/**
 * Apply a subscription from a webhook to the account it belongs to.
 * The account is the one named at checkout, else the linked Creem customer, else the account in the subscription metadata.
 * An event for another subscription than the stored one is a late event for an older subscription or a new subscription whose
 * checkout has not been applied yet. Creem's current state decides: it replaces the stored one only when it ranks higher
 * (or, after a checkout, at least as high).
 * Throws when no account can be identified yet, so Creem delivers the event again.
 */
async function applySubscriptionEvent(subscription: CreemSubscription, status: string, checkoutUserId?: ObjectId): Promise<void> {
    const db = await collections()
    const customer = customerId(subscription.customer)
    let user: UserDocument | null = null
    if (checkoutUserId) {
        user = await db.users.findOne({_id: checkoutUserId})
    } else {
        user = customer ? await db.users.findOne({creemCustomerId: customer}) : null
        if (!user) {
            const requested = metadataUserId(subscription.metadata)
            if (!requested) throw new Error(`Subscription ${subscription.id} of customer ${customer} is not linked to an account yet`)
            user = await db.users.findOne({_id: requested})
            if (user?.creemCustomerId && user.creemCustomerId !== customer) {
                logger.warn("Creem.applyEvent", `User ${user._id!.toHexString()}`, `Subscription ${subscription.id}`, "Account is linked to another Creem customer")
                return
            }
        }
    }
    if (!user?._id) {
        const log = hasOpenSubscription(status) ? logger.error : logger.warn
        log("Creem.applyEvent", `Subscription ${subscription.id}`, `Customer ${customer}`, `Status ${status}`, "No account for this subscription")
        return
    }
    const account = user as UserDocument & {_id: ObjectId}
    if (!account.creemSubscriptionId || account.creemSubscriptionId === subscription.id) {
        await writeSubscription(account, subscription, status)
        return
    }
    const live = await getCreem().subscriptions.get(subscription.id)
    const liveRank = subscriptionRank(live.status)
    const storedRank = subscriptionRank(account.creemSubscriptionStatus)
    if (!hasOpenSubscription(live.status) || liveRank < storedRank || (liveRank === storedRank && !checkoutUserId)) {
        logger.info("Creem.applyEvent", `User ${account._id.toHexString()}`, `Subscription ${subscription.id}`, `Status ${live.status}`, `Kept subscription ${account.creemSubscriptionId}`)
        return
    }
    await writeSubscription(account, live, live.status, {replaceDates: true})
}

// Deduplicate and process one verified Creem webhook event.
export async function processCreemEvent(event: WebhookEventEntity): Promise<void> {
    const db = await collections()
    try {
        await db.webhookEvents.insertOne({eventId: event.id, type: event.eventType, status: "processing", processedAt: new Date()})
    } catch (error) {
        if (isDuplicateKeyError(error)) {
            const existing = await db.webhookEvents.findOne({eventId: event.id})
            if (!existing || existing.status === "processed" || !existing.status) {
                logger.info("Creem.processEvent", `Event ${event.id}`, `Type ${event.eventType}`, "Duplicate ignored")
                return
            }
            logger.info("Creem.processEvent", `Event ${event.id}`, `Type ${event.eventType}`, "Retrying after a failed attempt")
        } else {
            logger.error("Creem.processEvent", `Event ${event.id}`, `Type ${event.eventType}`, error)
            throw error
        }
    }

    logger.info("Creem.processEvent", `Event ${event.id}`, `Type ${event.eventType}`)
    try {
        await applyCreemEvent(event)
        await db.webhookEvents.updateOne({eventId: event.id}, {$set: {status: "processed", processedAt: new Date()}})
        logger.info("Creem.processEvent", `Event ${event.id}`, "Processed")
    } catch (error) {
        // Mark the attempt as failed so provider retries can re-apply instead of being mistaken for duplicates.
        await db.webhookEvents.updateOne({eventId: event.id}, {$set: {status: "failed"}})
        logger.error("Creem.processEvent", `Event ${event.id}`, `Type ${event.eventType}`, error)
        throw error
    }
}

// The local status a subscription event reports, or undefined for events that do not change subscription state.
function subscriptionEventStatus(event: WebhookEventEntity): string | undefined {
    switch (event.eventType) {
        case "subscription.active":
        case "subscription.paid":
            return "active"
        case "subscription.trialing":
            return "trialing"
        case "subscription.canceled":
            return "canceled"
        case "subscription.scheduled_cancel":
            return "scheduled_cancel"
        case "subscription.unpaid":
            return "unpaid"
        case "subscription.past_due":
            return "past_due"
        case "subscription.paused":
            return "paused"
        // The paid period ended, but Creem may still be retrying the payment, so its own status decides whether the subscription is closed.
        case "subscription.expired":
        case "subscription.update":
            return "status" in event.object && typeof event.object.status === "string" ? event.object.status : undefined
    }
    return undefined
}

function eventProductId(event: WebhookEventEntity): string | undefined {
    if (!("product" in event.object)) return undefined
    const product = event.object.product
    return typeof product === "string" ? product : product?.id
}

// Map each supported Creem event type to the local subscription update.
async function applyCreemEvent(event: WebhookEventEntity): Promise<void> {
    const productId = eventProductId(event)
    if (!productId) return
    if (productId !== requireConfig("creemProProductId")) {
        // After the product ID changes in Admin, subscriptions already linked to an account keep receiving their updates.
        // New subscriptions and checkouts for another product are still ignored.
        const status = subscriptionEventStatus(event)
        if (!status) return
        const subscription = event.object as CreemSubscription
        const db = await collections()
        const linked = await db.users.findOne({creemSubscriptionId: subscription.id})
        if (!linked?._id) return
        await writeSubscription(linked as UserDocument & {_id: ObjectId}, subscription, status)
        return
    }
    if (event.eventType === "checkout.completed") {
        const userId = metadataUserId(event.object.metadata)
        const subscription = event.object.subscription
        if (userId && subscription) {
            const details = typeof subscription === "string" ? await getCreem().subscriptions.get(subscription) : subscription
            await applySubscriptionEvent(details, details.status, userId)
        }
        if (userId) {
            const db = await collections()
            await db.users.updateOne({_id: userId, creemCheckoutId: event.object.id}, {$unset: {creemCheckoutId: "", creemCheckoutStartedAt: ""}})
        }
        return
    }
    const status = subscriptionEventStatus(event)
    if (status) await applySubscriptionEvent(event.object as CreemSubscription, status)
}
