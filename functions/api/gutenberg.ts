// Gutenberg's download redirects do not send CORS headers. Serve its catalog
// resources from the app's origin so browser clients can read the response.
function isAllowedGutenbergUrl(url: URL): boolean {
    return url.protocol === "https:"
        && (url.hostname === "www.gutenberg.org" || url.hostname === "gutenberg.org" || url.hostname === "m.gutenberg.org")
        && !url.username
        && !url.password
        && !url.port
        && (
            url.pathname === "/ebooks"
            || url.pathname.startsWith("/ebooks/")
            || url.pathname === "/ebooks.opds"
            || url.pathname.startsWith("/ebooks.opds/")
            || url.pathname.startsWith("/cache/epub/")
        );
}

const SAFE_FEED_OR_IMAGE_MIME = new Set([
    "application/opds+json",
    "application/atom+xml",
    "application/xml",
    "text/xml",
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
]);

const SAFE_DOWNLOAD_MIME = new Set([
    "application/epub+zip",
    "application/x-mobipocket-ebook",
    "application/fb2+xml",
    "application/pdf",
    "application/octet-stream",
]);

const MAX_BODY_BYTES = 50 * 1024 * 1024;

function isSameOriginBrowserRequest(request: Request, reqUrl: URL): boolean {
    const secFetch = (request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
    if (secFetch && secFetch !== "same-origin") return false;
    const origin = (request.headers.get("origin") ?? "").trim();
    if (origin && origin !== reqUrl.origin) return false;
    let refererOrigin = "";
    const referer = (request.headers.get("referer") ?? "").trim();
    if (referer) {
        try {
            refererOrigin = new URL(referer).origin;
        } catch {
            return false;
        }
        if (refererOrigin !== reqUrl.origin) return false;
    }
    return secFetch === "same-origin" || origin === reqUrl.origin || refererOrigin === reqUrl.origin;
}

function limitResponseBody(body: ReadableStream<Uint8Array> | null, maxBytes: number): ReadableStream<Uint8Array> | null {
    if (!body) return null;
    let total = 0;
    return body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                total += chunk.byteLength;
                if (total > maxBytes) {
                    controller.error(new Error("Gutenberg payload exceeded size limit"));
                    return;
                }
                controller.enqueue(chunk);
            },
        }),
    );
}

export async function onRequestGet({ request }: { request: Request }): Promise<Response> {
    const reqUrl = new URL(request.url);
    if (!isSameOriginBrowserRequest(request, reqUrl)) {
        return new Response("Forbidden origin", { status: 403 });
    }
    const requestedUrl = reqUrl.searchParams.get("url");
    if (!requestedUrl) return new Response("Missing Gutenberg URL", { status: 400 });

    let url: URL;
    try {
        url = new URL(requestedUrl);
    } catch {
        return new Response("Invalid Gutenberg URL", { status: 400 });
    }

    for (let redirects = 0; redirects <= 5; redirects++) {
        if (!isAllowedGutenbergUrl(url)) {
            return new Response("Gutenberg URL not allowed", { status: 400 });
        }

        let upstream: Response;
        try {
            upstream = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000) });
        } catch {
            return new Response("Could not reach Project Gutenberg", { status: 502 });
        }

        const isRedirect = [301, 302, 303, 307, 308].includes(upstream.status);
        if (isRedirect) {
            const location = upstream.headers.get("location");
            if (!location) return new Response("Gutenberg redirect has no destination", { status: 502 });
            try {
                url = new URL(location, url);
            } catch {
                return new Response("Invalid Gutenberg redirect", { status: 502 });
            }
            continue;
        }

        if (!upstream.ok) {
            return new Response(`Project Gutenberg returned ${upstream.status}`, { status: upstream.status });
        }

        const clRaw = upstream.headers.get("content-length");
        const cl = clRaw ? Number.parseInt(clRaw, 10) : 0;
        if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) {
            return new Response("Gutenberg payload exceeds size limit", { status: 413 });
        }

        const rawType = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        const isSafeFeedOrImage = SAFE_FEED_OR_IMAGE_MIME.has(rawType);
        const isSafeDownload = SAFE_DOWNLOAD_MIME.has(rawType) || rawType.startsWith("audio/");
        if (!isSafeFeedOrImage && !isSafeDownload) {
            return new Response("Project Gutenberg returned an unsupported content type", { status: 415 });
        }
        const safeType = isSafeFeedOrImage
            ? upstream.headers.get("content-type") ?? rawType
            : rawType;

        const headers = new Headers();
        headers.set("content-type", safeType);
        headers.set("x-content-type-options", "nosniff");
        headers.set("content-security-policy", "sandbox; default-src 'none'");
        if (!isSafeFeedOrImage) {
            headers.set("content-disposition", "attachment");
        }
        for (const name of ["last-modified", "etag", "cache-control"]) {
            const value = upstream.headers.get(name);
            if (value) headers.set(name, value);
        }
        return new Response(limitResponseBody(upstream.body, MAX_BODY_BYTES), { status: 200, headers });
    }

    return new Response("Too many Gutenberg redirects", { status: 502 });
}
