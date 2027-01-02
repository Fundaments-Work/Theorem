//! WASM bindings exported to JavaScript/WebAssembly via wasm-bindgen.

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_markdown_to_html(markdown: &str) -> String {
    crate::markdown::markdown_to_html(markdown)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_fuzzy_rank(candidates_json: &str, query: &str) -> Result<String, JsValue> {
    let candidates: Vec<crate::fuzzy::FuzzyCandidate> = serde_json::from_str(candidates_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid candidates JSON: {e}")))?;
    let results = crate::fuzzy::rank_candidates(&candidates, query);
    serde_json::to_string(&results)
        .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_normalize_speech_text(text: &str, lang: Option<String>) -> String {
    let language = lang.as_deref().unwrap_or("en");
    crate::text_normalizer::normalize_speech_text(text, language)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_number_to_words(n: u64) -> String {
    crate::text_normalizer::number_to_words(n)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_ordinal_to_words(n: u64) -> String {
    crate::text_normalizer::ordinal_to_words(n)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_year_to_words(year: u32) -> Option<String> {
    crate::text_normalizer::year_to_words(year)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_safe_vault_filename(title: &str) -> String {
    crate::vault::safe_vault_filename(title)
}

/// Parse an OPDS document fetched by the browser. Returns the `Outcome` as JSON, the same shape
/// the desktop app gets from its native loader, so the UI has one code path.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_opds_parse(body: &[u8], content_type: &str, base_url: &str) -> Result<String, JsValue> {
    let outcome = crate::opds::parse_catalog(body, content_type, base_url);
    serde_json::to_string(&outcome)
        .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

/// Expand an OPDS/OpenSearch search URL template with a query.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_opds_expand_search(template: &str, query: &str) -> String {
    crate::opds::search::expand(template, query)
}

/// Evaluate reading goals and merge progress using the same rules on every platform.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_reading_rhythm(request_json: &str) -> Result<String, JsValue> {
    let request = serde_json::from_str(request_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid rhythm request: {e}")))?;
    let result = crate::reading_rhythm::evaluate(request)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    serde_json::to_string(&result).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(target_arch = "wasm32")]
mod cloud_wasm {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use serde::{Deserialize, Serialize};
    use theorem_sync_core::cloud_crypto;
    use wasm_bindgen::prelude::*;

    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct KeyEnvelopeWire {
        pub key_epoch: u32,
        pub kdf_salt_b64: String,
        pub kdf_mem_kib: u32,
        pub kdf_iters: u32,
        pub kdf_lanes: u32,
        pub wrapped_dek_b64: String,
        pub key_check_tag_hex: String,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct KeySetupWire {
        envelope: KeyEnvelopeWire,
        dek_b64: String,
        recovery_words: String,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct KeyUnlockWire {
        dek_b64: String,
        key_epoch: u32,
    }

    fn decode_dek(dek_b64: &str) -> Result<[u8; 32], JsValue> {
        let raw = URL_SAFE_NO_PAD
            .decode(dek_b64.trim())
            .map_err(|_| JsValue::from_str("Invalid DEK encoding"))?;
        raw.try_into()
            .map_err(|_| JsValue::from_str("Invalid DEK byte length"))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_setup_key(
        uid: &str,
        key_epoch: u32,
        passphrase: &str,
    ) -> Result<String, JsValue> {
        if passphrase.trim().len() < 8 {
            return Err(JsValue::from_str(
                "Sync passphrase must be at least 8 characters",
            ));
        }
        let dek = cloud_crypto::generate_dek();
        let salt = cloud_crypto::generate_salt();
        let kek = cloud_crypto::derive_kek(
            passphrase,
            &salt,
            cloud_crypto::DEFAULT_KDF_MEM_KIB,
            cloud_crypto::DEFAULT_KDF_ITERS,
            cloud_crypto::DEFAULT_KDF_LANES,
        )
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let wrapped = cloud_crypto::wrap_dek(&dek, &kek, uid, key_epoch)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let check_tag = cloud_crypto::compute_key_check_tag(&subkeys.key_check_key, uid, key_epoch)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let recovery_words = cloud_crypto::dek_to_recovery_words(&dek)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;

        let out = KeySetupWire {
            envelope: KeyEnvelopeWire {
                key_epoch,
                kdf_salt_b64: URL_SAFE_NO_PAD.encode(salt),
                kdf_mem_kib: cloud_crypto::DEFAULT_KDF_MEM_KIB,
                kdf_iters: cloud_crypto::DEFAULT_KDF_ITERS,
                kdf_lanes: cloud_crypto::DEFAULT_KDF_LANES,
                wrapped_dek_b64: wrapped,
                key_check_tag_hex: check_tag,
            },
            dek_b64: URL_SAFE_NO_PAD.encode(*dek),
            recovery_words,
        };
        serde_json::to_string(&out).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_unlock_key(
        envelope_json: &str,
        uid: &str,
        passphrase: Option<String>,
        recovery_words: Option<String>,
    ) -> Result<String, JsValue> {
        let env: KeyEnvelopeWire = serde_json::from_str(envelope_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid key envelope: {e}")))?;
        let dek = if let Some(words) = recovery_words.as_deref().filter(|s| !s.trim().is_empty()) {
            cloud_crypto::recovery_words_to_dek(words)
                .map_err(|_| JsValue::from_str("Invalid 24-word recovery phrase"))?
        } else if let Some(pass) = passphrase.as_deref().filter(|s| !s.is_empty()) {
            let salt = URL_SAFE_NO_PAD
                .decode(env.kdf_salt_b64.trim())
                .map_err(|_| JsValue::from_str("Invalid key salt encoding"))?;
            let kek = cloud_crypto::derive_kek(
                pass,
                &salt,
                env.kdf_mem_kib,
                env.kdf_iters,
                env.kdf_lanes,
            )
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
            cloud_crypto::unwrap_dek(&env.wrapped_dek_b64, &kek, uid, env.key_epoch)
                .map_err(|_| JsValue::from_str("Wrong sync passphrase"))?
        } else {
            return Err(JsValue::from_str(
                "Enter your sync passphrase or 24-word recovery phrase",
            ));
        };

        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let tag = cloud_crypto::compute_key_check_tag(&subkeys.key_check_key, uid, env.key_epoch)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let tag_ok = tag.len() == env.key_check_tag_hex.len()
            && tag
                .as_bytes()
                .iter()
                .zip(env.key_check_tag_hex.as_bytes())
                .fold(0_u8, |acc, (a, b)| acc | (a ^ b))
                == 0;
        if !tag_ok {
            return Err(JsValue::from_str(
                "Wrong sync passphrase or recovery phrase",
            ));
        }

        let out = KeyUnlockWire {
            dek_b64: URL_SAFE_NO_PAD.encode(*dek),
            key_epoch: env.key_epoch,
        };
        serde_json::to_string(&out).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_decrypt_checkpoint(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::decrypt_checkpoint_payload(&subkeys.batch_key, uid, key_epoch, ciphertext)
            .map_err(|_| JsValue::from_str("Failed to decrypt checkpoint"))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_decrypt_delta(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        device_id: &str,
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::decrypt_delta_payload(
            &subkeys.batch_key,
            uid,
            key_epoch,
            device_id,
            ciphertext,
        )
        .map_err(|_| JsValue::from_str("Failed to decrypt delta batch"))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_encrypt_delta(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        device_id: &str,
        compressed_payload: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::encrypt_delta_payload(
            &subkeys.batch_key,
            uid,
            key_epoch,
            device_id,
            compressed_payload,
        )
        .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_decrypt_object(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        obj_hmac: &str,
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::decrypt_external_object(
            &subkeys.batch_key,
            uid,
            key_epoch,
            obj_hmac,
            ciphertext,
        )
        .map_err(|_| JsValue::from_str("Failed to decrypt external object"))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_decrypt_blob(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        blob_hmac: &str,
        encrypted: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        if encrypted.is_empty() {
            return Err(JsValue::from_str("Empty encrypted book blob"));
        }
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let mut plain = Vec::new();
        let mut cursor = 0usize;
        let mut chunk_idx = 0_u64;
        while cursor < encrypted.len() {
            if cursor + 4 > encrypted.len() {
                return Err(JsValue::from_str("Truncated encrypted blob chunk header"));
            }
            let len = u32::from_le_bytes(
                encrypted[cursor..cursor + 4]
                    .try_into()
                    .map_err(|_| JsValue::from_str("Invalid chunk header"))?,
            ) as usize;
            cursor += 4;
            if cursor + len > encrypted.len() {
                return Err(JsValue::from_str("Truncated encrypted blob chunk body"));
            }
            let is_final = cursor + len == encrypted.len();
            let dec = cloud_crypto::decrypt_blob_chunk(
                &subkeys.blob_key,
                uid,
                key_epoch,
                blob_hmac,
                chunk_idx,
                is_final,
                &encrypted[cursor..cursor + len],
            )
            .map_err(|_| JsValue::from_str("Failed to decrypt book blob chunk"))?;
            plain.extend_from_slice(&dec);
            cursor += len;
            chunk_idx += 1;
        }
        Ok(plain)
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_blinded_entity_hmac(
        dek_b64: &str,
        entity_key: &str,
    ) -> Result<String, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::blinded_entity_hmac(&subkeys.index_key, entity_key)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_blinded_object_hmac(
        dek_b64: &str,
        plaintext: &[u8],
    ) -> Result<String, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::blinded_object_hmac(&subkeys.index_key, plaintext)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_encrypt_object(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        obj_hmac: &str,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::encrypt_external_object(
            &subkeys.batch_key,
            uid,
            key_epoch,
            obj_hmac,
            plaintext,
        )
        .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_blinded_blob_hmac(
        dek_b64: &str,
        file_sha256: &[u8],
    ) -> Result<String, JsValue> {
        let sha: [u8; 32] = file_sha256
            .try_into()
            .map_err(|_| JsValue::from_str("SHA-256 digest must be 32 bytes"))?;
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::blinded_blob_hmac(&subkeys.index_key, &sha)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_encrypt_blob_chunk(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        blob_hmac: &str,
        chunk_index: u64,
        is_final: bool,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        cloud_crypto::encrypt_blob_chunk(
            &subkeys.blob_key,
            uid,
            key_epoch,
            blob_hmac,
            chunk_index,
            is_final,
            plaintext,
        )
        .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen]
    pub fn wasm_cloud_encrypt_blob_framed(
        dek_b64: &str,
        uid: &str,
        key_epoch: u32,
        blob_hmac: &str,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let dek = decode_dek(dek_b64)?;
        let subkeys =
            cloud_crypto::derive_subkeys(&dek).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let chunk_size = cloud_crypto::DEFAULT_BLOB_CHUNK_BYTES;
        let mut framed = Vec::with_capacity(plaintext.len() + 64);
        if plaintext.is_empty() {
            let ct = cloud_crypto::encrypt_blob_chunk(
                &subkeys.blob_key,
                uid,
                key_epoch,
                blob_hmac,
                0,
                true,
                &[],
            )
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
            let len = u32::try_from(ct.len()).map_err(|_| JsValue::from_str("Chunk overflow"))?;
            framed.extend_from_slice(&len.to_le_bytes());
            framed.extend_from_slice(&ct);
            return Ok(framed);
        }
        let mut offset = 0usize;
        let mut chunk_idx = 0_u64;
        while offset < plaintext.len() {
            let end = (offset + chunk_size).min(plaintext.len());
            let is_final = end == plaintext.len();
            let ct = cloud_crypto::encrypt_blob_chunk(
                &subkeys.blob_key,
                uid,
                key_epoch,
                blob_hmac,
                chunk_idx,
                is_final,
                &plaintext[offset..end],
            )
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
            let len = u32::try_from(ct.len()).map_err(|_| JsValue::from_str("Chunk overflow"))?;
            framed.extend_from_slice(&len.to_le_bytes());
            framed.extend_from_slice(&ct);
            offset = end;
            chunk_idx += 1;
        }
        Ok(framed)
    }

    /// Packs arbitrary plaintext into a valid RFC 8878 Zstd frame using uncompressed blocks.
    /// Accepted by both `zstd::Decoder` on native clients and `fzstd` on web clients.
    #[wasm_bindgen]
    pub fn wasm_cloud_zstd_raw_frame(input: &[u8]) -> Vec<u8> {
        const MAX_BLOCK: usize = 128 * 1024;
        let mut out = Vec::with_capacity(input.len() + 16);
        out.extend_from_slice(&[0x28, 0xB5, 0x2F, 0xFD]); // Zstd magic LE
        out.push(0xA0); // Single_Segment=1, FCS_Field_Size=2 (4-byte LE exact length)
        let total = u32::try_from(input.len()).unwrap_or(u32::MAX);
        out.extend_from_slice(&total.to_le_bytes());

        if input.is_empty() {
            // Single final empty raw block: Last_Block=1, Block_Type=0, Size=0 -> [0x01, 0x00, 0x00]
            out.extend_from_slice(&[0x01, 0x00, 0x00]);
            return out;
        }
        let mut offset = 0;
        while offset < input.len() {
            let end = (offset + MAX_BLOCK).min(input.len());
            let chunk = &input[offset..end];
            let is_last = end == input.len();
            let header = ((chunk.len() as u32) << 3) | u32::from(is_last);
            out.push((header & 0xff) as u8);
            out.push(((header >> 8) & 0xff) as u8);
            out.push(((header >> 16) & 0xff) as u8);
            out.extend_from_slice(chunk);
            offset = end;
        }
        out
    }
}
