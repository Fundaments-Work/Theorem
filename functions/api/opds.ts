// Hardened same-origin OPDS & acquisition proxy for web browsers when third-party
// public HTTPS catalogs do not send Access-Control-Allow-Origin headers.

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 50 * 1024 * 1024;

const SAFE_FEED_OR_IMAGE_MIME = new Set([
    "application/opds+json",
    "application/atom+xml",
    "application/opensearchdescription+xml",
    "application/audiobook+json",
    "application/webpub+json",
    "application/json",
    "application/xml",
    "text/xml",
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
]);

const SAFE_BOOK_MIME = new Set([
    "application/epub+zip",
    "application/x-mobipocket-ebook",
    "application/fb2+xml",
    "application/x-fictionbook+xml",
    "application/pdf",
    "application/vnd.comicbook+zip",
    "application/vnd.comicbook-rar",
    "application/octet-stream",
]);

function isPrivateOrLocalHost(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".arpa")) {
        return true;
    }
    if (h.includes(":")) return true; // Block raw IPv6 literals cleanly.
    const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!ipv4) return false;
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        a >= 224
    );
}

export function isAllowedPublicOpdsUrl(url: URL): boolean {
    return (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.port &&
        url.hostname.includes(".") &&
        !isPrivateOrLocalHost(url.hostname)
    );
}

function isSameOriginBrowserRequest(request: Request, reqUrl: URL): boolean {
    const secFetch = (request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
    if (secFetch && secFetch !== "same-origin") return false;
    const origin = (request.headers.get("origin") ?? "").trim();
    if (origin && origin !== reqUrl.origin) return false;
    return true;
}

export async function onRequestGet({ request }: { request: Request }): Promise<Response> {
    const reqUrl = new URL(request.url);
    if (!isSameOriginBrowserRequest(request, reqUrl)) {
        return new Response("Forbidden origin", { status: 403 });
    }
    const requestedUrl = reqUrl.searchParams.get("url");
    if (!requestedUrl) return new Response("Missing catalog URL", { status: 400 });

    let url: URL;
    try {
        url = new URL(requestedUrl);
    } catch {
        return new Response("Invalid catalog URL", { status: 400 });
    }

    const startOrigin = url.origin;
    const acceptHeader = request.headers.get("accept") || "application/opds+json, application/atom+xml, application/xml, application/json;q=0.9";
    const authHeader = request.headers.get("authorization");

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
        if (!isAllowedPublicOpdsUrl(url)) {
            return new Response("Catalog URL not allowed", { status: 400 });
        }

        const outHeaders = new Headers();
        outHeaders.set("accept", acceptHeader);
        if (authHeader && url.origin === startOrigin) {
            outHeaders.set("authorization", authHeader);
        }

        let upstream: Response;
        try {
            upstream = await fetch(url, {
                headers: outHeaders,
                redirect: "manual",
                signal: AbortSignal.timeout(15000),
            });
        } catch {
            return new Response("Could not reach remote catalog", { status: 502 });
        }

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
            const location = upstream.headers.get("location");
            if (!location) return new Response("Redirect has no destination", { status: 502 });
            try {
                url = new URL(location, url);
            } catch {
                return new Response("Invalid redirect destination", { status: 502 });
            }
            continue;
        }

        if (upstream.status === 401 || upstream.status === 403) {
            const respHeaders = new Headers();
            respHeaders.set("x-content-type-options", "nosniff");
            respHeaders.set("cache-control", "no-store");
            const wwwAuth = upstream.headers.get("www-authenticate");
            if (wwwAuth) respHeaders.set("www-authenticate", wwwAuth);
            return new Response(`Catalog returned ${upstream.status}`, { status: upstream.status, headers: respHeaders });
        }

        if (!upstream.ok) {
            return new Response(`Catalog returned ${upstream.status}`, { status: upstream.status });
        }

        const clRaw = upstream.headers.get("content-length");
        const cl = clRaw ? Number.parseInt(clRaw, 10) : 0;
        if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) {
            return new Response("Catalog payload exceeds size limit", { status: 413 });
        }

        const rawType = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        const isFeedOrImage = SAFE_FEED_OR_IMAGE_MIME.has(rawType);
        const isSafeBinary = SAFE_BOOK_MIME.has(rawType) || rawType.startsWith("audio/");
        if (!isFeedOrImage && !isSafeBinary) {
            return new Response("Catalog returned an unsupported content type", { status: 415 });
        }

        const headers = new Headers();
        headers.set("content-type", isFeedOrImage ? (upstream.headers.get("content-type") ?? rawType) : rawType);
        headers.set("x-content-type-options", "nosniff");
        headers.set("content-security-policy", "sandbox; default-src 'none'");
        headers.set("x-opds-final-url", url.toString());
        headers.set("cache-control", "no-store");
        if (!isFeedOrImage) {
            headers.set("content-disposition", "attachment");
        }
        return new Response(upstream.body, { status: 200, headers });
    }

    return new Response("Too many redirects", { status: 502 });
}
