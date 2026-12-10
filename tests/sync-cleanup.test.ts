import {afterAll, afterEach, describe, expect, test} from "bun:test"
import {createError} from "h3"
import {ObjectId} from "mongodb"
import type {UserDocument} from "../shared/types/domain"
import {collections, ensureIndexes, syncRunRetentionSeconds, webhookEventRetentionSeconds} from "../server/data/collections"
import type {OutboundEmail} from "../server/domain/mail/send"
import {addMonths, buildInactiveAccountEmail, inactiveAccountDeletionDate, runSyncCleanup, syncCleanupDefaults, syncRunDeletionCutoff} from "../server/domain/sync-cleanup"
import {closeDatabase} from "../server/utils/database"

const globals = globalThis as Record<string, unknown>
globals.createError ??= createError

const mongoUri = process.env.PLS_mongodb_uri
const dayMs = 24 * 60 * 60 * 1000
// A clock in the past keeps every cutoff before any real document in a shared database.
const now = new Date("2001-01-01T05:00:00.000Z")
const createdUserIds: ObjectId[] = []
const createdTaskIds: ObjectId[] = []

describe("sync cleanup dates and email", () => {
    test("moves dates by calendar months in UTC", () => {
        expect(addMonths(new Date("2026-10-13T05:00:00.000Z"), -3)).toEqual(new Date("2026-07-13T05:00:00.000Z"))
        expect(addMonths(new Date("2026-10-13T05:00:00.000Z"), -12)).toEqual(new Date("2025-10-13T05:00:00.000Z"))
    })

    test("keeps the shorter of the configured sync-run retention and the 180-day cap", () => {
        const now = new Date("2026-10-16T00:00:00.000Z")
        expect(syncRunDeletionCutoff(now, 3)).toEqual(addMonths(now, -3))
        expect(syncRunDeletionCutoff(now, 12)).toEqual(new Date(now.getTime() - syncRunRetentionSeconds * 1000))
    })

    test("deletes no sooner than the grace period after the warning", () => {
        const options = {deleteAfterMonths: 12, deletionGraceDays: 30}
        expect(inactiveAccountDeletionDate(addMonths(now, -12), now, options)).toEqual(new Date(now.getTime() + 30 * dayMs))
        expect(inactiveAccountDeletionDate(addMonths(now, -6), now, options)).toEqual(addMonths(now, 6))
    })

    test("warns with the deletion date and a login link", () => {
        const email = buildInactiveAccountEmail({to: "a@example.com", displayName: "<Alex>", deletionDate: new Date("2001-01-31T05:00:00.000Z"), appUrl: "https://app.example"})
        expect(email.to).toBe("a@example.com")
        expect(email.subject).toBe("Your PlaylistSyncer account will be deleted soon")
        expect(email.text).toContain("on or after January 31, 2001")
        expect(email.text).toContain("https://app.example/login")
        expect(email.html).toContain("Hi &lt;Alex&gt;,")
    })
})

describe.skipIf(!mongoUri)("sync cleanup against MongoDB", () => {
    async function createUser(fields: Partial<UserDocument>): Promise<ObjectId> {
        const db = await collections()
        const {insertedId} = await db.users.insertOne({displayName: "Cleanup test", createdAt: now, updatedAt: now, ...fields})
        createdUserIds.push(insertedId)
        return insertedId
    }

    async function createTask(userId: ObjectId): Promise<ObjectId> {
        const db = await collections()
        const accountId = new ObjectId()
        const {insertedId} = await db.syncTasks.insertOne({
            userId,
            mode: "playlist",
            direction: "one-way",
            source: {providerAccountId: accountId, playlistId: "source", name: "Source"},
            destination: {providerAccountId: accountId, playlistId: "destination", name: "Destination"},
            status: "paused",
            nextRunAt: addMonths(now, 1200),
            createdAt: now,
            updatedAt: now
        })
        createdTaskIds.push(insertedId)
        return insertedId
    }

    async function createRun(taskId: ObjectId, startedAt: Date): Promise<ObjectId> {
        const db = await collections()
        const {insertedId} = await db.syncRuns.insertOne({
            taskId,
            trigger: "scheduled",
            status: "succeeded",
            additions: 0,
            removals: 0,
            conflicts: 0,
            skipped: 0,
            addedTracks: [],
            removedTracks: [],
            unmatchedTracks: [],
            startedAt,
            finishedAt: startedAt
        })
        return insertedId
    }

    async function deleteCreatedFixtures() {
        if (!createdUserIds.length && !createdTaskIds.length) {
            return
        }
        const db = await collections()
        await Promise.all([db.syncRuns.deleteMany({taskId: {$in: createdTaskIds}}), db.syncTasks.deleteMany({_id: {$in: createdTaskIds}}), db.users.deleteMany({_id: {$in: createdUserIds}})])
        createdUserIds.length = 0
        createdTaskIds.length = 0
    }

    afterEach(deleteCreatedFixtures)

    afterAll(async () => {
        await deleteCreatedFixtures()
        await closeDatabase()
    })

    test("deletes old runs and inactive users, and warns the users who are next", async () => {
        await ensureIndexes()
        const db = await collections()
        const longAgo = addMonths(now, -13)
        const recent = addMonths(now, -1)
        const graceOver = new Date(now.getTime() - 31 * dayMs)

        const activeOwner = await createUser({email: `owner-${new ObjectId()}@example.com`, lastLoginAt: longAgo})
        const taskId = await createTask(activeOwner)
        const oldRun = await createRun(taskId, addMonths(now, -4))
        const keptRun = await createRun(taskId, addMonths(now, -2))

        const warnedLongAgo = await createUser({email: `warned-${new ObjectId()}@example.com`, lastLoginAt: longAgo, inactivityWarningSentAt: graceOver})
        const warnedRecently = await createUser({email: `recent-${new ObjectId()}@example.com`, lastLoginAt: longAgo, inactivityWarningSentAt: new Date(now.getTime() - 5 * dayMs)})
        const noEmail = await createUser({lastLoginAt: longAgo})
        const toWarn = await createUser({email: `warn-${new ObjectId()}@example.com`, lastLoginAt: longAgo})
        const loggedInRecently = await createUser({email: `active-${new ObjectId()}@example.com`, lastLoginAt: recent})
        const subscriber = await createUser({email: `subscriber-${new ObjectId()}@example.com`, lastLoginAt: longAgo, creemSubscriptionStatus: "active"})
        const warnedSubscriber = await createUser({email: `warned-subscriber-${new ObjectId()}@example.com`, lastLoginAt: longAgo, inactivityWarningSentAt: graceOver, creemSubscriptionStatus: "active"})

        const sent: OutboundEmail[] = []
        const result = await runSyncCleanup({now, appUrl: "https://app.example", send: async (message) => (sent.push(message), true)})

        expect(result.failed).toBe(0)
        expect(result.runsDeleted).toBe(1)
        expect(await db.syncRuns.countDocuments({_id: {$in: [oldRun, keptRun]}})).toBe(1)
        expect(await db.syncRuns.findOne({_id: keptRun})).not.toBeNull()

        const remaining = (await db.users.find({_id: {$in: createdUserIds}}).toArray()).map((user) => user._id.toHexString())
        expect(remaining).not.toContain(warnedLongAgo.toHexString())
        expect(remaining).not.toContain(noEmail.toHexString())
        for (const kept of [activeOwner, warnedRecently, toWarn, loggedInRecently, subscriber, warnedSubscriber]) {
            expect(remaining).toContain(kept.toHexString())
        }
        expect(result.usersDeleted).toBe(2)

        expect(sent.map((message) => message.to)).toEqual([(await db.users.findOne({_id: toWarn}))!.email!])
        expect((await db.users.findOne({_id: toWarn}))?.inactivityWarningSentAt).toEqual(now)
        expect(result.usersWarned).toBe(1)

        // A second run inside the grace period neither warns again nor deletes the warned user.
        const again = await runSyncCleanup({now, send: async (message) => (sent.push(message), true)})
        expect(again).toEqual({runsDeleted: 0, sessionsDeleted: 0, oauthTransactionsDeleted: 0, searchMissesDeleted: 0, webhookEventsDeleted: 0, usersDeleted: 0, usersWarned: 0, failed: 0})
        expect(sent).toHaveLength(1)
    })

    test("deletes expired documents and sync runs older than the 180-day cap", async () => {
        const db = await collections()
        const userId = await createUser({lastLoginAt: now})
        const taskId = await createTask(userId)
        const suffix = new ObjectId().toHexString()
        const cutoff = syncRunDeletionCutoff(now, 24)
        const expiredRun = await createRun(taskId, new Date(cutoff.getTime() - 1000))
        const keptRun = await createRun(taskId, new Date(cutoff.getTime() + 60_000))
        const cipher = {version: 1, iv: "iv", ciphertext: "cipher"}
        const expiredSession = (await db.sessions.insertOne({userId, tokenHash: `expired-${suffix}`, createdAt: now, expiresAt: new Date(now.getTime() - 1000)})).insertedId
        const liveSession = (await db.sessions.insertOne({userId, tokenHash: `live-${suffix}`, createdAt: now, expiresAt: new Date(now.getTime() + 60_000)})).insertedId
        const expiredOauth = (
            await db.oauthTransactions.insertOne({
                provider: "spotify",
                stateHash: `expired-${suffix}`,
                browserNonceHash: suffix,
                codeVerifier: cipher,
                redirectAfter: "/",
                expiresAt: new Date(now.getTime() - 1000),
                createdAt: now
            })
        ).insertedId
        const liveOauth = (
            await db.oauthTransactions.insertOne({
                provider: "spotify",
                stateHash: `live-${suffix}`,
                browserNonceHash: suffix,
                codeVerifier: cipher,
                redirectAfter: "/",
                expiresAt: new Date(now.getTime() + 60_000),
                createdAt: now
            })
        ).insertedId
        const expiredMiss = (await db.searchMisses.insertOne({providerAccountId: userId, key: `expired-${suffix}`, expiresAt: new Date(now.getTime() - 1000)})).insertedId
        const liveMiss = (await db.searchMisses.insertOne({providerAccountId: userId, key: `live-${suffix}`, expiresAt: new Date(now.getTime() + 60_000)})).insertedId
        const expiredEvent = (await db.webhookEvents.insertOne({eventId: `expired-${suffix}`, type: "subscription.paid", status: "processed", processedAt: new Date(now.getTime() - webhookEventRetentionSeconds * 1000 - 1000)})).insertedId
        const liveEvent = (await db.webhookEvents.insertOne({eventId: `live-${suffix}`, type: "subscription.paid", status: "processed", processedAt: now})).insertedId

        try {
            const result = await runSyncCleanup({now, options: {runRetentionMonths: 24}, send: async () => false})
            expect(await db.syncRuns.findOne({_id: expiredRun})).toBeNull()
            expect(await db.syncRuns.findOne({_id: keptRun})).not.toBeNull()
            expect(await db.sessions.findOne({_id: expiredSession})).toBeNull()
            expect(await db.sessions.findOne({_id: liveSession})).not.toBeNull()
            expect(await db.oauthTransactions.findOne({_id: expiredOauth})).toBeNull()
            expect(await db.oauthTransactions.findOne({_id: liveOauth})).not.toBeNull()
            expect(await db.searchMisses.findOne({_id: expiredMiss})).toBeNull()
            expect(await db.searchMisses.findOne({_id: liveMiss})).not.toBeNull()
            expect(result.webhookEventsDeleted).toBe(1)
            expect(await db.webhookEvents.findOne({_id: expiredEvent})).toBeNull()
            expect(await db.webhookEvents.findOne({_id: liveEvent})).not.toBeNull()
        } finally {
            await Promise.all([
                db.sessions.deleteMany({_id: {$in: [expiredSession, liveSession]}}),
                db.oauthTransactions.deleteMany({_id: {$in: [expiredOauth, liveOauth]}}),
                db.searchMisses.deleteMany({_id: {$in: [expiredMiss, liveMiss]}}),
                db.webhookEvents.deleteMany({_id: {$in: [expiredEvent, liveEvent]}})
            ])
        }
    })

    test("leaves users unwarned when mail is not configured", async () => {
        const userId = await createUser({email: `nomail-${new ObjectId()}@example.com`, lastLoginAt: addMonths(now, -syncCleanupDefaults.warnAfterMonths - 1)})
        const result = await runSyncCleanup({now, send: async () => false})
        const db = await collections()
        expect(result.usersWarned).toBe(0)
        expect((await db.users.findOne({_id: userId}))?.inactivityWarningSentAt).toBeUndefined()
    })
})
