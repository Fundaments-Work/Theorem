import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("../src/core/lib/env", () => ({
    isTauri: () => true,
}));

import {
    downloadBookFile,
    probePairedDevice,
    respondPairingRequest,
    submitPairingCode,
} from "../src/core/lib/device-sync";

describe("device-sync IPC parameter keys", () => {
    beforeEach(() => {
        invokeMock.mockReset().mockResolvedValue({});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("submitPairingCode sends qrJson to match Rust submit_pairing_code(qr_json) (#221)", async () => {
        const qrPayload = '{"nodeId":"abc","secret":"xyz"}';
        await submitPairingCode(qrPayload);
        expect(invokeMock).toHaveBeenCalledWith("submit_pairing_code", { qrJson: qrPayload });
    });

    it("uses matching camelCase keys for respond, probe, and book transfer commands", async () => {
        await respondPairingRequest("req-1", true);
        expect(invokeMock).toHaveBeenCalledWith("respond_pairing_request", { requestId: "req-1", accept: true });

        await probePairedDevice("peer-9");
        expect(invokeMock).toHaveBeenCalledWith("sync_probe_device", { peerDeviceId: "peer-9" });

        await downloadBookFile("peer-9", "book-42");
        expect(invokeMock).toHaveBeenCalledWith("download_book_file", { peerDeviceId: "peer-9", bookId: "book-42" });
    });
});
