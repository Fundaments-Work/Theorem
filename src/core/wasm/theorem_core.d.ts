/* tslint:disable */
/* eslint-disable */

export function wasm_cloud_blinded_blob_hmac(dek_b64: string, file_sha256: Uint8Array | number[]): string;

export function wasm_cloud_blinded_entity_hmac(dek_b64: string, entity_key: string): string;

export function wasm_cloud_blinded_object_hmac(dek_b64: string, plaintext: Uint8Array | number[]): string;

export function wasm_cloud_decrypt_blob(dek_b64: string, uid: string, key_epoch: number, blob_hmac: string, encrypted: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_decrypt_checkpoint(dek_b64: string, uid: string, key_epoch: number, ciphertext: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_decrypt_delta(dek_b64: string, uid: string, key_epoch: number, device_id: string, ciphertext: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_decrypt_object(dek_b64: string, uid: string, key_epoch: number, obj_hmac: string, ciphertext: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_encrypt_blob_chunk(dek_b64: string, uid: string, key_epoch: number, blob_hmac: string, chunk_index: bigint, is_final: boolean, plaintext: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_encrypt_blob_framed(dek_b64: string, uid: string, key_epoch: number, blob_hmac: string, plaintext: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_encrypt_delta(dek_b64: string, uid: string, key_epoch: number, device_id: string, compressed_payload: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_encrypt_object(dek_b64: string, uid: string, key_epoch: number, obj_hmac: string, plaintext: Uint8Array | number[]): Uint8Array;

export function wasm_cloud_setup_key(uid: string, key_epoch: number, passphrase: string): string;

export function wasm_cloud_unlock_key(envelope_json: string, uid: string, passphrase?: string | null, recovery_words?: string | null): string;

/**
 * Packs arbitrary plaintext into a valid RFC 8878 Zstd frame using uncompressed blocks.
 * Accepted by both `zstd::Decoder` on native clients and `fzstd` on web clients.
 */
export function wasm_cloud_zstd_raw_frame(input: Uint8Array | number[]): Uint8Array;

export function wasm_fuzzy_rank(candidates_json: string, query: string): string;

export function wasm_markdown_to_html(markdown: string): string;

export function wasm_normalize_speech_text(text: string, lang?: string | null): string;

export function wasm_number_to_words(n: bigint): string;

/**
 * Expand an OPDS/OpenSearch search URL template with a query.
 */
export function wasm_opds_expand_search(template: string, query: string): string;

/**
 * Parse an OPDS document fetched by the browser. Returns the `Outcome` as JSON, the same shape
 * the desktop app gets from its native loader, so the UI has one code path.
 */
export function wasm_opds_parse(body: Uint8Array | number[], content_type: string, base_url: string): string;

export function wasm_ordinal_to_words(n: bigint): string;

/**
 * Evaluate reading goals and merge progress using the same rules on every platform.
 */
export function wasm_reading_rhythm(request_json: string): string;

export function wasm_safe_vault_filename(title: string): string;

export function wasm_year_to_words(year: number): string | undefined;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly wasm_cloud_blinded_blob_hmac: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasm_cloud_blinded_entity_hmac: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasm_cloud_blinded_object_hmac: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasm_cloud_decrypt_blob: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly wasm_cloud_decrypt_checkpoint: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly wasm_cloud_decrypt_delta: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly wasm_cloud_decrypt_object: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly wasm_cloud_encrypt_blob_chunk: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: bigint, j: number, k: number, l: number) => void;
    readonly wasm_cloud_encrypt_blob_framed: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly wasm_cloud_encrypt_delta: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly wasm_cloud_encrypt_object: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly wasm_cloud_setup_key: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasm_cloud_unlock_key: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly wasm_cloud_zstd_raw_frame: (a: number, b: number, c: number) => void;
    readonly wasm_fuzzy_rank: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasm_markdown_to_html: (a: number, b: number, c: number) => void;
    readonly wasm_normalize_speech_text: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasm_number_to_words: (a: number, b: bigint) => void;
    readonly wasm_opds_expand_search: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasm_opds_parse: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly wasm_ordinal_to_words: (a: number, b: bigint) => void;
    readonly wasm_reading_rhythm: (a: number, b: number, c: number) => void;
    readonly wasm_safe_vault_filename: (a: number, b: number, c: number) => void;
    readonly wasm_year_to_words: (a: number, b: number) => void;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_export2: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export3: (a: number, b: number) => number;
    readonly __wbindgen_export4: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export5: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export6: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
