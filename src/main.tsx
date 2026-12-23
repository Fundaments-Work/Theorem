import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./shell";
import { GlobalLoader } from "./ui/loading";
import { initSentry } from "./core/lib/sentry";
import { readStartupDbHealth } from "./core/lib/db-health";
import { suspendPersistence } from "./core/lib/persist-storage";
import { registerReaderCoreRuntime } from "./features/reader/lib/register-core-runtime";
import "./index.css";

registerReaderCoreRuntime();
void initSentry(import.meta.env.VITE_SENTRY_DSN as string | undefined, import.meta.env.MODE);

// Recover automatically once when a new web deployment invalidates old lazy chunk hashes.
const CHUNK_RELOAD_KEY = "theorem_chunk_reload_at";
if (typeof window !== "undefined") {
    window.addEventListener("vite:preloadError", (event) => {
        try {
            const lastReload = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
            if (Date.now() - lastReload > 15_000) {
                sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
                event.preventDefault();
                window.location.reload();
            }
        } catch {
            // Ignore restricted storage contexts.
        }
    });
}

const DatabaseRecovery = lazy(() => import("./shell/DatabaseRecovery"));

const rootElement = document.getElementById("root");
if (!rootElement) {
    throw new Error("Root element not found");
}

const root = createRoot(rootElement);

// A damaged database or a failed migration (found by the startup guard in
// db_backup.rs) gets the recovery screen instead of the app, with store
// writes suspended so nothing is written over it.
void readStartupDbHealth().then((health) => {
    if (health) {
        suspendPersistence();
        root.render(
            <ErrorBoundary>
                <Suspense fallback={null}>
                    <DatabaseRecovery health={health} />
                </Suspense>
            </ErrorBoundary>
        );
        return;
    }
    root.render(
        <ErrorBoundary>
            <App />
            <GlobalLoader />
        </ErrorBoundary>
    );
});
