import { describe, expect, it } from "vitest";
import { decompress as decompressZstd } from "fzstd";
import { initTheoremCoreWasm } from "../src/core/lib/theorem-core";
import {
    wasm_cloud_blinded_blob_hmac,
    wasm_cloud_blinded_entity_hmac,
    wasm_cloud_blinded_object_hmac,
    wasm_cloud_decrypt_blob,
    wasm_cloud_decrypt_delta,
    wasm_cloud_decrypt_object,
    wasm_cloud_encrypt_blob_framed,
    wasm_cloud_encrypt_delta,
    wasm_cloud_encrypt_object,
    wasm_cloud_setup_key,
    wasm_cloud_unlock_key,
    wasm_cloud_zstd_raw_frame,
} from "../src/core/wasm/theorem_core.js";

describe("theorem-core Cloud E2EE WASM bindings", () => {
    it("round-trips key setup, passphrase unlock, recovery phrase unlock, deltas, objects, and framed blobs", async () => {
        const initialized = await initTheoremCoreWasm();
        expect(initialized).toBe(true);

        const uid = "u_wasm_test_1";
        const keyEpoch = 1;
        const passphrase = "correct horse battery staple";

        const setup = JSON.parse(wasm_cloud_setup_key(uid, keyEpoch, passphrase)) as {
            envelope: {
                keyEpoch: number;
                kdfSaltB64: string;
                kdfMemKib: number;
                kdfIters: number;
                kdfLanes: number;
                wrappedDekB64: string;
                keyCheckTagHex: string;
            };
            dekB64: string;
            recoveryWords: string;
        };
        expect(setup.recoveryWords.split(" ")).toHaveLength(24);
        const envelopeJson = JSON.stringify(setup.envelope);

        // Wrong passphrase must reject cleanly
        expect(() => wasm_cloud_unlock_key(envelopeJson, uid, "wrong pass", null)).toThrow();

        // Passphrase & 24-word recovery unlocks produce the exact same DEK
        const fromPass = JSON.parse(wasm_cloud_unlock_key(envelopeJson, uid, passphrase, null)) as {
            dekB64: string;
            keyEpoch: number;
        };
        const fromWords = JSON.parse(
            wasm_cloud_unlock_key(envelopeJson, uid, null, setup.recoveryWords),
        ) as { dekB64: string; keyEpoch: number };
        expect(fromPass.dekB64).toBe(setup.dekB64);
        expect(fromWords.dekB64).toBe(setup.dekB64);

        // Delta envelope round-trip: UTF-8 -> zstd raw frame -> ChaCha20-Poly1305 -> decrypt -> fzstd
        const deltaJson = new TextEncoder().encode(
            JSON.stringify({ entries: { "book:b1": "{\"id\":\"b1\",\"title\":\"Principia\"}" } }),
        );
        const zstdFrame = wasm_cloud_zstd_raw_frame(deltaJson);
        const encryptedDelta = wasm_cloud_encrypt_delta(setup.dekB64, uid, keyEpoch, "web", zstdFrame);
        const decryptedFrame = wasm_cloud_decrypt_delta(setup.dekB64, uid, keyEpoch, "web", encryptedDelta);
        const recoveredDelta = decompressZstd(decryptedFrame);
        expect(new TextDecoder().decode(recoveredDelta)).toBe(new TextDecoder().decode(deltaJson));

        // External object round-trip
        const objBytes = new TextEncoder().encode("{\"id\":\"cov1\"}");
        const objHmac = wasm_cloud_blinded_object_hmac(setup.dekB64, objBytes);
        const objCt = wasm_cloud_encrypt_object(setup.dekB64, uid, keyEpoch, objHmac, objBytes);
        const objPt = wasm_cloud_decrypt_object(setup.dekB64, uid, keyEpoch, objHmac, objCt);
        expect(new TextDecoder().decode(objPt)).toBe("{\"id\":\"cov1\"}");

        // Framed book blob round-trip
        const rawBook = new TextEncoder().encode("EPUB_BINARY_FIXTURE".repeat(120));
        const shaDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", rawBook));
        const blobHmac = wasm_cloud_blinded_blob_hmac(setup.dekB64, shaDigest);
        const encryptedBlob = wasm_cloud_encrypt_blob_framed(setup.dekB64, uid, keyEpoch, blobHmac, rawBook);
        const decryptedBlob = wasm_cloud_decrypt_blob(setup.dekB64, uid, keyEpoch, blobHmac, encryptedBlob);
        expect(new TextDecoder().decode(decryptedBlob)).toBe(new TextDecoder().decode(rawBook));

        // Deterministic entity blinding
        const h1 = wasm_cloud_blinded_entity_hmac(setup.dekB64, "book:b1");
        const h2 = wasm_cloud_blinded_entity_hmac(setup.dekB64, "book:b1");
        expect(h1).toBe(h2);
        expect(h1).toHaveLength(64);
    });
});
