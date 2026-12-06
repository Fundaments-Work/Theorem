import { isSafeWebUrl } from "./url-safety";

/**
 * Unified external URL opener for Theorem.
 *
 * Enforces an explicit http(s) scheme check, then uses `@tauri-apps/plugin-opener`
 * on native platforms or `window.open` with `noopener,noreferrer` on web.
 */
export async function openExternalUrl(url: string): Promise<void> {
    if (!isSafeWebUrl(url)) return;

    try {
        const { openUrl } = await import("@tauri-apps/plugin-opener");
        await openUrl(url);
        return;
    } catch {
        /* plugin unavailable (browser environment, test harness, or older native) — fall through */
    }

    if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
    }
}
