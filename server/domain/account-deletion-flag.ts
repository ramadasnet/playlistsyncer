// The account deletion flag, shared by account deletion, task creation, and billing writes.
import type {Filter} from "mongodb"
import type {UserDocument} from "~~/shared/types/domain"

// A deletion flag this old means the deleting process died, so it must not block the user forever.
export const userDeletionFlagTtlMs = 10 * 60 * 1000

// True while a recently started account deletion may still be removing this user's tasks.
export function isUserDeletionPending(user: Pick<UserDocument, "deletionStartedAt">, now = new Date()) {
    return Boolean(user.deletionStartedAt && now.getTime() - user.deletionStartedAt.getTime() < userDeletionFlagTtlMs)
}

// Matches users with no deletion in progress, so a write in another process cannot land on an account being deleted.
export function noDeletionPendingFilter(now = new Date()): Filter<UserDocument> {
    return {$or: [{deletionStartedAt: {$exists: false}}, {deletionStartedAt: {$lt: new Date(now.getTime() - userDeletionFlagTtlMs)}}]}
}
