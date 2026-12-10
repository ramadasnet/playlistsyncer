import {describe, expect, test} from "bun:test"
import {runMigrations} from "../server/data/migrations"

type Document = Record<string, unknown>

function memoryCollection(documents: Document[] = []) {
    const matches = (document: Document, filter: Document) =>
        Object.entries(filter).every(([key, value]) => {
            if (value && typeof value === "object" && "$in" in value) return (value.$in as unknown[]).includes(document[key] ?? null)
            if (value && typeof value === "object" && "$gt" in value) return Number(document[key]) > Number(value.$gt)
            return document[key] === value
        })
    const apply = (document: Document, update: {$set?: Document; $unset?: Document}) => {
        Object.assign(document, update.$set)
        for (const key of Object.keys(update.$unset || {})) delete document[key]
    }
    return {
        documents,
        findOne: async (filter: Document) => documents.find((document) => matches(document, filter)) ?? null,
        async updateMany(filter: Document, update: {$set?: Document; $unset?: Document}) {
            const matching = documents.filter((document) => matches(document, filter))
            matching.forEach((document) => apply(document, update))
            return {modifiedCount: matching.length}
        },
        async deleteMany(filter: Document) {
            let deletedCount = 0
            for (let index = documents.length - 1; index >= 0; index--) {
                if (matches(documents[index]!, filter)) {
                    documents.splice(index, 1)
                    deletedCount++
                }
            }
            return {deletedCount}
        },
        async updateOne(filter: Document, update: {$set?: Document}, options?: {upsert?: boolean}) {
            let document = documents.find((document) => matches(document, filter))
            if (!document && options?.upsert) {
                document = {...filter}
                documents.push(document)
            }
            if (document) apply(document, update)
            return {modifiedCount: document ? 1 : 0}
        }
    }
}

function fixture() {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const due = new Date(Date.now() - 60_000)
    const users = memoryCollection([
        {_id: "listener", tier: "free", creemCustomerId: "customer", creemSubscriptionId: "subscription", email: "listener@example.com", weeklySyncSummaryEnabled: true},
        {_id: "legacy-spotify"},
        {_id: "second-app", spotifyClientId: ""},
        {_id: "kept-app", spotifyClientId: "kept-client"},
        {_id: "apple-only"},
        {_id: "extension-only"}
    ])
    const providerAccounts = memoryCollection([
        {_id: "a", provider: "spotify", userId: "legacy-spotify"},
        {_id: "b", provider: "spotify", userId: "second-app", oauthClientId: "second-client"},
        {_id: "c", provider: "spotify", userId: "kept-app", oauthClientId: "other-client"},
        {_id: "d", provider: "apple", userId: "apple-only"},
        {_id: "e", provider: "spotify", userId: "extension-only", connection: "extension"}
    ])
    const tasks = memoryCollection([
        {_id: "locked", status: "paused", pauseReason: "entitlement", nextRunAt: tomorrow},
        {_id: "paused", status: "paused", pauseReason: "user", nextRunAt: tomorrow},
        {_id: "scheduled", status: "active", nextRunAt: tomorrow},
        {_id: "due", status: "needs_attention", nextRunAt: due},
        {_id: "browser", status: "active", browserExtension: true, nextRunAt: due}
    ])
    const completed = memoryCollection()
    const storedCollections = new Set(["webhookEvents", "extensionClients", "extensionAuthCodes"])
    let failDrop = false
    const database = {
        collection: (name: string) => {
            if (name === "users") return users
            if (name === "syncTasks") return tasks
            if (name === "providerAccounts") return providerAccounts
            if (name === "oauthTransactions") return memoryCollection()
            if (name === "migrations") return completed
            if (storedCollections.has(name)) {
                return {
                    drop: async () => {
                        if (failDrop) throw new Error("Database unavailable")
                        storedCollections.delete(name)
                    }
                }
            }
            throw new Error(`Unexpected collection ${name}`)
        },
        listCollections: ({name}: {name: string}) => ({toArray: async () => (storedCollections.has(name) ? [{name}] : [])})
    }
    return {
        database,
        users,
        providerAccounts,
        tasks,
        completed,
        due,
        tomorrow,
        storedCollections,
        setFailDrop: (value: boolean) => {
            failDrop = value
        }
    }
}

describe("database maintenance", () => {
    test("preserves Creem billing and resumes only access-locked tasks", async () => {
        const store = fixture()
        await runMigrations(store.database as never)

        const [listener] = store.users.documents
        expect(listener).toEqual({_id: "listener", creemCustomerId: "customer", creemSubscriptionId: "subscription", email: "listener@example.com", weeklySyncSummaryEnabled: true})
        const [locked, paused, scheduled, due, browser] = store.tasks.documents
        expect(locked).toMatchObject({status: "active"})
        expect(locked).not.toHaveProperty("pauseReason")
        expect(paused).toEqual({_id: "paused", status: "paused", pauseReason: "user", nextRunAt: store.tomorrow})
        expect(Number(scheduled?.nextRunAt)).toBeLessThan(store.tomorrow.getTime())
        expect(due?.nextRunAt).toBe(store.due)
        expect(browser).toMatchObject({status: "paused", pauseReason: "user"})
        expect(browser).not.toHaveProperty("browserExtension")
        expect([...store.storedCollections]).toEqual(["webhookEvents"])
        expect(store.providerAccounts.documents.map((account) => account._id)).toEqual(["a", "b", "c", "d"])
        for (const user of store.users.documents) expect(user).not.toHaveProperty("spotifyClientId")
        for (const account of store.providerAccounts.documents) expect(account).not.toHaveProperty("oauthClientId")

        locked!.status = "paused"
        locked!.pauseReason = "user"
        await runMigrations(store.database as never)
        expect(locked).toMatchObject({status: "paused", pauseReason: "user"})
        expect(store.completed.documents).toHaveLength(2)
    })

    test("leaves the extension cleanup pending when a collection cannot be dropped", async () => {
        const store = fixture()
        store.setFailDrop(true)
        await expect(runMigrations(store.database as never)).rejects.toThrow("Database unavailable")
        expect(store.completed.documents).toHaveLength(1)

        store.setFailDrop(false)
        await runMigrations(store.database as never)
        expect([...store.storedCollections]).toEqual(["webhookEvents"])
        expect(store.completed.documents).toHaveLength(2)
    })
})
