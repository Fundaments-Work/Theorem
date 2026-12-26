/**
 * Sanitizes untrusted EPUB, MOBI, KF8, and FB2 markup and CSS before it is
 * turned into same-origin `blob:` documents for the reader iframe.
 */

const UNSAFE_CSS_PATTERNS = [
    /expression\s*\(/gi,
    /-moz-binding\s*:/gi,
    /behavior\s*:/gi,
];

const UNSAFE_CSS_URL_RE =
    /(url\s*\(\s*["']?\s*|@import\s+["']?\s*)(?:javascript|vbscript|file|filesystem):/gi;

const UNSAFE_CSS_HTML_DATA_RE =
    /(url\s*\(\s*["']?\s*|@import\s+["']?\s*)data\s*:\s*(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)/gi;

const DANGEROUS_ELEMENTS = [
    "script",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "base",
    "foreignObject",
    "foreignobject",
    "handler",
    "listener",
];

const SMIL_ANIMATION_TAGS = new Set([
    "set",
    "animate",
    "animatemotion",
    "animatetransform",
    "animatecolor",
]);

const URL_ATTRIBUTES = new Set([
    "href",
    "src",
    "xlink:href",
    "action",
    "formaction",
    "poster",
    "data",
]);

const DATA_IMAGE_SAFE_RE =
    /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:;[^,]*)?,/i;

const DATA_FONT_SAFE_RE =
    /^data:(?:font\/|application\/font-|application\/vnd\.ms-fontobject|application\/x-font-)/i;

function schemeOf(value: string): string | null {
    const normalized = value.replace(/[\u0000-\u0020\u007f]+/g, "");
    const match = /^([a-z][a-z0-9+.-]*):/i.exec(normalized);
    return match ? `${match[1].toLowerCase()}:` : null;
}

export function isSafeBookResourceUrl(
    value: string | null | undefined,
    attrName: string,
    tagName?: string,
): boolean {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    if (!trimmed) return true;

    const scheme = schemeOf(trimmed);
    if (!scheme) {
        const stripped = trimmed.replace(/[\u0000-\u0020\u007f]+/g, "");
        return !/^[/\\]{2}/.test(stripped);
    }

    if (scheme === "javascript:" || scheme === "vbscript:" || scheme === "file:" || scheme === "filesystem:") {
        return false;
    }

    if (scheme === "data:") {
        const lowerAttr = attrName.toLowerCase();
        const lowerTag = (tagName || "").toLowerCase();
        if (lowerAttr === "href" || lowerAttr === "xlink:href") {
            if (lowerTag === "image") {
                return DATA_IMAGE_SAFE_RE.test(trimmed);
            }
            return false;
        }
        if (lowerAttr === "src") {
            if (lowerTag === "img" || lowerTag === "image") {
                return DATA_IMAGE_SAFE_RE.test(trimmed) || /^data:image\/svg\+xml/i.test(trimmed);
            }
            return DATA_IMAGE_SAFE_RE.test(trimmed) || DATA_FONT_SAFE_RE.test(trimmed);
        }
        return false;
    }

    const lowerAttr = attrName.toLowerCase();
    return (
        scheme === "blob:" ||
        scheme === "http:" ||
        scheme === "https:" ||
        scheme === "mailto:" ||
        scheme === "tel:" ||
        (lowerAttr === "href" && (scheme === "filepos:" || scheme === "kindle:"))
    );
}

export function sanitizeBookCss(css: string): string {
    if (!css) return css;
    let out = css;
    for (const pattern of UNSAFE_CSS_PATTERNS) {
        out = out.replace(pattern, "/* blocked */(");
    }
    out = out.replace(UNSAFE_CSS_URL_RE, "$1about:invalid#");
    out = out.replace(UNSAFE_CSS_HTML_DATA_RE, "$1about:invalid#");
    return out;
}

function sanitizeSrcset(value: string): string {
    return value
        .split(",")
        .map((part) => {
            const trimmed = part.trim();
            if (!trimmed) return "";
            const spaceIdx = trimmed.search(/\s/);
            const url = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
            return isSafeBookResourceUrl(url, "src", "img") ? trimmed : "";
        })
        .filter(Boolean)
        .join(", ");
}

const BOOK_CSP_CONTENT =
    "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none';";

export function sanitizeBookDocument(doc: Document, mediaType?: string): void {
    if (!doc?.documentElement) return;

    for (const selector of DANGEROUS_ELEMENTS) {
        const nodes = doc.getElementsByTagName(selector);
        for (let i = nodes.length - 1; i >= 0; i--) {
            nodes[i].remove();
        }
    }

    const metas = doc.getElementsByTagName("meta");
    for (let i = metas.length - 1; i >= 0; i--) {
        const httpEquiv = (metas[i].getAttribute("http-equiv") || "").trim().toLowerCase();
        if (httpEquiv === "refresh" || httpEquiv === "content-security-policy" || httpEquiv === "set-cookie") {
            metas[i].remove();
        }
    }

    const all = doc.getElementsByTagName("*");
    for (let i = all.length - 1; i >= 0; i--) {
        const el = all[i];
        const tag = el.localName?.toLowerCase() || el.tagName.toLowerCase();

        if (SMIL_ANIMATION_TAGS.has(tag)) {
            const attrName = (el.getAttribute("attributeName") || "").trim().toLowerCase();
            if (
                attrName.startsWith("on") ||
                attrName === "href" ||
                attrName === "xlink:href" ||
                attrName === "src"
            ) {
                el.remove();
                continue;
            }
        }

        const attrs = Array.from(el.attributes);
        for (const attr of attrs) {
            const name = attr.name.toLowerCase();
            const localName = attr.localName?.toLowerCase() || name;

            if (name.startsWith("on") || name === "srcdoc") {
                el.removeAttribute(attr.name);
                continue;
            }

            if (name === "style") {
                el.setAttribute("style", sanitizeBookCss(attr.value));
                continue;
            }

            if (name === "srcset") {
                const cleaned = sanitizeSrcset(attr.value);
                if (cleaned) el.setAttribute("srcset", cleaned);
                else el.removeAttribute(attr.name);
                continue;
            }

            if (URL_ATTRIBUTES.has(name) || URL_ATTRIBUTES.has(localName)) {
                if (!isSafeBookResourceUrl(attr.value, localName, tag)) {
                    el.removeAttributeNS(attr.namespaceURI, attr.localName);
                    el.removeAttribute(attr.name);
                }
            }
        }
    }

    const styles = doc.getElementsByTagName("style");
    for (let i = 0; i < styles.length; i++) {
        if (styles[i].textContent) {
            styles[i].textContent = sanitizeBookCss(styles[i].textContent || "");
        }
    }

    const isSvgRoot =
        mediaType === "image/svg+xml" ||
        doc.documentElement.localName?.toLowerCase() === "svg";
    if (!isSvgRoot) {
        const ns = doc.documentElement.namespaceURI;
        const createEl = (name: string) =>
            ns ? doc.createElementNS(ns, name) : doc.createElement(name);
        let head: Element | null = doc.head || doc.getElementsByTagName("head")[0] || null;
        if (!head) {
            head = createEl("head");
            doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
        }
        const cspMeta = createEl("meta");
        cspMeta.setAttribute("http-equiv", "Content-Security-Policy");
        cspMeta.setAttribute("content", BOOK_CSP_CONTENT);
        head.insertBefore(cspMeta, head.firstChild);
    }
}
