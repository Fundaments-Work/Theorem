// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
    sanitizeBookCss,
    sanitizeBookDocument,
    isSafeBookResourceUrl,
} from "../src/features/reader/lib/book-content-sanitizer";
import { sanitizeHtml } from "../src/core/lib/sanitize";
import "../src/features/reader/foliate-js-runtime/paginator.js";

describe("EPUB/MOBI/FB2 book content sanitizer & reader isolation", () => {
    it("strips executable tags, event handlers, javascript URLs, and unsafe SMIL elements", () => {
        const parser = new DOMParser();
        const doc = parser.parseFromString(
            `<!DOCTYPE html>
            <html>
              <head>
                <meta http-equiv="refresh" content="0;url=https://evil.example">
                <meta http-equiv="Content-Security-Policy" content="script-src * 'unsafe-inline'">
                <base href="https://evil.example/">
                <script>alert(1)</script>
              </head>
              <body onload="alert(2)">
                <iframe src="https://evil.example"></iframe>
                <a href="javascript:alert(3)" onclick="steal()">Bad link</a>
                <a href="https://example.org/notes">Good link</a>
                <img src="data:text/html,<script>alert(4)</script>" onerror="alert(5)">
                <img srcset="javascript:alert(6) 1x, https://example.org/ok.png 2x">
                <svg>
                  <animate attributeName="href" to="javascript:alert(7)" />
                  <foreignObject><script>alert(8)</script></foreignObject>
                </svg>
                <style>
                  body { background: expression(alert(9)); }
                  .x { background-image: url("javascript:alert(10)"); }
                </style>
              </body>
            </html>`,
            "text/html",
        );

        sanitizeBookDocument(doc, "application/xhtml+xml");

        expect(doc.querySelector("script")).toBeNull();
        expect(doc.querySelector("iframe")).toBeNull();
        expect(doc.querySelector("base")).toBeNull();
        expect(doc.querySelector("foreignObject, foreignobject")).toBeNull();
        expect(doc.querySelector("animate")).toBeNull();
        expect(doc.querySelector('meta[http-equiv="refresh"]')).toBeNull();

        expect(doc.body.getAttribute("onload")).toBeNull();
        const badLink = doc.querySelectorAll("a")[0];
        expect(badLink.getAttribute("href")).toBeNull();
        expect(badLink.getAttribute("onclick")).toBeNull();

        const goodLink = doc.querySelectorAll("a")[1];
        expect(goodLink.getAttribute("href")).toBe("https://example.org/notes");

        const imgs = doc.querySelectorAll("img");
        expect(imgs[0].getAttribute("src")).toBeNull();
        expect(imgs[0].getAttribute("onerror")).toBeNull();
        expect(imgs[1].getAttribute("srcset")).toBe("https://example.org/ok.png 2x");

        const styleText = doc.querySelector("style")?.textContent || "";
        expect(styleText).not.toMatch(/expression\s*\(/i);
        expect(styleText).not.toContain("javascript:");

        const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
        expect(csp?.getAttribute("content")).toContain("script-src 'none'");
    });

    it("allows safe book URLs and rejects control-char-obfuscated script schemes", () => {
        expect(isSafeBookResourceUrl("chapter-2.xhtml#sec1", "href", "a")).toBe(true);
        expect(isSafeBookResourceUrl("kindle:pos:fid:0001", "href", "a")).toBe(true);
        expect(isSafeBookResourceUrl("ja\tv\nas\0cript:alert(1)", "href", "a")).toBe(false);
        expect(isSafeBookResourceUrl("//evil.example/payload", "src", "img")).toBe(false);
        expect(isSafeBookResourceUrl("data:image/png;base64,AAAA", "src", "img")).toBe(true);
        expect(isSafeBookResourceUrl("data:image/svg+xml,<svg/>", "href", "a")).toBe(false);
    });

    it("sanitizes unsafe CSS functions and imports", () => {
        const cleaned = sanitizeBookCss(
            "@import 'javascript:alert(1)'; p { -moz-binding: url(x.xml); behavior: url(y.htc); }",
        );
        expect(cleaned).not.toContain("javascript:");
        expect(cleaned).toContain("/* blocked */(");
    });

    it("blocks UI overlay CSS properties and adds noopener noreferrer in sanitizeHtml", () => {
        const fixedOverlay = sanitizeHtml(
            '<p style="position: fixed; z-index: 99999; inset: 0;">Overlay</p><p style="color: red;">Safe</p>',
        );
        expect(fixedOverlay).not.toContain("position: fixed");
        expect(fixedOverlay).not.toContain("z-index");
        expect(fixedOverlay).toContain("color: red");

        const cleanArticle = sanitizeHtml('<a href="https://example.org" target="_blank">Read</a>');
        expect(cleanArticle).toContain('rel="noopener noreferrer"');
    });

    it("does not grant allow-scripts to reader paginator iframes", () => {
        const paginator = document.createElement("foliate-paginator") as any;
        document.body.appendChild(paginator);
        paginator.open({ dir: "ltr", sections: [{ id: "1" }] });
        const frames = paginator.shadowRoot?.querySelectorAll("iframe") || [];
        for (const frame of frames) {
            const sandbox = frame.getAttribute("sandbox") || "";
            expect(sandbox).not.toContain("allow-scripts");
        }
        paginator.destroy?.();
        paginator.remove();
    });
});
