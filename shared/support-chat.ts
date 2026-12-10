// Build the RAGPulse support-chat iframe URL and its CSP-safe frame origin.

export function supportChatOrigin(url: unknown, projectId: unknown): string {
    if (!projectId) return ""
    try {
        const parsed = new URL(String(url))
        return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : ""
    } catch {
        return ""
    }
}

export function supportChatUrl(url: unknown, projectId: unknown): string {
    const origin = supportChatOrigin(url, projectId)
    return origin ? `${origin}/chat/${encodeURIComponent(String(projectId))}` : ""
}
