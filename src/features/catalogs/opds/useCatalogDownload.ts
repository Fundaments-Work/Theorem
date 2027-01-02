import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { isSafeImageUrl, isSafeWebUrl } from "../../../core/lib/url-safety";
import { openExternalUrl } from "../../../core/lib/open-external-url";
import { OpdsError, OpdsService, describeOpdsError } from "../../../core/services/OpdsService";
import { useLibraryStore, useUIStore } from "../../../core/store";
import type { Book, OpdsAcquisition, OpdsCredentials, OpdsEntry } from "../../../core/types";
import { companionAudiobook, entryAuthor, findMatchingLibraryBook, isAudiobookAcquisition } from "./opds-ui-utils";

function safeInteractiveBrowserUrl(candidate?: string, fallback?: string): string | undefined {
    for (const raw of [candidate, fallback]) {
        if (!raw || !isSafeWebUrl(raw)) continue;
        try {
            const parsed = new URL(raw);
            parsed.username = "";
            parsed.password = "";
            return parsed.toString();
        } catch {
            // Try next candidate.
        }
    }
    return undefined;
}
function reportCatalogDownloadError(
    error: unknown,
    toastId: string | number,
    fallbackUrl?: string,
): void {
    if (error instanceof OpdsError && error.kind === "interactiveRequired") {
        const browserUrl = safeInteractiveBrowserUrl(error.url, fallbackUrl);
        if (browserUrl) {
            toast.error(describeOpdsError(error), {
                id: toastId,
                action: {
                    label: "Open in Browser",
                    onClick: () => {
                        void openExternalUrl(browserUrl).catch(() => {
                            toast.error("Could not open the website.");
                        });
                    },
                },
            });
            return;
        }
    }
    toast.error(describeOpdsError(error), { id: toastId });
}

/**
 * "Add to Library" for catalog entries, shared by the Discover and catalog cards and the detail
 * sheet so progress, errors and the success toast read the same everywhere.
 */
export function useCatalogDownload(auth?: OpdsCredentials, originUrl?: string) {
    const setRoute = useUIStore((state) => state.setRoute);
    const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
    const inFlightRef = useRef<Set<string>>(new Set());

    const download = useCallback(
        async (
            entry: OpdsEntry,
            options: { includeAudiobook?: boolean; preferListen?: boolean } = {},
        ): Promise<boolean> => {
            if (inFlightRef.current.has(entry.id)) return false;
            inFlightRef.current.add(entry.id);
            setBusy((prev) => new Set(prev).add(entry.id));
            const openBookInReader = (bookId: string, listen: boolean) => {
                if (listen) useUIStore.getState().setPendingReaderListen(true);
                setRoute("reader", bookId);
            };
            const wantListen = Boolean(options.preferListen);
            const toastId = toast.loading(`Adding "${entry.title}"…`);
            let interactiveFallbackUrl = entry.webUrl;
            try {
                // Partial entries (downloads one click deeper) are resolved first.
                let full = entry;
                if (entry.primary === undefined && entry.detailHref) {
                    toast.loading("Finding the download…", { id: toastId });
                    full = await OpdsService.loadDetail(entry, auth, originUrl);
                }
                interactiveFallbackUrl = full.webUrl ?? entry.webUrl;
                const wantAudiobook = options.includeAudiobook !== false;
                const primaryAcq = full.primary !== undefined ? full.acquisitions[full.primary] : undefined;
                const audioAcq = companionAudiobook(full);
                const storeState = useLibraryStore.getState();
                const matches = findMatchingLibraryBook(storeState.books, full.title, full.authors);

                if (!primaryAcq && audioAcq && isAudiobookAcquisition(audioAcq)) {
                    if (matches.ebook && !matches.ebook.audioTrack) {
                        toast.loading(`Attaching audiobook to "${matches.ebook.title}"…`, { id: toastId });
                        const track = await OpdsService.fetchAudiobookTrack(audioAcq, { auth, originUrl });
                        storeState.attachAudiobook(matches.ebook.id, track);
                        toast.success(`Audiobook attached to "${matches.ebook.title}"`, {
                            id: toastId,
                            action: {
                                label: wantListen ? "Open Audiobook" : "Open Library",
                                onClick: () => wantListen ? openBookInReader(matches.ebook!.id, true) : setRoute("library"),
                            },
                        });
                        return true;
                    }
                    toast.loading(`Adding audiobook "${entry.title}"…`, { id: toastId });
                    const track = await OpdsService.fetchAudiobookTrack(audioAcq, { auth, originUrl });
                    const rawCover = full.cover || full.thumbnail;
                    const coverPath = rawCover && isSafeImageUrl(rawCover) ? rawCover : undefined;
                    const author = entryAuthor(full) || "Unknown Author";
                    const audiobookItem: Book = {
                        id: crypto.randomUUID(),
                        title: full.title,
                        author,
                        filePath: track.filePath,
                        format: "audiobook",
                        coverPath,
                        coverExtractionDone: Boolean(coverPath),
                        description: full.summary,
                        publisher: full.publisher,
                        publishedDate: full.published,
                        language: full.language,
                        fileSize: 0,
                        addedAt: new Date(),
                        progress: 0,
                        readingTime: 0,
                        tags: (full.categories ?? []).slice(0, 8),
                        isFavorite: false,
                        audioTrack: track,
                    };
                    storeState.addBook(audiobookItem);
                    toast.success(`"${entry.title}" audiobook added to Library`, {
                        id: toastId,
                        action: {
                            label: wantListen ? "Listen Now" : "Open Library",
                            onClick: () => wantListen ? openBookInReader(audiobookItem.id, true) : setRoute("library"),
                        },
                    });
                    return true;
                }
                const acquisition = primaryAcq;
                if (!acquisition) throw new Error("There is no direct download for this book.");
                if (matches.ebook && wantAudiobook && audioAcq && !matches.ebook.audioTrack) {
                    toast.loading(`Attaching audiobook to "${matches.ebook.title}"…`, { id: toastId });
                    const track = await OpdsService.fetchAudiobookTrack(audioAcq, { auth, originUrl });
                    storeState.attachAudiobook(matches.ebook.id, track);
                    toast.success(`Audiobook attached to "${matches.ebook.title}"`, {
                        id: toastId,
                        action: {
                            label: wantListen ? "Open Audiobook" : "Open Library",
                            onClick: () => wantListen ? openBookInReader(matches.ebook!.id, true) : setRoute("library"),
                        },
                    });
                    return true;
                }
                if (matches.ebook && wantListen && (!audioAcq || matches.ebook.audioTrack)) {
                    toast.success(`"${matches.ebook.title}" is ready to listen`, {
                        id: toastId,
                        action: { label: "Open Audiobook", onClick: () => openBookInReader(matches.ebook!.id, true) },
                    });
                    return true;
                }
                const { formatBytes } = await import("./opds-ui-utils");
                const imported = await OpdsService.download(acquisition, {
                    auth,
                    originUrl,
                    onProgress: (received, total) => {
                        const label = total ? `${Math.round((received / total) * 100)}% of ${formatBytes(total)}` : formatBytes(received);
                        toast.loading(`Adding "${entry.title}" · ${label}`, { id: toastId });
                    },
                });
                const catalogAuthor = entryAuthor(full);
                const rawCover = full.cover || full.thumbnail;
                const safeCover = rawCover && isSafeImageUrl(rawCover) ? rawCover : undefined;
                if (imported?.id) {
                    const backfill: Partial<Book> = {};
                    if ((!imported.author || imported.author === "Unknown Author") && catalogAuthor) {
                        backfill.author = catalogAuthor;
                    }
                    if (!imported.coverPath && safeCover) {
                        backfill.coverPath = safeCover;
                    }
                    if (!imported.description && full.summary) {
                        backfill.description = full.summary;
                    }
                    if (!imported.language && full.language) {
                        backfill.language = full.language;
                    }
                    if (Object.keys(backfill).length > 0) {
                        useLibraryStore.getState().updateBook(imported.id, backfill);
                    }
                }
                const existingAudioTrack = matches.audiobook?.audioTrack;
                if (imported?.id && existingAudioTrack) {
                    useLibraryStore.getState().attachAudiobook(imported.id, existingAudioTrack);
                    useLibraryStore.getState().removeBook?.(matches.audiobook!.id);
                    toast.success(`"${entry.title}" added and linked to your audiobook`, {
                        id: toastId,
                        action: {
                            label: wantListen ? "Listen Now" : "Open Library",
                            onClick: () => wantListen ? openBookInReader(imported.id, true) : setRoute("library"),
                        },
                    });
                } else {
                    const companionAcq = imported?.id && wantAudiobook ? audioAcq : undefined;
                    if (companionAcq && imported?.id) {
                        toast.loading(`Attaching companion audiobook for "${entry.title}"…`, { id: toastId });
                        const track = await OpdsService.fetchAudiobookTrack(companionAcq, { auth, originUrl });
                        useLibraryStore.getState().attachAudiobook(imported.id, track);
                        toast.success(`"${entry.title}" + audiobook added`, {
                            id: toastId,
                            action: {
                                label: wantListen ? "Listen Now" : "Open Library",
                                onClick: () => wantListen ? openBookInReader(imported.id, true) : setRoute("library"),
                            },
                        });
                    } else {
                        toast.success(`"${entry.title}" is in your Library`, {
                            id: toastId,
                            action: { label: "Open Library", onClick: () => setRoute("library") },
                        });
                    }
                }
                return true;
            } catch (error) {
                reportCatalogDownloadError(error, toastId, interactiveFallbackUrl);
                return false;
            } finally {
                inFlightRef.current.delete(entry.id);
                setBusy((prev) => {
                    const next = new Set(prev);
                    next.delete(entry.id);
                    return next;
                });
            }
        },
        [auth, originUrl, setRoute],
    );

    const attachCompanion = useCallback(
        async (book: Book, acquisition: OpdsAcquisition, lockId: string): Promise<boolean> => {
            if (inFlightRef.current.has(lockId)) return false;
            inFlightRef.current.add(lockId);
            setBusy((prev) => new Set(prev).add(lockId));
            const toastId = toast.loading(`Attaching companion audiobook for "${book.title}"…`);
            try {
                const track = await OpdsService.fetchAudiobookTrack(acquisition, { auth, originUrl });
                useLibraryStore.getState().attachAudiobook(book.id, track);
                toast.success(`Audiobook attached to "${book.title}"`, { id: toastId });
                return true;
            } catch (error) {
                reportCatalogDownloadError(error, toastId);
                return false;
            } finally {
                inFlightRef.current.delete(lockId);
                setBusy((prev) => {
                    const next = new Set(prev);
                    next.delete(lockId);
                    return next;
                });
            }
        },
        [auth, originUrl],
    );

    return { download, attachCompanion, isBusy: (id: string) => busy.has(id) };
}

