// Deliver transactional email when SMTP is configured.
import nodemailer from "nodemailer"
import {cloudflareSmtpHost, cloudflareSmtpUser, getServerConfig, type ServerConfig} from "../../utils/config"
import logger from "../../utils/logger"
import {getDatabase} from "../../utils/database"
import {readSetting} from "../../utils/settings"

export interface OutboundEmail {
    to: string
    subject: string
    text: string
    html: string
}

export interface MailMetrics {
    _id: string
    accepted?: number
    failed?: number
    startedAt: Date
}

// Check whether an SMTP host and sender address are configured.
export function isMailConfigured(config: Pick<ServerConfig, "smtpHost" | "smtpFrom"> = getServerConfig()): boolean {
    return Boolean(config.smtpHost && (config.smtpFrom || readSetting("app.supportEmail")))
}

// CLOUDFLARE_API_TOKEN authenticates only the default Cloudflare SMTP profile, never a custom relay.
export function smtpPassword(config: Pick<ServerConfig, "smtpHost" | "smtpUser" | "smtpPassword" | "cloudflareApiToken">): string | undefined {
    const cloudflareProfile = config.smtpHost === cloudflareSmtpHost && config.smtpUser === cloudflareSmtpUser
    return config.smtpPassword ?? (cloudflareProfile ? config.cloudflareApiToken : undefined)
}

function mailFrom(config: ServerConfig): string {
    return config.smtpFrom || `PlaylistSyncer <${readSetting("app.supportEmail")}>`
}

// Metrics are best-effort. A short write limit keeps a stalled counter from blocking delivery or a duplicate retry.
const mailMetricsTimeoutMs = 2_000

async function recordMailOutcome(outcome: "accepted" | "failed"): Promise<void> {
    try {
        const database = await getDatabase()
        await database.collection<MailMetrics>("operationalMetrics").updateOne({_id: "email"}, {$inc: {[outcome]: 1}, $setOnInsert: {startedAt: new Date()}}, {upsert: true, timeoutMS: mailMetricsTimeoutMs})
    } catch (error) {
        logger.error("Mail.metrics", error, "Email counter could not be persisted")
    }
}

// Send an email and report whether delivery was attempted.
export async function sendMail(message: OutboundEmail, config: ServerConfig = getServerConfig()): Promise<boolean> {
    if (!isMailConfigured(config)) {
        logger.warn("Mail.send", "SMTP host or sender address is not configured; message was not delivered")
        return false
    }

    const password = smtpPassword(config)
    const transporter = nodemailer.createTransport({
        host: config.smtpHost,
        port: config.smtpPort,
        secure: config.smtpPort === 465,
        // StartTLS on message submission ports so credentials and content are never sent in the clear.
        requireTLS: config.smtpPort !== 465,
        auth: config.smtpUser && password ? {user: config.smtpUser, pass: password} : undefined
    })
    try {
        await transporter.sendMail({
            from: mailFrom(config),
            to: message.to,
            subject: message.subject,
            text: message.text,
            html: message.html
        })
    } catch (error) {
        await recordMailOutcome("failed")
        throw error
    }
    await recordMailOutcome("accepted")
    logger.info("Mail.send", "Message delivered")
    return true
}
