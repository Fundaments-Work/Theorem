import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

let mockIsTauri = false;
let mockIsMobile = false;

vi.mock("../src/core/lib/env", () => ({
    isTauri: () => mockIsTauri,
    isMobile: () => mockIsMobile,
}));

vi.mock("../src/core/lib/storage", () => ({
    saveBookData: vi.fn(async (id: string) => `idb://${id}`),
    getBookData: vi.fn(async () => null),
    saveCoverDataUrl: vi.fn(async (id: string) => `cover://${id}`),
}));

vi.mock("../src/core/lib/native-book-import", () => ({
    importNativeBookFile: vi.fn(async (id: string) => ({
        storagePath: `/tmp/${id}.epub`,
        contentHash: "struct-content-hash-only",
        blobHash: undefined,
        format: "epub",
    })),
}));

describe("import blobHash separation", () => {
    beforeEach(() => {
        vi.resetModules();
        mockIsTauri = false;
        mockIsMobile = false;
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("records full raw SHA-256 blobHash in browser mode", async () => {
        const bytes = new Uint8Array(128 * 1024);
        for (let i = 0; i < bytes.length; i += 1) {
            bytes[i] = (i * 31) & 0xff;
        }
        const file = new File([bytes], "sample.epub", { type: "application/epub+zip" });
        const { createBookEntryFromFile } = await import("../src/core/lib/import");

        const book = await createBookEntryFromFile(file);
        expect(book).not.toBeNull();
        const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
        expect(book!.blobHash).toBe(expectedSha256);
    });

    it("leaves blobHash undefined on Tauri import when native result omits blobHash", async () => {
        mockIsTauri = true;
        const bytes = new Uint8Array([80, 75, 3, 4]);
        const file = new File([bytes], "native.epub", { type: "application/epub+zip" });
        const { createBookEntryFromFile } = await import("../src/core/lib/import");

        const book = await createBookEntryFromFile(file);
        expect(book).not.toBeNull();
        expect(book!.contentHash).toBe("struct-content-hash-only");
        expect(book!.blobHash).toBeUndefined();
    });
});
