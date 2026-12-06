let isInitialized = false;

export async function initSentry(
    dsn?: string,
    environment: string = "production",
): Promise<void> {
    if (isInitialized) return;

    const resolvedDsn = dsn ?? (typeof (globalThis as any).process?.env?.SENTRY_DSN === "string" ? (globalThis as any).process.env.SENTRY_DSN : undefined);

    if (!resolvedDsn) {
        return;
    }

    // Named imports let the bundler drop Replay and the rest of the namespace.
    const { init, browserTracingIntegration } = await import("@sentry/react");

    init({
        dsn: resolvedDsn,
        environment,
        integrations: [
            browserTracingIntegration(),
        ],
        tracesSampleRate: environment === "production" ? 0.1 : 1.0,
        beforeSend(event) {
            const scrub = (s?: string) =>
                s
                    ?.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer <redacted>")
                    .replace(/([?&](?:code|token|X-Amz-Signature|X-Amz-Credential)=)[^&\s]+/gi, "$1<redacted>")
                    .replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g, "<email-redacted>");
            if (event.message) event.message = scrub(event.message);
            if (event.breadcrumbs) {
                for (const crumb of event.breadcrumbs) {
                    if (crumb.message) crumb.message = scrub(crumb.message);
                    if (crumb.data && "filePath" in crumb.data) {
                        delete crumb.data.filePath;
                    }
                    if (crumb.data && typeof crumb.data.url === "string") {
                        crumb.data.url = scrub(crumb.data.url);
                    }
                }
            }
            return event;
        },
    });

    isInitialized = true;
}
