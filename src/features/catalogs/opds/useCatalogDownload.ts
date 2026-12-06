import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { OpdsService, describeOpdsError } from "../../../core/services/OpdsService";
import { useLibraryStore, useUIStore } from "../../../core/store";
import type { Book, OpdsAcquisition, OpdsCredentials, OpdsEntry } from "../../../core/types";
import { companionAudiobook, formatBytes } from "./opds-ui-utils";

/**
 * "Add to Library" for catalog entries, shared by the Discover and catalog cards and the detail
 * sheet so progress, errors and the success toast read the same everywhere.
 */
export function useCatalogDownload(auth?: OpdsCredentials, originUrl?: string) {
    const setRoute = useUIStore((state) => state.setRoute);
    const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
    const inFlightRef = useRef<Set<string>>(new Set());

    const download = useCallback(
        async (entry: OpdsEntry, options: { includeAudiobook?: boolean } = {}): Promise<boolean> => {
            if (inFlightRef.current.has(entry.id)) return false;
            inFlightRef.current.add(entry.id);
            setBusy((prev) => new Set(prev).add(entry.id));
            const toastId = toast.loading(`Adding "${entry.title}"…`);
            try {
                // Partial entries (downloads one click deeper) are resolved first.
                let full = entry;
                if (entry.primary === undefined && entry.detailHref) {
                    toast.loading("Finding the download…", { id: toastId });
                    full = await OpdsService.loadDetail(entry, auth, originUrl);
                }
                const acquisition = full.primary !== undefined ? full.acquisitions[full.primary] : undefined;
                if (!acquisition) throw new Error("There is no direct download for this book.");
                const imported = await OpdsService.download(acquisition, {
                    auth,
                    originUrl,
                    onProgress: (received, total) => {
                        const label = total ? `${Math.round((received / total) * 100)}% of ${formatBytes(total)}` : formatBytes(received);
                        toast.loading(`Adding "${entry.title}" · ${label}`, { id: toastId });
                    },
                });
                const audioAcq = options.includeAudiobook ? companionAudiobook(full) : undefined;
                if (audioAcq) {
                    toast.loading(`Attaching companion audiobook for "${entry.title}"…`, { id: toastId });
                    const track = await OpdsService.fetchAudiobookTrack(audioAcq, { auth, originUrl });
                    useLibraryStore.getState().attachAudiobook(imported.id, track);
                    toast.success(`"${entry.title}" + companion audiobook added`, {
                        id: toastId,
                        action: { label: "Open Library", onClick: () => setRoute("library") },
                    });
                } else {
                    toast.success(`"${entry.title}" is in your Library`, {
                        id: toastId,
                        action: { label: "Open Library", onClick: () => setRoute("library") },
                    });
                }
                return true;
            } catch (error) {
                toast.error(describeOpdsError(error), { id: toastId });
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
                toast.error(describeOpdsError(error), { id: toastId });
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

