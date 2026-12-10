import {afterAll, beforeEach, describe, expect, spyOn, test} from "bun:test"
import {createHmac} from "node:crypto"
import {CreemError} from "creem/models/errors"
import type {SubscriptionEntity, WebhookEventEntity} from "creem/models/components"
import {Subscriptions} from "creem/sdk/subscriptions.js"
import {constructWebhookEventEntity} from "creem/webhooks"
import {ObjectId, type Filter, type UpdateFilter} from "mongodb"
import type {UserDocument, WebhookEventDocument} from "../shared/types/domain"
import * as collectionsModule from "../server/data/collections"
import {applySubscription, processCreemEvent} from "../server/domain/billing/creem"
import {syncCreemSubscriptions, type CreemSubscriptionSource} from "../server/domain/billing/subscription-sync"
import {getServerConfig} from "../server/utils/config"

const users: UserDocument[] = []
const webhookRows = new Map<string, WebhookEventDocument>()
const productId = "prod_pro"
let beforeNextUserRead: (() => void) | undefined

const db = {
    users: {
        findOne: async (filter: Filter<UserDocument>) => {
            beforeNextUserRead?.()
            beforeNextUserRead = undefined
            return users.find((user) => matches(user, filter))
        },
        find: (filter: Filter<UserDocument>) => ({
            limit(count: number) {
                return {toArray: async () => users.filter((user) => matches(user, filter)).slice(0, count)}
            },
            toArray: async () => users.filter((user) => matches(user, filter))
        }),
        updateOne: async (filter: Filter<UserDocument>, update: UpdateFilter<UserDocument>) => {
            const user = users.find((item) => matches(item, filter))
            if (!user) return {matchedCount: 0, modifiedCount: 0}
            const change = update as {$set?: Partial<UserDocument>; $unset?: Record<string, "">}
            Object.assign(user, change.$set)
            for (const key of Object.keys(change.$unset ?? {})) delete user[key as keyof UserDocument]
            return {matchedCount: 1, modifiedCount: 1}
        }
    },
    webhookEvents: {
        insertOne: async (doc: WebhookEventDocument) => {
            if (webhookRows.has(doc.eventId)) throw {code: 11000}
            webhookRows.set(doc.eventId, {...doc})
            return {acknowledged: true, insertedId: new ObjectId()}
        },
        findOne: async (filter: {eventId: string}) => webhookRows.get(filter.eventId),
        updateOne: async (filter: {eventId: string}, update: {$set: Partial<WebhookEventDocument>}) => {
            const doc = webhookRows.get(filter.eventId)
            if (doc) webhookRows.set(filter.eventId, {...doc, ...update.$set})
            return {matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0}
        }
    },
    syncTasks: {
        find: () => ({sort: () => ({limit: () => ({next: async () => null})})}),
        updateMany: async () => ({modifiedCount: 0}),
        updateOne: async () => ({modifiedCount: 0})
    }
}

const collectionsSpy = spyOn(collectionsModule, "collections").mockResolvedValue(db as unknown as Awaited<ReturnType<typeof collectionsModule.collections>>)
afterAll(() => collectionsSpy.mockRestore())

// A small MongoDB filter evaluator. Unknown operators throw, so a filter the fake cannot evaluate fails the test instead of matching.
function matches(doc: object, filter: Filter<UserDocument> | Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, condition]) => {
        if (key === "$or") return (condition as Filter<UserDocument>[]).some((clause) => matches(doc, clause))
        if (key === "$and") return (condition as Filter<UserDocument>[]).every((clause) => matches(doc, clause))
        if (key.startsWith("$")) throw new Error(`Unsupported filter operator ${key}`)
        return matchesValue((doc as Record<string, unknown>)[key], condition)
    })
}

function matchesValue(value: unknown, condition: unknown): boolean {
    if (condition instanceof Date) return value instanceof Date && value.getTime() === condition.getTime()
    if (condition instanceof ObjectId) return value instanceof ObjectId && value.equals(condition)
    if (!condition || typeof condition !== "object") return value === condition
    const time = (date: unknown) => (date instanceof Date ? date.getTime() : NaN)
    return Object.entries(condition).every(([operator, argument]) => {
        switch (operator) {
            case "$exists":
                return (value !== undefined) === argument
            case "$type":
                if (argument !== "string") throw new Error(`Unsupported $type ${String(argument)}`)
                return typeof value === "string"
            case "$in":
                return (argument as unknown[]).some((item) => matchesValue(value, item))
            case "$nin":
                return !(argument as unknown[]).some((item) => matchesValue(value, item))
            case "$lt":
                return time(value) < time(argument)
            case "$lte":
                return time(value) <= time(argument)
            default:
                throw new Error(`Unsupported filter operator ${operator}`)
        }
    })
}

function addUser(fields: Partial<UserDocument> = {}): UserDocument {
    const user: UserDocument = {
        _id: new ObjectId(),
        displayName: "Subscriber",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        ...fields
    }
    users.push(user)
    return user
}

function subscription(overrides: Partial<SubscriptionEntity> = {}): SubscriptionEntity {
    return {
        id: "sub-1",
        mode: "test",
        object: "subscription",
        product: productId,
        customer: "cus-1",
        collectionMethod: "charge_automatically",
        status: "active",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-06-01T00:00:00.000Z"),
        ...overrides
    } as SubscriptionEntity
}

function page(items: SubscriptionEntity[], nextPage: number | null): {items: SubscriptionEntity[]; pagination: {nextPage: number | null}} {
    return {items, pagination: {nextPage}}
}

function notFound(): CreemError {
    return new CreemError("missing", {response: new Response(null, {status: 404}), request: new Request("https://test-api.creem.io/v1/subscriptions/missing"), body: ""})
}

describe("subscription sync", () => {
    beforeEach(() => {
        users.splice(0)
        beforeNextUserRead = undefined
    })

    test("writes status and payment dates, then leaves an unchanged account alone", async () => {
        const user = addUser({email: "listener@example.com", creemCustomerId: "cus-1", creemSubscriptionStatus: "canceled", creemNextTransactionDate: new Date("2026-02-01T00:00:00.000Z")})
        const lastPaid = new Date("2026-09-01T00:00:00.000Z")
        const periodEnd = new Date("2027-09-01T00:00:00.000Z")
        const source: CreemSubscriptionSource = {
            search: async () =>
                page(
                    [
                        subscription({
                            status: "active",
                            lastTransactionDate: lastPaid,
                            currentPeriodStartDate: lastPaid,
                            currentPeriodEndDate: periodEnd
                        })
                    ],
                    null
                ),
            get: async () => {
                throw new Error("stored subscription should already be listed")
            }
        }

        const first = await syncCreemSubscriptions({source, productId})
        expect(first).toMatchObject({checked: 1, updated: 1, unchanged: 0, unmatched: 0, missing: 0, failed: 0, stopped: false})
        expect(user.creemSubscriptionId).toBe("sub-1")
        expect(user.creemSubscriptionStatus).toBe("active")
        expect(user.creemLastTransactionDate).toEqual(lastPaid)
        expect(user.creemCurrentPeriodEndDate).toEqual(periodEnd)
        expect(user.creemNextTransactionDate).toBeUndefined()
        expect(user.creemSubscriptionUpdatedAt).toEqual(new Date("2026-06-01T00:00:00.000Z"))

        const updatedAt = user.updatedAt
        const second = await syncCreemSubscriptions({source, productId})
        expect(second).toMatchObject({updated: 0, unchanged: 1})
        expect(user.updatedAt).toEqual(updatedAt)
    })

    test("keeps the paid subscription when an older canceled one belongs to the same customer", async () => {
        const user = addUser({creemCustomerId: "cus-1"})
        const source: CreemSubscriptionSource = {
            search: async (pageNumber) => {
                if (pageNumber === 1) {
                    return page([subscription({id: "sub-old", status: "canceled", updatedAt: new Date("2026-08-01T00:00:00.000Z")})], 2)
                }
                return page([subscription({id: "sub-new", status: "active", updatedAt: new Date("2026-01-01T00:00:00.000Z")})], null)
            },
            get: async () => {
                throw new Error("both subscriptions were listed")
            }
        }

        const result = await syncCreemSubscriptions({source, productId, pageSize: 1})
        expect(result).toMatchObject({checked: 2, updated: 1, unchanged: 0})
        expect(user.creemSubscriptionId).toBe("sub-new")
        expect(user.creemSubscriptionStatus).toBe("active")
    })

    test("links an account from checkout metadata or a single matching email", async () => {
        const byMetadata = addUser({email: "meta@example.com"})
        const byEmail = addUser({email: "paid@example.com"})
        const source: CreemSubscriptionSource = {
            search: async () =>
                page(
                    [
                        subscription({id: "sub-meta", customer: "cus-meta", metadata: {userId: byMetadata._id!.toHexString()}}),
                        subscription({
                            id: "sub-email",
                            customer: {id: "cus-email", email: "Paid@Example.com", mode: "test", object: "customer", country: "NL", createdAt: new Date(), updatedAt: new Date()}
                        })
                    ],
                    null
                ),
            get: async () => {
                throw new Error("listed subscriptions do not need a lookup")
            }
        }

        const result = await syncCreemSubscriptions({source, productId})
        expect(result).toMatchObject({updated: 2, unmatched: 0})
        expect(byMetadata.creemCustomerId).toBe("cus-meta")
        expect(byMetadata.creemSubscriptionStatus).toBe("active")
        expect(byEmail.creemCustomerId).toBe("cus-email")
        expect(byEmail.creemSubscriptionStatus).toBe("active")
    })

    test("ignores subscriptions for a different product", async () => {
        const user = addUser({creemCustomerId: "cus-1"})
        const source: CreemSubscriptionSource = {
            search: async () => page([subscription({product: "prod_other"})], null),
            get: async () => {
                throw new Error("other products are not looked up")
            }
        }

        const result = await syncCreemSubscriptions({source, productId})
        expect(result.checked).toBe(0)
        expect(user.creemSubscriptionStatus).toBeUndefined()
    })

    test("marks a stored subscription canceled when Creem no longer has it", async () => {
        const user = addUser({
            creemCustomerId: "cus-1",
            creemSubscriptionId: "sub-gone",
            creemSubscriptionStatus: "active",
            weeklySyncSummaryEnabled: true,
            creemNextTransactionDate: new Date("2027-01-01T00:00:00.000Z")
        })
        const source: CreemSubscriptionSource = {
            search: async () => page([], null),
            get: async () => {
                throw notFound()
            }
        }

        const result = await syncCreemSubscriptions({source, productId})
        expect(result).toMatchObject({missing: 1, updated: 1, failed: 0})
        expect(user.creemSubscriptionStatus).toBe("canceled")
        expect(user.weeklySyncSummaryEnabled).toBe(true)
        expect(user.creemNextTransactionDate).toBeUndefined()
        expect(user.creemSubscriptionId).toBe("sub-gone")
    })

    test("keeps a payment that arrived after the Creem snapshot was read", async () => {
        const paidAt = new Date("2026-10-01T00:00:00.000Z")
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-1", creemSubscriptionStatus: "active", creemSubscriptionUpdatedAt: paidAt})
        const source: CreemSubscriptionSource = {
            search: async () => page([subscription({status: "canceled", updatedAt: new Date("2026-09-01T00:00:00.000Z")})], null),
            get: async () => {
                throw new Error("the stored subscription was listed")
            }
        }

        const result = await syncCreemSubscriptions({source, productId})
        expect(result).toMatchObject({updated: 0, unchanged: 1})
        expect(user.creemSubscriptionStatus).toBe("active")
        expect(user.creemSubscriptionUpdatedAt).toEqual(paidAt)
    })

    test("does not cancel a subscription that changed after Creem reported it missing", async () => {
        const seenAt = new Date("2026-08-01T00:00:00.000Z")
        const paidAt = new Date("2026-10-01T00:00:00.000Z")
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-gone", creemSubscriptionStatus: "active", creemSubscriptionUpdatedAt: seenAt})
        const source: CreemSubscriptionSource = {
            search: async () => page([], null),
            get: async () => {
                beforeNextUserRead = () => {
                    user.creemSubscriptionId = "sub-paid"
                    user.creemSubscriptionStatus = "active"
                    user.creemSubscriptionUpdatedAt = paidAt
                }
                throw notFound()
            }
        }

        const result = await syncCreemSubscriptions({source, productId})
        expect(result).toMatchObject({missing: 0, updated: 0, unchanged: 1})
        expect(user.creemSubscriptionId).toBe("sub-paid")
        expect(user.creemSubscriptionStatus).toBe("active")
    })

    test("does not update accounts after shutdown has started", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-1", creemSubscriptionStatus: "active"})
        let listed = false
        const source: CreemSubscriptionSource = {
            search: async () => {
                listed = true
                return page([subscription({status: "canceled"})], null)
            },
            get: async () => {
                throw new Error("the stored subscription was listed")
            }
        }

        const result = await syncCreemSubscriptions({source, productId, stopping: () => listed})
        expect(result.stopped).toBe(true)
        expect(result.updated).toBe(0)
        expect(user.creemSubscriptionStatus).toBe("active")
    })

    test("stops before the next account when shutdown starts during updates", async () => {
        const first = addUser({creemCustomerId: "cus-1", creemSubscriptionStatus: "canceled"})
        const second = addUser({creemCustomerId: "cus-2", creemSubscriptionStatus: "canceled"})
        let stop = false
        const previous = db.users.updateOne
        db.users.updateOne = async (filter, update) => {
            const written = await previous(filter, update)
            stop = true
            return written
        }
        try {
            const source: CreemSubscriptionSource = {
                search: async () => page([subscription({id: "sub-1", customer: "cus-1", status: "active"}), subscription({id: "sub-2", customer: "cus-2", status: "active"})], null),
                get: async () => {
                    throw new Error("both subscriptions were listed")
                }
            }
            const result = await syncCreemSubscriptions({source, productId, stopping: () => stop})
            expect(result.stopped).toBe(true)
            expect(result.updated).toBe(1)
            expect([first.creemSubscriptionStatus, second.creemSubscriptionStatus].sort()).toEqual(["active", "canceled"])
        } finally {
            db.users.updateOne = previous
        }
    })

    test("does not cancel stored subscriptions when the Creem list stops early", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-local", creemSubscriptionStatus: "active"})
        let pages = 0
        const source: CreemSubscriptionSource = {
            search: async () => {
                pages++
                return page([subscription({id: "sub-listed", customer: "cus-other"})], 2)
            },
            get: async () => {
                throw new Error("lookup must wait until every page is read")
            }
        }

        const result = await syncCreemSubscriptions({source, productId, stopping: () => pages > 0})
        expect(pages).toBe(1)
        expect(result.stopped).toBe(true)
        expect(result.missing).toBe(0)
        expect(user.creemSubscriptionStatus).toBe("active")
    })

    test("subscription events update payment dates they include and leave the others in place", async () => {
        const next = new Date("2027-09-01T00:00:00.000Z")
        const last = new Date("2026-10-01T00:00:00.000Z")
        const user = addUser({
            creemCustomerId: "cus-1",
            creemSubscriptionId: "sub-1",
            creemSubscriptionStatus: "active",
            creemNextTransactionDate: next,
            creemCanceledAt: new Date("2026-05-01T00:00:00.000Z")
        })

        const outcome = await applySubscription({id: "sub-1", customer: "cus-1", status: "active", lastTransactionDate: last, canceledAt: null})
        expect(outcome).toBe("updated")
        expect(user.creemLastTransactionDate).toEqual(last)
        expect(user.creemNextTransactionDate).toEqual(next)
        expect(user.creemCanceledAt).toBeUndefined()
    })
})

// Run a change right before the next user write, as another process would between this process's read and write.
async function beforeNextUserWrite<T>(change: () => void, run: () => Promise<T>): Promise<T> {
    const previous = db.users.updateOne
    db.users.updateOne = async (filter, update) => {
        db.users.updateOne = previous
        change()
        return previous(filter, update)
    }
    try {
        return await run()
    } finally {
        db.users.updateOne = previous
    }
}

describe("subscription replacement and account deletion", () => {
    beforeEach(() => {
        users.splice(0)
        beforeNextUserRead = undefined
    })

    test("an active subscription replaces a canceled one even when the canceled one was updated later", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-a", creemSubscriptionStatus: "canceled", creemSubscriptionUpdatedAt: new Date("2026-09-01T00:00:00.000Z")})
        const source: CreemSubscriptionSource = {
            search: async () => page([subscription({id: "sub-a", status: "canceled", updatedAt: new Date("2026-09-01T00:00:00.000Z")}), subscription({id: "sub-b", status: "active", updatedAt: new Date("2026-08-01T00:00:00.000Z")})], null),
            get: async () => {
                throw new Error("both subscriptions were listed")
            }
        }

        const result = await syncCreemSubscriptions({source, productId})
        expect(result).toMatchObject({updated: 1})
        expect(user.creemSubscriptionId).toBe("sub-b")
        expect(user.creemSubscriptionStatus).toBe("active")
    })

    test("a replacement subscription does not overwrite a subscription stored after it was read", async () => {
        const changedAt = new Date("2026-10-01T00:00:00.000Z")
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-a", creemSubscriptionStatus: "canceled"})
        const outcome = await beforeNextUserWrite(
            () => Object.assign(user, {creemSubscriptionId: "sub-c", creemSubscriptionStatus: "active", creemSubscriptionUpdatedAt: changedAt}),
            () => applySubscription(subscription({id: "sub-b", status: "active"}), "active", {userId: user._id})
        )
        expect(outcome).toBe("skipped")
        expect(user.creemSubscriptionId).toBe("sub-c")
    })

    test("a subscription update for an account being deleted is deferred, and a stale deletion flag is ignored", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-1", creemSubscriptionStatus: "canceled", deletionStartedAt: new Date()})
        await expect(applySubscription(subscription({status: "active"}))).rejects.toThrow("being deleted")
        expect(user.creemSubscriptionStatus).toBe("canceled")

        user.deletionStartedAt = new Date(Date.now() - 11 * 60_000)
        expect(await applySubscription(subscription({status: "active"}))).toBe("updated")
        expect(user.creemSubscriptionStatus).toBe("active")
    })

    test("a deletion reserved between the read and the write defers the subscription update", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-1", creemSubscriptionStatus: "canceled"})
        await expect(
            beforeNextUserWrite(
                () => (user.deletionStartedAt = new Date()),
                () => applySubscription(subscription({status: "active"}))
            )
        ).rejects.toThrow("being deleted")
        expect(user.creemSubscriptionStatus).toBe("canceled")
    })
})

describe("subscription webhooks that arrive before checkout.completed", () => {
    const config = getServerConfig()
    const original = {productId: config.creemProProductId, apiKey: config.creemApiKey, webhookSecret: config.creemWebhookSecret}
    let live: SubscriptionEntity[] = []
    const getSpy = spyOn(Subscriptions.prototype, "get").mockImplementation(async (id: string) => {
        const found = live.find((item) => item.id === id)
        if (!found) throw notFound()
        return found
    })

    beforeEach(() => {
        users.splice(0)
        webhookRows.clear()
        live = []
        getSpy.mockClear()
        Object.assign(config, {creemProProductId: productId, creemApiKey: config.creemApiKey || "creem-test-key", creemWebhookSecret: config.creemWebhookSecret || "creem-test-secret"})
    })

    afterAll(() => {
        getSpy.mockRestore()
        Object.assign(config, {creemProProductId: original.productId, creemApiKey: original.apiKey, creemWebhookSecret: original.webhookSecret})
    })

    function event(id: string, eventType: string, object: Record<string, unknown>): WebhookEventEntity {
        return {id, eventType, object: {product: productId, ...object}} as unknown as WebhookEventEntity
    }

    test("links a first-time subscriber through the subscription metadata", async () => {
        const user = addUser()
        await processCreemEvent(event("evt-1", "subscription.active", {...subscription({id: "sub-new", customer: "cus-new"}), metadata: {userId: user._id!.toHexString()}}))
        expect(webhookRows.get("evt-1")?.status).toBe("processed")
        expect(user).toMatchObject({creemCustomerId: "cus-new", creemSubscriptionId: "sub-new", creemSubscriptionStatus: "active"})
    })

    test("an event no account can be found for yet fails, so Creem delivers it again", async () => {
        await expect(processCreemEvent(event("evt-2", "subscription.paid", subscription({id: "sub-new", customer: "cus-new"})))).rejects.toThrow("not linked")
        expect(webhookRows.get("evt-2")?.status).toBe("failed")
    })

    test("a returning subscriber's new subscription replaces the canceled one", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-old", creemSubscriptionStatus: "canceled", creemSubscriptionUpdatedAt: new Date("2026-09-01T00:00:00.000Z")})
        live = [subscription({id: "sub-new", status: "active", updatedAt: new Date("2026-08-15T00:00:00.000Z")})]
        await processCreemEvent(event("evt-3", "subscription.paid", subscription({id: "sub-new", status: "active"})))
        expect(webhookRows.get("evt-3")?.status).toBe("processed")
        expect(user).toMatchObject({creemSubscriptionId: "sub-new", creemSubscriptionStatus: "active"})
    })

    test("a late event for an older subscription leaves the current one alone", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-new", creemSubscriptionStatus: "active"})
        live = [subscription({id: "sub-old", status: "canceled"})]
        await processCreemEvent(event("evt-4", "subscription.paid", subscription({id: "sub-old", status: "active"})))
        expect(webhookRows.get("evt-4")?.status).toBe("processed")
        expect(user).toMatchObject({creemSubscriptionId: "sub-new", creemSubscriptionStatus: "active"})
    })

    test("checkout.completed applies the subscription and clears the pending checkout", async () => {
        const user = addUser({creemCheckoutId: "ch-1", creemCheckoutStartedAt: new Date()})
        await processCreemEvent(event("evt-5", "checkout.completed", {id: "ch-1", metadata: {userId: user._id!.toHexString()}, subscription: subscription({id: "sub-1", customer: "cus-1"})}))
        expect(user).toMatchObject({creemCustomerId: "cus-1", creemSubscriptionId: "sub-1", creemSubscriptionStatus: "active"})
        expect(user.creemCheckoutId).toBeUndefined()
        expect(user.creemCheckoutStartedAt).toBeUndefined()
    })

    test("a paid one-time checkout grants lifetime PRO without losing the linked subscription", async () => {
        const user = addUser({creemCustomerId: "cus-1", creemSubscriptionId: "sub-1", creemSubscriptionStatus: "active", creemCheckoutId: "ch-lifetime", creemCheckoutStartedAt: new Date()})
        const previousLifetimeProduct = config.creemLifetimeProductId
        config.creemLifetimeProductId = "prod_lifetime"
        try {
            const raw = (id: string, status: string, product: string) =>
                JSON.stringify({
                    id,
                    eventType: "checkout.completed",
                    created_at: Date.now(),
                    object: {
                        id: "ch-lifetime",
                        mode: "test",
                        object: "checkout",
                        status: "completed",
                        product,
                        order: {id: "ord-lifetime", mode: "test", object: "order", product, customer: "cus-other", amount: 2500, currency: "EUR", status, type: "onetime", created_at: new Date(), updated_at: new Date()},
                        metadata: {userId: user._id!.toHexString()}
                    }
                })
            const processCheckout = async (body: string) => {
                const secret = "test-signing-secret"
                await processCreemEvent(await constructWebhookEventEntity(body, {"creem-signature": createHmac("sha256", secret).update(body).digest("hex")}, {secret}))
            }
            await processCheckout(raw("evt-unpaid", "pending", "prod_lifetime"))
            await processCheckout(raw("evt-other-product", "paid", "prod_other"))
            expect(user.creemLifetimeOrderId).toBeUndefined()
            expect(user.creemCheckoutId).toBe("ch-lifetime")

            await processCheckout(raw("evt-paid", "paid", "prod_lifetime"))
            expect(user).toMatchObject({creemLifetimeOrderId: "ord-lifetime", creemCustomerId: "cus-1", creemSubscriptionId: "sub-1", creemSubscriptionStatus: "active"})
            expect(user.creemCheckoutId).toBeUndefined()

            const canceled = subscription({status: "canceled"})
            await syncCreemSubscriptions({productId, source: {search: async () => page([canceled], null), get: async () => canceled}})
            expect(user).toMatchObject({creemLifetimeOrderId: "ord-lifetime", creemSubscriptionStatus: "canceled"})
        } finally {
            config.creemLifetimeProductId = previousLifetimeProduct
        }
    })
})
