import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

const mocks = {
    mkdir: vi.fn(),
    writeFile: vi.fn(),
};
vi.mock("@tauri-apps/plugin-fs", () => ({
    BaseDirectory: { Download: "Download" },
    mkdir: (...args: unknown[]) => mocks.mkdir(...args),
    writeFile: (...args: unknown[]) => mocks.writeFile(...args),
}));
vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => true,
    isTauriMobile: () => false,
}));

import { buildImageFilename, downloadImage } from "../src/core/lib/share";

describe("share image capability", () => {
    it("allows creating Downloads/Theorem itself, not only files inside it", () => {
        // `$DOWNLOAD/Theorem/**` does not match `$DOWNLOAD/Theorem`, so creating
        // the folder was denied and the following write failed with ENOENT.
        const capability = JSON.parse(
            readFileSync(resolve("src-tauri/capabilities/default.json"), "utf-8"),
        ) as { permissions: Array<string | { identifier: string; allow?: Array<{ path: string }> }> };
        const mkdir = capability.permissions.find(
            (p) => typeof p !== "string" && p.identifier === "fs:allow-mkdir",
        );
        const paths = typeof mkdir === "string" || !mkdir ? [] : (mkdir.allow ?? []).map((a) => a.path);
        expect(paths).toContain("$DOWNLOAD/Theorem");
        expect(paths).toContain("$DOWNLOAD/Theorem/**");
    });
});

describe("downloadImage on desktop", () => {
    beforeEach(() => {
        mocks.mkdir.mockReset();
        mocks.writeFile.mockReset();
    });

    it("creates Downloads/Theorem before writing the shared image", async () => {
        mocks.mkdir.mockResolvedValue(undefined);
        mocks.writeFile.mockResolvedValue(undefined);
        const filename = buildImageFilename("Greenlights");
        expect(filename).toBe("Highlight - Greenlights.png");

        const result = await downloadImage(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), filename);
        expect(result).toEqual({ ok: true });
        expect(mocks.mkdir).toHaveBeenCalledWith("Theorem", { baseDir: "Download", recursive: true });
        expect(mocks.writeFile).toHaveBeenCalledWith(
            "Theorem/Highlight - Greenlights.png",
            new Uint8Array([1, 2, 3]),
            { baseDir: "Download" },
        );
    });

    it("reports a folder-creation failure instead of masking it", async () => {
        mocks.mkdir.mockRejectedValue(new Error("forbidden path: /home/user/Downloads/Theorem"));
        const result = await downloadImage(new Blob(["x"]), "Highlight - Greenlights.png");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toContain("forbidden path");
        expect(mocks.writeFile).not.toHaveBeenCalled();
    });
});
