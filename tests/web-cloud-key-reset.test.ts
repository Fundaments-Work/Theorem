import { describe, expect, it } from "vitest";
import { syncStateForKey } from "../src/core/lib/web-cloud-sync";

const saved = { keyEpoch: 1, lastCloudSeq: 42, lastCloudSyncAt: "2026-01-01", markers: { "book:a": "m" } };

describe("the browser's cloud position after a key reset", () => {
    it("is kept for the same key", () => {
        expect(syncStateForKey(saved, 1)).toEqual(saved);
    });

    it("starts over for a new key, so everything is pulled and offered again", () => {
        expect(syncStateForKey(saved, 2)).toMatchObject({ keyEpoch: 2, lastCloudSeq: 0, markers: {} });
    });
});
