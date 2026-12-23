import { toast } from "sonner";
import { useLibraryStore } from "../../core/store";
import type { Book, BookAudioTrackFormat } from "../../core/types";

interface AudiobookMetadataPayload {
    format: string;
    duration_sec: number;
    title: string | null;
    author: string | null;
    cover_data_url: string | null;
    chapters: { id: string; title: string; start_sec: number; end_sec: number }[];
}

interface AudiobookFolderMetadataPayload extends AudiobookMetadataPayload {
    parts: {
        file_path: string;
        title: string;
        format: string;
        duration_sec: number;
    }[];
}

async function resolveAudiobookFilePath(selectedPath: string): Promise<string> {
    if (!selectedPath.startsWith("content://")) {
        return selectedPath;
    }
    const { invoke } = await import("@tauri-apps/api/core");
    const materialized = await invoke<{ path: string } | string>(
        "plugin:mobile-folder-scan|materializeContentUri",
        { uri: selectedPath },
    );
    const localTempPath = typeof materialized === "string" ? materialized : materialized?.path;
    if (!localTempPath) {
        throw new Error("Could not copy audiobook from Android document provider.");
    }
    return await invoke<string>("prepare_audiobook_source", { path: localTempPath });
}

export async function attachAudiobookToBook(book: Book) {
    const { showOpenFileDialog } = await import("../../core/lib/dialogs");
    const selected = await showOpenFileDialog({
        title: "Attach Audiobook",
        filters: [{ name: "Audiobook", extensions: ["m4b", "m4a", "mp3", "ogg", "oga", "opus", "flac"] }],
    });
    if (typeof selected !== "string" || !selected) return;
    try {
        const { invoke } = await import("@tauri-apps/api/core");
        const path = await resolveAudiobookFilePath(selected);
        const meta = await invoke<AudiobookMetadataPayload>("extract_audiobook_metadata", { path });
        useLibraryStore.getState().attachAudiobook(book.id, {
            filePath: path,
            format: meta.format as BookAudioTrackFormat,
            durationSec: meta.duration_sec,
            currentPositionSec: 0,
            playbackSpeed: 1,
            chapters: meta.chapters.map((c) => ({
                id: c.id,
                title: c.title,
                startSec: c.start_sec,
                endSec: c.end_sec,
            })),
        });
        toast.success(`Audiobook attached to "${book.title}"`);
    } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
    }
}

export async function attachAudiobookFolderToBook(book: Book) {
    const { showOpenDirectoryDialog } = await import("../../core/lib/dialogs");
    const folderPath = await showOpenDirectoryDialog({
        title: "Attach Audiobook Folder",
    });
    if (typeof folderPath !== "string" || !folderPath) return;
    try {
        const { invoke } = await import("@tauri-apps/api/core");
        const meta = await invoke<AudiobookFolderMetadataPayload>("extract_audiobook_folder_metadata", { path: folderPath });
        if (!meta.parts || meta.parts.length === 0) {
            throw new Error("No audio files found in the selected folder.");
        }
        useLibraryStore.getState().attachAudiobook(book.id, {
            filePath: meta.parts[0].file_path,
            format: meta.format as BookAudioTrackFormat,
            durationSec: meta.duration_sec,
            currentPositionSec: 0,
            playbackSpeed: 1,
            chapters: meta.chapters.map((c) => ({
                id: c.id,
                title: c.title,
                startSec: c.start_sec,
                endSec: c.end_sec,
            })),
            parts: meta.parts.map((part) => ({
                title: part.title,
                url: part.file_path,
                durationSec: part.duration_sec,
            })),
        });
        toast.success(`Attached ${meta.parts.length}-track audiobook to "${book.title}"`);
    } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
    }
}

