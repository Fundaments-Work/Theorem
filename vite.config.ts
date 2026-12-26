import { defineConfig, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { onRequestGet as proxyGutenberg } from "./functions/api/gutenberg";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8"));
const host = process.env.TAURI_DEV_HOST;
const buildId =
    process.env.CF_PAGES_COMMIT_SHA?.slice(0, 12)
    || `${pkg.version}-${Date.now().toString(36)}`;

// https://vite.dev/config/
export default defineConfig(async () => ({
    plugins: [
        react(),
        tailwindcss(),
        // Match the Pages Function during local web development.
        {
            name: "gutenberg-dev-proxy",
            configureServer(server: ViteDevServer) {
                server.middlewares.use(async (req, res, next) => {
                    if (!req.url) return next();
                    const pathname = req.url.split("?")[0];
                    if (pathname !== "/api/gutenberg") return next();
                    try {
                        const headers = new Headers();
                        for (const [key, value] of Object.entries(req.headers)) {
                            if (typeof value === "string") headers.set(key, value);
                            else if (Array.isArray(value)) headers.set(key, value.join(", "));
                        }
                        const request = new Request(new URL(req.url, "http://localhost:1420"), { headers });
                        const response = await proxyGutenberg({ request });
                        res.statusCode = response.status;
                        response.headers.forEach((value, name) => res.setHeader(name, value));
                        if (response.body) {
                            Readable.fromWeb(response.body as import("node:stream/web").ReadableStream).pipe(res);
                        } else {
                            res.end();
                        }
                    } catch {
                        res.statusCode = 502;
                        res.end("Gutenberg proxy failed");
                    }
                });
            },
        },
        {
            name: "theorem-web-version-manifest",
            generateBundle() {
                this.emitFile({
                    type: "asset",
                    fileName: "version.json",
                    source: JSON.stringify({ version: pkg.version, buildId }),
                });
            },
        },
        // Copy PDF.js assets (cmaps and fonts) from node_modules to build output.
        // Only Adobe-* and Uni* cmaps are shipped: standard Unicode/Adobe tables
        // cover real-world PDFs, the ~100 legacy CJK tables (2.5 MB) are skipped.
        viteStaticCopy({
            targets: [
                {
                    src: [
                        "node_modules/pdfjs-dist/cmaps/Adobe-*.bcmap",
                        "node_modules/pdfjs-dist/cmaps/Uni*.bcmap",
                    ],
                    dest: "pdfjs/cmaps",
                    // v4 keeps the source path under dest unless stripped.
                    rename: { stripBase: true },
                },
                {
                    src: "node_modules/pdfjs-dist/standard_fonts/*",
                    dest: "pdfjs/standard_fonts",
                    rename: { stripBase: true },
                },
                // Image decoders pdf.js 6 loads from `wasmUrl`: openjpeg (JPX),
                // jbig2 (JBIG2 + CCITT fax), qcms (ICC). The *_nowasm_fallback.js
                // files cover runtimes without WebAssembly. quickjs-eval (PDF
                // scripting) is intentionally not shipped: isEvalSupported=false.
                {
                    src: [
                        "node_modules/pdfjs-dist/wasm/openjpeg.wasm",
                        "node_modules/pdfjs-dist/wasm/openjpeg_nowasm_fallback.js",
                        "node_modules/pdfjs-dist/wasm/jbig2.wasm",
                        "node_modules/pdfjs-dist/wasm/jbig2_nowasm_fallback.js",
                        "node_modules/pdfjs-dist/wasm/qcms_bg.wasm",
                        "node_modules/pdfjs-dist/wasm/LICENSE_*",
                    ],
                    dest: "pdfjs/wasm",
                    rename: { stripBase: true },
                },
                {
                    src: "node_modules/pdfjs-dist/iccs/*",
                    dest: "pdfjs/iccs",
                    rename: { stripBase: true },
                },
            ],
        }),
    ],
    // Optimize dependencies for faster dev server startup
    optimizeDeps: {
        exclude: [
            // Foliate-js handles its own imports
            "./src/features/reader/foliate-js/mobi.js",
            "./src/features/reader/foliate-js/fb2.js",
            "./src/features/reader/foliate-js/comic-book.js",
            "./src/features/reader/foliate-js/view.js",
        ],
        include: [
            // Pre-bundle PDF.js for better performance
            "pdfjs-dist",
        ],
    },

    // Build configuration
    build: {
        target: "esnext",
        assetsInlineLimit: 0,
        // Vite 8 uses rolldown — manualChunks must be a function
        rolldownOptions: {
            output: {
                manualChunks(id: string) {
                    // PDF.js is deliberately NOT a manual chunk. Forcing it into one made the
                    // bundler fold Vite's dynamic-import helper into it, so every lazy import in
                    // the app statically depended on (and modulepreloaded) the 430 kB library at
                    // startup. Left to the default splitting it is reached only through the
                    // dynamic imports in pdfjs-runtime and the lazy PDF engine.
                    // React itself is needed by every chunk. Unassigned, its shared jsx-runtime was
                    // folded into whichever vendor chunk came first (the Radix one), making that
                    // chunk a startup dependency.
                    if (/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react-vendor";
                    // Tiny helpers used by everything (isTauri, cn): pin them so no vendor group absorbs
                    // them and becomes a dependency of every chunk.
                    if (/\/src\/core\/lib\/(?:env|utils|keyboard-shortcuts)\.ts$/.test(id) || /\/src\/ui\/(?:Button|IconButton)\.tsx$/.test(id)) return "shared-utils";
                    // Radix-based overlays + their libraries load only when a menu or dialog is used.
                    if (/\/src\/ui\/(?:ContextMenu|Dropdown|Modal|ConfirmDialog|KeyboardShortcutsHelp)\.tsx$/.test(id) || id.includes("@radix-ui") || id.includes("@floating-ui") || id.includes("react-remove-scroll")) return "ui-overlays";
                    // Separate icon library and error reporting to keep main app chunk lean
                    if (id.includes("lucide-react")) return "lucide";
                    if (id.includes("@sentry")) return "sentry";
                    // Virtualizer, toast, and Radix primitives change rarely — own cache entry
                    if (id.includes("@tanstack")) return "tanstack";
                    // sonner (toasts) is needed at startup. Radix/floating-ui are deliberately left to
                    // the default splitting: grouping them put shared helpers in the group and turned
                    // it into a startup dependency.
                    if (id.includes("sonner")) return "sonner";
                },
            },
        },
    },

    // Server configuration
    server: {
        port: 1420,
        strictPort: true,
        host: host || false,
        hmr: host
            ? {
                protocol: "ws",
                host,
                port: 1421,
            }
            : undefined,
        watch: {
            ignored: ["**/src-tauri/**"],
        },
        fs: {
            allow: ["."],
        },
    },

    // Prevent Vite from obscuring rust errors
    clearScreen: false,

    define: {
        __APP_VERSION__: JSON.stringify(pkg.version),
        __DISTRIBUTION_CHANNEL__: JSON.stringify(
            process.env.THEOREM_DIST_CHANNEL === "play" ? "play" : "direct",
        ),
        __BUILD_ID__: JSON.stringify(buildId),
    },
}));
