import { isTauri } from "./env";

/** Route Gutenberg requests through the same-origin Pages Function in web builds. */
export function browserCatalogUrl(url: string): string {
    if (isTauri()) return url;
    try {
        const parsed = new URL(url);
        if (
            parsed.protocol === "https:" &&
            (parsed.hostname === "www.gutenberg.org" || parsed.hostname === "gutenberg.org" || parsed.hostname === "m.gutenberg.org")
        ) {
            return `/api/gutenberg?url=${encodeURIComponent(parsed.href)}`;
        }
    } catch {
        // Let fetch report an invalid URL as it normally would.
    }
    return url;
}

/** Same-origin HTTPS fallback for external catalogs that lack CORS headers in web browsers. */
export function browserOpdsProxyUrl(url: string): string | null {
    if (isTauri()) return null;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return null;
        const h = parsed.hostname.toLowerCase();
        if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".")) {
            return null;
        }
        if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return null;
        return `/api/opds?url=${encodeURIComponent(parsed.href)}`;
    } catch {
        return null;
    }
}
