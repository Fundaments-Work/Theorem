import { isSafeWebUrl } from "./url-safety";

/**
 * Reserved feed ID for articles preserved after unsubscribing (annotated, saved,
 * or favorited). Never provisioned as a visible `rss_feeds` row so older peers
 * never display a synthetic feed.
 */
export const ARCHIVE_FEED_ID = "__saved_articles__";

const TRACKING_QUERY_PARAMS = new Set([
    "fbclid",
    "gclid",
    "mc_cid",
    "mc_eid",
    "ref_src",
]);

function isTrackingParam(key: string): boolean {
    const lower = key.toLowerCase();
    return lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower);
}

/**
 * Canonicalizes a feed or article URL for deterministic hashing and matching:
 * trims whitespace, normalizes `http:`/`https:` scheme and host casing, strips
 * default ports, drops fragments and tracking query params, sorts remaining query
 * parameters, collapses duplicate path slashes, and removes trailing slashes.
 */
export function normalizeFeedUrl(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";

    if (isSafeWebUrl(trimmed)) {
        try {
            const parsed = new URL(trimmed);
            parsed.protocol = parsed.protocol.toLowerCase();
            parsed.hostname = parsed.hostname.toLowerCase();
            if (
                (parsed.protocol === "http:" && parsed.port === "80") ||
                (parsed.protocol === "https:" && parsed.port === "443")
            ) {
                parsed.port = "";
            }
            parsed.hash = "";
            const keptParams: Array<[string, string]> = [];
            for (const [k, v] of parsed.searchParams.entries()) {
                if (!isTrackingParam(k)) {
                    keptParams.push([k, v]);
                }
            }
            keptParams.sort(([ka, va], [kb, vb]) =>
                ka === kb ? va.localeCompare(vb) : ka.localeCompare(kb),
            );
            parsed.search = "";
            for (const [k, v] of keptParams) {
                parsed.searchParams.append(k, v);
            }
            parsed.pathname = parsed.pathname.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
            return parsed.toString().replace(/\/+$/, "");
        } catch {
            // Fall through to string normalization when URL constructor rejects edge strings.
        }
    }

    return trimmed.toLowerCase().replace(/\/+$/, "");
}

/**
 * Selects a canonical, cross-platform identity string for an RSS/Atom/JSON article.
 * Preserves case for opaque non-URL GUIDs (such as `urn:uuid:...` or `tag:...`),
 * while canonicalizing HTTP(S) GUIDs and article URLs.
 */
export function canonicalArticleIdentity(input: {
    guid?: string;
    url?: string;
    title?: string;
    publishedAt?: Date | string | number;
}): string {
    const guid = input.guid?.trim();
    if (guid) {
        return isSafeWebUrl(guid) ? `url:${normalizeFeedUrl(guid)}` : `guid:${guid}`;
    }
    const url = input.url?.trim();
    if (url) {
        return `url:${normalizeFeedUrl(url)}`;
    }
    const title = (input.title ?? "").trim();
    const published = input.publishedAt ? String(input.publishedAt) : "";
    return `fallback:${title}|${published}`;
}

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(bytes: Uint8Array): string {
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    const h = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const w = new Uint32Array(64);
    const rotr = (n: number, bits: number) => (n >>> bits) | (n << (32 - bits));

    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i += 1) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i += 1) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }

        let [a, b, c, d, e, f, g, hh] = h;
        for (let i = 0; i < 64; i += 1) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;

            hh = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }

        h[0] = (h[0] + a) >>> 0;
        h[1] = (h[1] + b) >>> 0;
        h[2] = (h[2] + c) >>> 0;
        h[3] = (h[3] + d) >>> 0;
        h[4] = (h[4] + e) >>> 0;
        h[5] = (h[5] + f) >>> 0;
        h[6] = (h[6] + g) >>> 0;
        h[7] = (h[7] + hh) >>> 0;
    }

    return Array.from(h, (word) => word.toString(16).padStart(8, "0")).join("");
}

/** Lowercase SHA-256 hex digest of a UTF-8 string. */
export async function sha256Hex(input: string): Promise<string> {
    const bytes = new TextEncoder().encode(input);
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
        try {
            const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
            return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
        } catch {
            // Fall through to JS SHA-256 on restricted WebView origins.
        }
    }
    return sha256FallbackHex(bytes);
}

/** Deterministic 32-char lowercase hex feed ID (safe for sync doc keys). */
export async function deriveFeedId(feedUrl: string): Promise<string> {
    const hex = await sha256Hex(`feed:${normalizeFeedUrl(feedUrl)}`);
    return hex.slice(0, 32);
}

/** Deterministic 32-char lowercase hex article ID scoped to its feed ID. */
export async function deriveArticleId(
    feedId: string,
    article: {
        guid?: string;
        url?: string;
        title?: string;
        publishedAt?: Date | string | number;
    },
): Promise<string> {
    const hex = await sha256Hex(`article:${feedId}:${canonicalArticleIdentity(article)}`);
    return hex.slice(0, 32);
}
