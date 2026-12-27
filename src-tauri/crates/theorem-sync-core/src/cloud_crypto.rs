//! Client-side end-to-end encryption primitives for Cloud Sync.
//!
//! Two-layer key hierarchy (`KEK`-wraps-`DEK`):
//! - A random 256-bit `DEK` encrypts all data via `HKDF-SHA256` subkeys
//!   (`batchKey`, `blobKey`, `indexKey`, `keyCheckKey`).
//! - A `KEK` derived via `Argon2id` (memory-capped at `<= 32 MiB` for 32-bit
//!   `armv7` Android and WASM safety) wraps the `DEK` with `ChaCha20-Poly1305`.
//! - A 24-word BIP-39 mnemonic encodes the raw `DEK` for offline recovery.

use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit as HmacKeyInit, Mac};
use rand::Rng;
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

type HmacSha256 = Hmac<Sha256>;

/// Maximum `Argon2id` memory parameter (32 MiB) to remain safe on 32-bit `armv7`.
pub const MAX_KDF_MEM_KIB: u32 = 32 * 1024;
pub const DEFAULT_KDF_MEM_KIB: u32 = 32 * 1024;
pub const DEFAULT_KDF_ITERS: u32 = 3;
pub const DEFAULT_KDF_LANES: u32 = 1;

/// Default chunk size (2 MiB) for streaming encrypted book files.
pub const DEFAULT_BLOB_CHUNK_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloudCryptoError {
    InvalidKdfParams(String),
    InvalidKeyMaterial(String),
    EncryptionFailed,
    DecryptionFailed,
    InvalidMnemonic(String),
}

impl std::fmt::Display for CloudCryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidKdfParams(msg) => write!(f, "invalid KDF parameters: {msg}"),
            Self::InvalidKeyMaterial(msg) => write!(f, "invalid key material: {msg}"),
            Self::EncryptionFailed => write!(f, "encryption failed"),
            Self::DecryptionFailed => write!(
                f,
                "decryption failed (wrong passphrase or tampered ciphertext)"
            ),
            Self::InvalidMnemonic(msg) => write!(f, "invalid 24-word recovery key: {msg}"),
        }
    }
}

impl std::error::Error for CloudCryptoError {}

#[derive(Zeroize)]
#[zeroize(drop)]
pub struct CloudSubkeys {
    pub batch_key: [u8; 32],
    pub blob_key: [u8; 32],
    pub index_key: [u8; 32],
    pub key_check_key: [u8; 32],
}

pub fn generate_dek() -> Zeroizing<[u8; 32]> {
    let mut dek = Zeroizing::new([0_u8; 32]);
    rand::rng().fill_bytes(&mut *dek);
    dek
}

pub fn generate_salt() -> [u8; 16] {
    rand::random()
}

pub fn dek_to_recovery_words(dek: &[u8; 32]) -> Result<String, CloudCryptoError> {
    let mnemonic = bip39::Mnemonic::from_entropy(dek)
        .map_err(|e| CloudCryptoError::InvalidMnemonic(e.to_string()))?;
    Ok(mnemonic.to_string())
}

pub fn recovery_words_to_dek(words: &str) -> Result<Zeroizing<[u8; 32]>, CloudCryptoError> {
    let normalized = words.split_whitespace().collect::<Vec<_>>().join(" ");
    let mnemonic = bip39::Mnemonic::parse_in(bip39::Language::English, &normalized)
        .map_err(|e| CloudCryptoError::InvalidMnemonic(e.to_string()))?;
    let entropy = mnemonic.to_entropy();
    let arr: [u8; 32] = entropy.as_slice().try_into().map_err(|_| {
        CloudCryptoError::InvalidMnemonic("expected a 24-word (256-bit) key".into())
    })?;
    Ok(Zeroizing::new(arr))
}

pub fn derive_kek(
    passphrase: &str,
    salt: &[u8],
    mem_kib: u32,
    iters: u32,
    lanes: u32,
) -> Result<Zeroizing<[u8; 32]>, CloudCryptoError> {
    if passphrase.is_empty() {
        return Err(CloudCryptoError::InvalidKdfParams(
            "passphrase must not be empty".into(),
        ));
    }
    if salt.len() < 16 {
        return Err(CloudCryptoError::InvalidKdfParams(
            "salt must be at least 16 bytes".into(),
        ));
    }
    if !(1024..=MAX_KDF_MEM_KIB).contains(&mem_kib) {
        return Err(CloudCryptoError::InvalidKdfParams(format!(
            "memory cost {mem_kib} KiB exceeds 1024..={MAX_KDF_MEM_KIB} KiB bound"
        )));
    }
    if iters == 0 || lanes == 0 || lanes > 4 {
        return Err(CloudCryptoError::InvalidKdfParams(
            "invalid iteration or lane count".into(),
        ));
    }
    let params = Params::new(mem_kib, iters, lanes, Some(32))
        .map_err(|e| CloudCryptoError::InvalidKdfParams(e.to_string()))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut kek = Zeroizing::new([0_u8; 32]);
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut *kek)
        .map_err(|e| CloudCryptoError::InvalidKdfParams(e.to_string()))?;
    Ok(kek)
}

pub fn derive_subkeys(dek: &[u8; 32]) -> Result<CloudSubkeys, CloudCryptoError> {
    let hk = Hkdf::<Sha256>::new(None, dek);
    let mut batch_key = Zeroizing::<[u8; 32]>::default();
    let mut blob_key = Zeroizing::<[u8; 32]>::default();
    let mut index_key = Zeroizing::<[u8; 32]>::default();
    let mut key_check_key = Zeroizing::<[u8; 32]>::default();

    hk.expand(b"theorem-cloud-batch-v1", &mut *batch_key)
        .map_err(|_| CloudCryptoError::InvalidKeyMaterial("hkdf batch_key".into()))?;
    hk.expand(b"theorem-cloud-blob-v1", &mut *blob_key)
        .map_err(|_| CloudCryptoError::InvalidKeyMaterial("hkdf blob_key".into()))?;
    hk.expand(b"theorem-cloud-index-v1", &mut *index_key)
        .map_err(|_| CloudCryptoError::InvalidKeyMaterial("hkdf index_key".into()))?;
    hk.expand(b"theorem-keycheck-v1", &mut *key_check_key)
        .map_err(|_| CloudCryptoError::InvalidKeyMaterial("hkdf key_check_key".into()))?;

    Ok(CloudSubkeys {
        batch_key: *batch_key,
        blob_key: *blob_key,
        index_key: *index_key,
        key_check_key: *key_check_key,
    })
}

fn hmac_sha256(key: &[u8; 32], context: &str) -> Result<HmacSha256, CloudCryptoError> {
    <HmacSha256 as HmacKeyInit>::new_from_slice(key)
        .map_err(|_| CloudCryptoError::InvalidKeyMaterial(context.into()))
}

pub fn compute_key_check_tag(
    key_check_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
) -> Result<String, CloudCryptoError> {
    let mut mac = hmac_sha256(key_check_key, "hmac key_check")?;
    mac.update(format!("{uid}:{key_epoch}").as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

pub fn wrap_dek(
    dek: &[u8; 32],
    kek: &[u8; 32],
    uid: &str,
    key_epoch: u32,
) -> Result<String, CloudCryptoError> {
    let aad = format!("theorem-dek-v1:{uid}:{key_epoch}");
    let sealed = aead_encrypt(kek, aad.as_bytes(), dek)?;
    Ok(URL_SAFE_NO_PAD.encode(sealed))
}

pub fn unwrap_dek(
    wrapped_b64: &str,
    kek: &[u8; 32],
    uid: &str,
    key_epoch: u32,
) -> Result<Zeroizing<[u8; 32]>, CloudCryptoError> {
    let raw = URL_SAFE_NO_PAD
        .decode(wrapped_b64)
        .map_err(|_| CloudCryptoError::DecryptionFailed)?;
    let aad = format!("theorem-dek-v1:{uid}:{key_epoch}");
    let plain = aead_decrypt(kek, aad.as_bytes(), &raw)?;
    let arr: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| CloudCryptoError::DecryptionFailed)?;
    Ok(Zeroizing::new(arr))
}

pub fn blinded_entity_hmac(
    index_key: &[u8; 32],
    entity_key: &str,
) -> Result<String, CloudCryptoError> {
    let mut mac = hmac_sha256(index_key, "hmac index_key")?;
    mac.update(b"entity:");
    mac.update(entity_key.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

pub fn blinded_blob_hmac(
    index_key: &[u8; 32],
    file_sha256: &[u8; 32],
) -> Result<String, CloudCryptoError> {
    let mut mac = hmac_sha256(index_key, "hmac index_key")?;
    mac.update(b"blob:");
    mac.update(file_sha256);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

pub fn blinded_object_hmac(
    index_key: &[u8; 32],
    plaintext: &[u8],
) -> Result<String, CloudCryptoError> {
    let digest = Sha256::digest(plaintext);
    let mut mac = hmac_sha256(index_key, "hmac index_key")?;
    mac.update(b"object:");
    mac.update(&digest);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

pub fn encrypt_delta_payload(
    batch_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    device_id: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("delta:{uid}:{key_epoch}:{device_id}");
    aead_encrypt(batch_key, aad.as_bytes(), plaintext)
}

pub fn decrypt_delta_payload(
    batch_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    device_id: &str,
    ciphertext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("delta:{uid}:{key_epoch}:{device_id}");
    aead_decrypt(batch_key, aad.as_bytes(), ciphertext)
}

/// A compacted checkpoint uses the delta envelope format but a distinct AAD
/// (`delta:{uid}:{keyEpoch}:checkpoint`), so a checkpoint cannot be replayed
/// as a delta or the other way round.
pub fn encrypt_checkpoint_payload(
    batch_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    plaintext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("delta:{uid}:{key_epoch}:checkpoint");
    aead_encrypt(batch_key, aad.as_bytes(), plaintext)
}

pub fn decrypt_checkpoint_payload(
    batch_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    ciphertext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("delta:{uid}:{key_epoch}:checkpoint");
    aead_decrypt(batch_key, aad.as_bytes(), ciphertext)
}

pub fn encrypt_external_object(
    batch_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    obj_hmac: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("object:{uid}:{key_epoch}:{obj_hmac}");
    aead_encrypt(batch_key, aad.as_bytes(), plaintext)
}

pub fn decrypt_external_object(
    batch_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    obj_hmac: &str,
    ciphertext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("object:{uid}:{key_epoch}:{obj_hmac}");
    aead_decrypt(batch_key, aad.as_bytes(), ciphertext)
}

/// Encrypts one chunk of a personal book blob with explicit chunk index and
/// finality AAD to prevent chunk reordering, truncation, or splicing.
pub fn encrypt_blob_chunk(
    blob_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    blob_hmac: &str,
    chunk_index: u64,
    is_final: bool,
    plaintext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("blob:{uid}:{key_epoch}:{blob_hmac}:{chunk_index}:{is_final}");
    aead_encrypt(blob_key, aad.as_bytes(), plaintext)
}

pub fn decrypt_blob_chunk(
    blob_key: &[u8; 32],
    uid: &str,
    key_epoch: u32,
    blob_hmac: &str,
    chunk_index: u64,
    is_final: bool,
    ciphertext: &[u8],
) -> Result<Vec<u8>, CloudCryptoError> {
    let aad = format!("blob:{uid}:{key_epoch}:{blob_hmac}:{chunk_index}:{is_final}");
    aead_decrypt(blob_key, aad.as_bytes(), ciphertext)
}

fn aead_encrypt(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, CloudCryptoError> {
    let cipher = ChaCha20Poly1305::new(&Key::from(*key));
    let mut nonce_bytes = [0_u8; 12];
    rand::rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from(nonce_bytes);
    let ct = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| CloudCryptoError::EncryptionFailed)?;
    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn aead_decrypt(key: &[u8; 32], aad: &[u8], data: &[u8]) -> Result<Vec<u8>, CloudCryptoError> {
    if data.len() < 12 + 16 {
        return Err(CloudCryptoError::DecryptionFailed);
    }
    let (nonce_bytes, ct) = data.split_at(12);
    let nonce = Nonce::try_from(nonce_bytes).map_err(|_| CloudCryptoError::DecryptionFailed)?;
    let cipher = ChaCha20Poly1305::new(&Key::from(*key));
    cipher
        .decrypt(&nonce, Payload { msg: ct, aad })
        .map_err(|_| CloudCryptoError::DecryptionFailed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dek_wraps_unwraps_and_recovery_words_round_trip() {
        let dek = generate_dek();
        let words = dek_to_recovery_words(&dek).unwrap();
        assert_eq!(words.split_whitespace().count(), 24);
        let recovered = recovery_words_to_dek(&words).unwrap();
        assert_eq!(*dek, *recovered);

        let salt = generate_salt();
        // Fast test KDF params still bounded <= 32 MiB
        let kek = derive_kek("correct horse battery staple", &salt, 1024, 1, 1).unwrap();
        let wrapped = wrap_dek(&dek, &kek, "u_1", 1).unwrap();
        let unwrapped = unwrap_dek(&wrapped, &kek, "u_1", 1).unwrap();
        assert_eq!(*dek, *unwrapped);

        let wrong_kek = derive_kek("wrong passphrase", &salt, 1024, 1, 1).unwrap();
        assert!(unwrap_dek(&wrapped, &wrong_kek, "u_1", 1).is_err());
        assert!(unwrap_dek(&wrapped, &kek, "u_2", 1).is_err());
        assert!(unwrap_dek(&wrapped, &kek, "u_1", 2).is_err());
    }

    #[test]
    fn kdf_rejects_excessive_memory_above_32mib() {
        let salt = generate_salt();
        let err = derive_kek("pw", &salt, MAX_KDF_MEM_KIB + 1, 1, 1).unwrap_err();
        assert!(matches!(err, CloudCryptoError::InvalidKdfParams(_)));
    }

    #[test]
    fn blob_chunks_reject_reordering_or_truncation() {
        let dek = generate_dek();
        let sub = derive_subkeys(&dek).unwrap();
        let hmac_tag = blinded_blob_hmac(&sub.index_key, &[0x42; 32]).unwrap();
        let c0 =
            encrypt_blob_chunk(&sub.blob_key, "u_1", 1, &hmac_tag, 0, false, b"hello").unwrap();
        let p0 = decrypt_blob_chunk(&sub.blob_key, "u_1", 1, &hmac_tag, 0, false, &c0).unwrap();
        assert_eq!(p0, b"hello");

        assert!(decrypt_blob_chunk(&sub.blob_key, "u_1", 1, &hmac_tag, 1, false, &c0).is_err());
        assert!(decrypt_blob_chunk(&sub.blob_key, "u_1", 1, &hmac_tag, 0, true, &c0).is_err());
    }

    #[test]
    fn checkpoints_round_trip_under_their_own_aad() {
        let dek = generate_dek();
        let sub = derive_subkeys(&dek).unwrap();
        let checkpoint = encrypt_checkpoint_payload(&sub.batch_key, "u_1", 2, b"snapshot").unwrap();
        assert_eq!(
            decrypt_checkpoint_payload(&sub.batch_key, "u_1", 2, &checkpoint).unwrap(),
            b"snapshot"
        );
        // Neither another epoch, uid nor a delta AAD (device id) may open it.
        assert!(decrypt_checkpoint_payload(&sub.batch_key, "u_1", 1, &checkpoint).is_err());
        assert!(decrypt_checkpoint_payload(&sub.batch_key, "u_2", 2, &checkpoint).is_err());
        let delta = encrypt_delta_payload(&sub.batch_key, "u_1", 2, "d_1", b"snapshot").unwrap();
        assert!(decrypt_checkpoint_payload(&sub.batch_key, "u_1", 2, &delta).is_err());
    }

    #[test]
    fn random_salts_and_nonces_are_fresh_and_nonzero() {
        let s1 = generate_salt();
        let s2 = generate_salt();
        assert_ne!(s1, [0_u8; 16]);
        assert_ne!(s2, [0_u8; 16]);
        assert_ne!(s1, s2);

        let dek = generate_dek();
        let sub = derive_subkeys(&dek).unwrap();
        let c1 = encrypt_delta_payload(&sub.batch_key, "u_1", 1, "d_1", b"same").unwrap();
        let c2 = encrypt_delta_payload(&sub.batch_key, "u_1", 1, "d_1", b"same").unwrap();
        assert_ne!(&c1[..12], [0_u8; 12].as_slice());
        assert_ne!(&c2[..12], [0_u8; 12].as_slice());
        assert_ne!(&c1[..12], &c2[..12]);
        assert_eq!(
            decrypt_delta_payload(&sub.batch_key, "u_1", 1, "d_1", &c1).unwrap(),
            b"same"
        );
        assert_eq!(
            decrypt_delta_payload(&sub.batch_key, "u_1", 1, "d_1", &c2).unwrap(),
            b"same"
        );
    }

    #[test]
    fn derive_subkeys_is_deterministic_and_domain_separated() {
        let dek = generate_dek();
        let a = derive_subkeys(&dek).unwrap();
        let b = derive_subkeys(&dek).unwrap();
        assert_eq!(a.batch_key, b.batch_key);
        assert_eq!(a.blob_key, b.blob_key);
        assert_eq!(a.index_key, b.index_key);
        assert_eq!(a.key_check_key, b.key_check_key);

        let keys = [a.batch_key, a.blob_key, a.index_key, a.key_check_key];
        for (i, k) in keys.iter().enumerate() {
            assert_ne!(*k, [0_u8; 32]);
            for other in &keys[i + 1..] {
                assert_ne!(k, other);
            }
        }
    }
}
