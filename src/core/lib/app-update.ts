// Update-channel helpers (#106).
//
// Release convention: only X.Y.0 versions are stable; X.Y.Z with Z > 0 are
// beta / pre-releases. The Tauri updater's latest.json feed tracks the stable
// channel, so pre-release users need an explicit GitHub Releases lookup.

export interface GitHubRelease {
    tag_name: string;
    name?: string | null;
    body?: string | null;
    prerelease: boolean;
    draft: boolean;
    html_url: string;
}

export function parseSemver(version: string): [number, number, number] | null {
    const cleaned = version.trim().replace(/^[vV=]/, "");
    const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    if (!pa && !pb) return 0;
    if (!pa) return -1;
    if (!pb) return 1;
    for (let i = 0; i < 3; i++) {
        if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
}

// Repo convention: patch > 0 means beta / pre-release.
export function isPrereleaseVersion(version: string): boolean {
    const parsed = parseSemver(version);
    return parsed !== null && parsed[2] > 0;
}

function releaseVersion(release: GitHubRelease): string | null {
    const raw = release.tag_name || release.name || "";
    return parseSemver(raw) ? raw : null;
}

// Newest applicable release newer than `currentVersion`. Pre-releases are
// only considered when the running build is itself a pre-release.
export function findLatestApplicableRelease(
    releases: GitHubRelease[],
    currentVersion: string,
): GitHubRelease | null {
    const allowPrerelease = isPrereleaseVersion(currentVersion);
    let best: GitHubRelease | null = null;
    for (const release of releases) {
        if (release.draft) continue;
        if (release.prerelease && !allowPrerelease) continue;
        const version = releaseVersion(release);
        if (!version) continue;
        if (compareSemver(version, currentVersion) <= 0) continue;
        if (!best || compareSemver(version, releaseVersion(best) || "") > 0) {
            best = release;
        }
    }
    return best;
}

const RELEASES_API_URL =
    "https://api.github.com/repos/fundaments-work/Theorem/releases?per_page=20";

export async function fetchLatestApplicableRelease(
    currentVersion: string,
    timeoutMs = 15000,
): Promise<GitHubRelease | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(RELEASES_API_URL, {
            signal: controller.signal,
            headers: { Accept: "application/vnd.github+json" },
        });
        if (!response.ok) return null;
        const releases = (await response.json()) as GitHubRelease[];
        if (!Array.isArray(releases)) return null;
        return findLatestApplicableRelease(releases, currentVersion);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

let desktopStartupCheckRan = false;

export async function relaunchDesktopApp(): Promise<boolean> {
    try {
        const [{ invoke }, { flushAllPersistence }] = await Promise.all([
            import("@tauri-apps/api/core"),
            import("./persist-storage"),
        ]);
        await flushAllPersistence();
        await invoke("app_restart");
        return true;
    } catch {
        return false;
    }
}

export async function checkDesktopUpdateOnStartup(): Promise<void> {
    if (desktopStartupCheckRan) return;
    desktopStartupCheckRan = true;

    try {
        const { invoke } = await import("@tauri-apps/api/core");
        const buildInfo = await invoke<{ flatpak?: boolean }>("app_build_info").catch(() => null);
        if (buildInfo?.flatpak) return;

        const [{ check }, { toast }] = await Promise.all([
            import("@tauri-apps/plugin-updater"),
            import("sonner"),
        ]);
        const update = await check();
        if (update) {
            toast(`Theorem v${update.version} is available`, {
                duration: 15_000,
                action: {
                    label: "Update & Restart",
                    onClick: () => {
                        const toastId = toast.loading(`Downloading Theorem v${update.version}…`);
                        void update.downloadAndInstall(() => {})
                            .then(async () => {
                                toast.success(`Updated to v${update.version}`, { id: toastId });
                                const restarted = await relaunchDesktopApp();
                                if (!restarted) {
                                    toast.info("Restart Theorem to finish applying the update.");
                                }
                            })
                            .catch((err) => {
                                toast.error(`Update failed: ${err instanceof Error ? err.message : String(err)}`, {
                                    id: toastId,
                                });
                            });
                    },
                },
            });
            return;
        }

        const currentVer = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "";
        if (currentVer && isPrereleaseVersion(currentVer)) {
            const beta = await fetchLatestApplicableRelease(currentVer);
            if (beta) {
                const version = beta.tag_name.replace(/^[vV]/, "");
                const { openExternalUrl } = await import("./open-external-url");
                toast(`Theorem v${version} (beta) is available`, {
                    duration: 12_000,
                    action: {
                        label: "View Release",
                        onClick: () => {
                            void openExternalUrl(beta.html_url);
                        },
                    },
                });
            }
        }
    } catch {
        // Silent background check: offline / rate-limited checks must never disturb reading.
    }
}

const WEB_UPDATE_CHECK_MIN_INTERVAL_MS = 5 * 60 * 1000;

export function startWebUpdatePolling(): () => void {
    if (typeof window === "undefined" || typeof document === "undefined" || import.meta.env.DEV) {
        return () => {};
    }
    const localBuildId = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "";
    if (!localBuildId) return () => {};

    let lastCheckedAt = 0;
    let promptedBuildId: string | null = null;
    let stopped = false;

    const checkWebVersion = async () => {
        if (stopped || document.visibilityState === "hidden") return;
        const now = Date.now();
        if (now - lastCheckedAt < WEB_UPDATE_CHECK_MIN_INTERVAL_MS) return;
        lastCheckedAt = now;
        try {
            const res = await fetch("/version.json", { cache: "no-store" });
            if (!res.ok) return;
            const data = (await res.json()) as { buildId?: string; version?: string };
            if (!data?.buildId || data.buildId === localBuildId || promptedBuildId === data.buildId) {
                return;
            }
            promptedBuildId = data.buildId;
            const { toast } = await import("sonner");
            if (stopped) return;
            toast("A new version of Theorem Web is ready", {
                duration: 20_000,
                action: {
                    label: "Reload",
                    onClick: () => window.location.reload(),
                },
            });
        } catch {
            // Offline or cached dev session: fail quietly.
        }
    };

    const onVisibility = () => {
        if (document.visibilityState === "visible") {
            void checkWebVersion();
        }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void checkWebVersion();
    return () => {
        stopped = true;
        document.removeEventListener("visibilitychange", onVisibility);
    };
}
