use flate2::read::ZlibDecoder;
use memmap2::Mmap;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use tauri::{AppHandle, Manager};

/// MDict header metadata
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MdxHeader {
    pub title: Box<str>,
    pub description: Box<str>,
    pub version: Box<str>,
    pub encoding: Box<str>,
    pub format: Box<str>,
    pub num_entries: u64,
}

const MAX_MDX_BLOCK_BYTES: usize = 64 * 1024 * 1024;

fn checked_usize(value: u64, label: &str) -> Result<usize, String> {
    usize::try_from(value).map_err(|_| format!("{label} exceeds addressable range"))
}

fn mmap_slice<'a>(
    mmap: &'a [u8],
    offset: u64,
    len: usize,
    label: &str,
) -> Result<&'a [u8], String> {
    let start = checked_usize(offset, label)?;
    let end = start
        .checked_add(len)
        .ok_or_else(|| format!("{label} overflows slice range"))?;
    mmap.get(start..end)
        .ok_or_else(|| format!("{label} out of bounds in MDX"))
}

/// In-memory keyword block summary for fast O(log N) binary search
#[derive(Debug, Clone)]
struct KeyBlockMeta {
    first_word: Box<str>,
    last_word: Box<str>,
    comp_size: usize,
    decomp_size: usize,
    file_offset: u64,
    #[allow(dead_code)]
    num_entries: u64,
}

/// In-memory record block summary
#[derive(Debug, Clone)]
struct RecordBlockMeta {
    comp_size: usize,
    decomp_size: usize,
    file_offset: u64,
    decomp_accum_offset: u64, // Cumulative decompressed offset
}

/// LRU cache for decompressed record blocks (64KB chunks)
struct RecordLruCache {
    capacity: usize,
    cache: HashMap<usize, Arc<Vec<u8>>>,
    order: VecDeque<usize>,
}

impl RecordLruCache {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            cache: HashMap::with_capacity(capacity),
            order: VecDeque::with_capacity(capacity),
        }
    }

    fn get(&mut self, block_idx: usize) -> Option<Arc<Vec<u8>>> {
        if let Some(val) = self.cache.get(&block_idx) {
            // Move to back (most recently used)
            if let Some(pos) = self.order.iter().position(|&x| x == block_idx) {
                self.order.remove(pos);
            }
            self.order.push_back(block_idx);
            Some(val.clone())
        } else {
            None
        }
    }

    fn insert(&mut self, block_idx: usize, data: Arc<Vec<u8>>) {
        if self.cache.len() >= self.capacity {
            if let Some(oldest) = self.order.pop_front() {
                self.cache.remove(&oldest);
            }
        }
        self.cache.insert(block_idx, data);
        self.order.push_back(block_idx);
    }
}

/// Native memory-mapped MDict `.mdx` reader
pub struct MdxDictionary {
    pub header: MdxHeader,
    mmap: Mmap,
    key_blocks: Box<[KeyBlockMeta]>,
    record_blocks: Box<[RecordBlockMeta]>,
    record_lru: Mutex<RecordLruCache>,
    utf16: bool,
}

impl MdxDictionary {
    /// Open and initialize an `.mdx` file with zero whole-file decompression
    pub fn open(path: &Path) -> Result<Self, String> {
        let file =
            File::open(path).map_err(|e| format!("Failed to open MDX file {path:?}: {e}"))?;
        let mmap =
            unsafe { Mmap::map(&file).map_err(|e| format!("Mmap failed on {path:?}: {e}"))? };

        if mmap.len() < 40 {
            return Err("MDX file is too small to be valid".to_string());
        }

        let mut offset = 0usize;

        // 1. Read Header Bytes Size (4 bytes Big-Endian)
        let header_len = u32::from_be_bytes(
            mmap.get(offset..offset + 4)
                .and_then(|s| s.try_into().ok())
                .ok_or("Header read error")?,
        ) as usize;
        offset += 4;

        let header_end = offset
            .checked_add(header_len)
            .ok_or("Corrupted MDX header length")?;
        if header_end > mmap.len() {
            return Err("Corrupted MDX header length".to_string());
        }

        let header_raw = &mmap[offset..header_end];
        offset = header_end.checked_add(4).ok_or("Corrupted MDX header")?; // Skip 4-byte Adler32 checksum

        // Parse XML Header
        let (header, utf16) = parse_mdx_header(header_raw)?;

        // 2. Read Keyword Section Header (v2.0 64-bit offsets)
        if offset.checked_add(40).is_none_or(|end| end > mmap.len()) {
            return Err("Truncated MDX keyword header".to_string());
        }

        let num_key_blocks = checked_usize(read_u64_be(&mmap, &mut offset)?, "num_key_blocks")?;
        let num_entries = read_u64_be(&mmap, &mut offset)?;
        let key_block_info_decomp_size = checked_usize(
            read_u64_be(&mmap, &mut offset)?,
            "key_block_info_decomp_size",
        )?;
        let key_block_info_size =
            checked_usize(read_u64_be(&mmap, &mut offset)?, "key_block_info_size")?;
        let key_block_size = checked_usize(read_u64_be(&mmap, &mut offset)?, "key_block_size")?;

        offset = offset
            .checked_add(4)
            .ok_or("Truncated MDX keyword header")?; // Skip 4-byte Adler32 checksum

        // Decompress Keyword Block Info
        let key_info_end = offset
            .checked_add(key_block_info_size)
            .ok_or("Truncated key block info in MDX")?;
        if key_info_end > mmap.len() {
            return Err("Truncated key block info in MDX".to_string());
        }

        let key_info_comp = &mmap[offset..key_info_end];
        offset = key_info_end;

        let key_info_decomp = decompress_zlib_chunk(key_info_comp, key_block_info_decomp_size)?;

        // Parse Keyword Block Metas
        let key_blocks_start = offset as u64;
        let key_blocks =
            parse_key_block_metas(&key_info_decomp, num_key_blocks, key_blocks_start, utf16)?;

        offset = offset
            .checked_add(key_block_size)
            .ok_or("Truncated MDX key blocks")?;

        // 3. Read Record Section Header
        if offset.checked_add(32).is_none_or(|end| end > mmap.len()) {
            return Err("Truncated MDX record header".to_string());
        }

        let num_record_blocks =
            checked_usize(read_u64_be(&mmap, &mut offset)?, "num_record_blocks")?;
        let _num_records = read_u64_be(&mmap, &mut offset)?;
        let record_block_info_size =
            checked_usize(read_u64_be(&mmap, &mut offset)?, "record_block_info_size")?;
        let _record_block_size = read_u64_be(&mmap, &mut offset)?;

        // Record Block Info is NOT compressed — raw sequential 16-byte entries:
        // u64 comp_size + u64 decomp_size, one per record block.
        let rec_info_end = offset
            .checked_add(record_block_info_size)
            .ok_or("Truncated record block info in MDX")?;
        if rec_info_end > mmap.len() {
            return Err("Truncated record block info in MDX".to_string());
        }

        let rec_info_raw = &mmap[offset..rec_info_end];
        offset = rec_info_end;

        // Parse Record Block Metas
        let record_blocks_start = offset as u64;
        let record_blocks =
            parse_record_block_metas(rec_info_raw, num_record_blocks, record_blocks_start)?;

        let mut final_header = header;
        final_header.num_entries = num_entries;

        Ok(Self {
            header: final_header,
            mmap,
            key_blocks: key_blocks.into_boxed_slice(),
            record_blocks: record_blocks.into_boxed_slice(),
            record_lru: Mutex::new(RecordLruCache::new(24)),
            utf16,
        })
    }

    /// Fast O(log N) lookup returning clean definition HTML and metadata in < 0.5 ms
    pub fn lookup(&self, term: &str) -> Result<Option<MdxEntryResult>, String> {
        let mut visited = std::collections::HashSet::new();
        self.lookup_with_visited(term, &mut visited)
    }

    fn lookup_with_visited(
        &self,
        term: &str,
        visited: &mut std::collections::HashSet<String>,
    ) -> Result<Option<MdxEntryResult>, String> {
        const MAX_MDX_LINK_DEPTH: usize = 16;
        let clean_term = term.trim();
        if clean_term.is_empty() || visited.len() >= MAX_MDX_LINK_DEPTH {
            return Ok(None);
        }
        let lower = clean_term.to_lowercase();
        if !visited.insert(lower.clone()) {
            return Ok(None);
        }

        // 1. Try Exact Match
        if let Some(res) = self.lookup_exact(clean_term, visited)? {
            return Ok(Some(res));
        }

        // 2. Try Lowercase Match
        if lower != clean_term {
            if let Some(res) = self.lookup_exact(&lower, visited)? {
                return Ok(Some(res));
            }
        }

        // 3. Try Stripping Punctuation / Numbers
        let stripped = clean_term
            .trim_matches(|c: char| !c.is_alphanumeric())
            .to_string();
        if !stripped.is_empty() && stripped != clean_term && stripped != lower {
            if let Some(res) = self.lookup_exact(&stripped, visited)? {
                return Ok(Some(res));
            }
            let stripped_lower = stripped.to_lowercase();
            if let Some(res) = self.lookup_exact(&stripped_lower, visited)? {
                return Ok(Some(res));
            }
        }

        // 4. Try Morphological Lemmatization
        let lemmas = crate::stemmer::lemmatize(clean_term);
        for lemma in lemmas {
            if lemma != clean_term && lemma != lower {
                if let Some(res) = self.lookup_exact(&lemma, visited)? {
                    return Ok(Some(res));
                }
            }
        }

        Ok(None)
    }

    fn lookup_exact(
        &self,
        word: &str,
        visited: &mut std::collections::HashSet<String>,
    ) -> Result<Option<MdxEntryResult>, String> {
        let norm_query = word.to_lowercase();

        // 1. Binary search over Key Block Metas to find candidate block.
        // NOTE: key blocks are byte-ordered (uppercase ranges precede lowercase
        // ones), so their *lowercased* ranges overlap. The search below may land
        // on a block whose lowered range contains the query without holding the
        // key (e.g. "attribute" matches block [Arshakians..Azbill] in lowercase
        // space but lives in a lowercase block). The fallback scan in step 3
        // covers those misses.
        let block_idx = match self.key_blocks.binary_search_by(|kb| {
            let first = kb.first_word.to_lowercase();
            let last = kb.last_word.to_lowercase();

            if norm_query < first {
                std::cmp::Ordering::Greater
            } else if norm_query > last {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        }) {
            Ok(idx) => idx,
            Err(idx) => {
                if idx < self.key_blocks.len() {
                    idx
                } else if !self.key_blocks.is_empty() {
                    self.key_blocks.len() - 1
                } else {
                    return Ok(None);
                }
            }
        };

        // 2. Check the candidate block.
        if let Some(res) = self.lookup_in_block(block_idx, word, visited)? {
            return Ok(Some(res));
        }

        // 3. Fallback: scan the other blocks whose lowercased range also
        // contains the query. Only runs on a miss; typically 0-2 extra blocks.
        for (i, kb) in self.key_blocks.iter().enumerate() {
            if i == block_idx {
                continue;
            }
            if norm_query < kb.first_word.to_lowercase() || norm_query > kb.last_word.to_lowercase()
            {
                continue;
            }
            if let Some(res) = self.lookup_in_block(i, word, visited)? {
                return Ok(Some(res));
            }
        }

        Ok(None)
    }

    /// Decompress key block `block_idx` and case-insensitively find `word` in
    /// its keys, returning the definition (following `@@@LINK=` redirects).
    /// Linear scan: key order within a block is not guaranteed to match every
    /// query casing, so an exact binary search is unsafe here.
    fn lookup_in_block(
        &self,
        block_idx: usize,
        word: &str,
        visited: &mut std::collections::HashSet<String>,
    ) -> Result<Option<MdxEntryResult>, String> {
        let kb = &self.key_blocks[block_idx];
        let comp_bytes = mmap_slice(&self.mmap, kb.file_offset, kb.comp_size, "MDX key block")?;
        let decomp_bytes = decompress_zlib_chunk(comp_bytes, kb.decomp_size)?;

        let entries = parse_decompressed_key_block(&decomp_bytes, self.utf16)?;

        let (_matched_word, record_offset) = match entries
            .iter()
            .find(|(entry_word, _)| entry_word.eq_ignore_ascii_case(word))
        {
            Some((w, off)) => (w, *off),
            None => return Ok(None),
        };

        // 3. Locate Record Block for this offset and extract definition
        let definition_html = self.read_record_definition(record_offset)?;

        // Handle MDict `@@@LINK=target` redirects
        if let Some(redirect_target) = definition_html.strip_prefix("@@@LINK=") {
            let target_word = redirect_target.trim();
            if target_word != word {
                return self.lookup_with_visited(target_word, visited);
            }
        }

        Ok(Some(MdxEntryResult {
            term: word.to_string().into_boxed_str(),
            html: definition_html.into_boxed_str(),
            dictionary_name: self.header.title.clone(),
        }))
    }

    fn read_record_definition(&self, record_offset: u64) -> Result<String, String> {
        // Binary search for the record block spanning `record_offset`
        let block_idx = match self.record_blocks.binary_search_by(|rb| {
            let start = rb.decomp_accum_offset;
            let end = start.saturating_add(rb.decomp_size as u64);

            if record_offset < start {
                std::cmp::Ordering::Greater
            } else if record_offset >= end {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        }) {
            Ok(idx) => idx,
            Err(_) => return Err("Record offset out of bounds in MDX".to_string()),
        };

        let rb = &self.record_blocks[block_idx];

        // Check LRU Cache
        let decomp_data = {
            let mut lru = self.record_lru.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = lru.get(block_idx) {
                cached
            } else {
                let comp_bytes =
                    mmap_slice(&self.mmap, rb.file_offset, rb.comp_size, "MDX record block")?;
                let decomp = Arc::new(decompress_zlib_chunk(comp_bytes, rb.decomp_size)?);
                lru.insert(block_idx, decomp.clone());
                decomp
            }
        };

        let inside_offset = checked_usize(
            record_offset - rb.decomp_accum_offset,
            "MDX inside record offset",
        )?;
        if inside_offset >= decomp_data.len() {
            return Err("Record inside offset out of range".to_string());
        }

        // MDict definitions are null-terminated strings
        let slice = &decomp_data[inside_offset..];
        let null_pos = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());

        let raw_str = if self.utf16 {
            let u16_slice: Vec<u16> = slice[..null_pos]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            String::from_utf16_lossy(&u16_slice)
        } else {
            String::from_utf8_lossy(&slice[..null_pos]).to_string()
        };

        Ok(raw_str.trim().to_string())
    }
}

/// Helper function to decompress zlib chunk (with 8-byte type/checksum header bypass)
fn decompress_zlib_chunk(data: &[u8], expected_size: usize) -> Result<Vec<u8>, String> {
    if data.is_empty() {
        return Ok(Vec::new());
    }

    // MDict blocks have a 4 or 8 byte compression type/checksum header:
    // 0x02 0x00 0x00 0x00 (zlib) followed by checksum
    let payload = if data.len() > 8 && (data[0] == 0x02 || data[0] == 0x01) {
        &data[8..]
    } else if data.len() > 4 && data[0] == 0x02 {
        &data[4..]
    } else {
        data
    };

    let max_bytes = expected_size
        .max(4096)
        .saturating_mul(2)
        .min(MAX_MDX_BLOCK_BYTES);
    let mut decoder = ZlibDecoder::new(payload).take((max_bytes as u64).saturating_add(1));
    let mut out = Vec::with_capacity(expected_size.min(max_bytes).max(4096));
    decoder
        .read_to_end(&mut out)
        .map_err(|e| format!("Zlib decompression failed: {e}"))?;
    if out.len() > max_bytes {
        return Err("MDX zlib chunk exceeds maximum allowed decompressed size".to_string());
    }

    Ok(out)
}

fn read_u64_be(mmap: &[u8], offset: &mut usize) -> Result<u64, String> {
    let end = offset
        .checked_add(8)
        .ok_or_else(|| "Unexpected EOF reading u64".to_string())?;
    let slice = mmap
        .get(*offset..end)
        .ok_or_else(|| "Unexpected EOF reading u64".to_string())?;
    let val = u64::from_be_bytes(slice.try_into().map_err(|_| "Failed to parse u64")?);
    *offset = end;
    Ok(val)
}

fn parse_mdx_header(raw: &[u8]) -> Result<(MdxHeader, bool), String> {
    // MDict v2.0 headers are ALWAYS encoded in UTF-16LE.
    // Try UTF-16LE decode first; fall back to UTF-8 for older v1.x files.
    let utf16_candidates: Vec<u16> = raw
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let text_utf16 = String::from_utf16_lossy(&utf16_candidates);

    let xml_text = if text_utf16.contains("<Dictionary") || text_utf16.contains("<dictionary") {
        text_utf16
    } else {
        String::from_utf8_lossy(raw).to_string()
    };

    let title =
        extract_xml_attr(&xml_text, "Title").unwrap_or_else(|| "MDict Dictionary".to_string());
    let description = extract_xml_attr(&xml_text, "Description").unwrap_or_default();
    let version = extract_xml_attr(&xml_text, "GeneratedByEngineVersion")
        .unwrap_or_else(|| "2.0".to_string());
    let encoding = extract_xml_attr(&xml_text, "Encoding").unwrap_or_else(|| "UTF-8".to_string());
    let format = extract_xml_attr(&xml_text, "Format").unwrap_or_else(|| "Html".to_string());

    // The `utf16` flag controls how CONTENT strings (words + definitions) are encoded.
    // MDict v2.0 always stores the header XML in UTF-16LE, but content encoding
    // is determined by the `Encoding` attribute — typically UTF-8 for modern dictionaries.
    let content_utf16 = encoding.to_uppercase().contains("UTF-16");

    Ok((
        MdxHeader {
            title: title.into_boxed_str(),
            description: description.into_boxed_str(),
            version: version.into_boxed_str(),
            encoding: encoding.into_boxed_str(),
            format: format.into_boxed_str(),
            num_entries: 0,
        },
        content_utf16,
    ))
}

fn extract_xml_attr(xml: &str, attr: &str) -> Option<String> {
    let pat = format!("{attr}=\"");
    let pos = xml.find(&pat)?;
    let start = pos + pat.len();
    let end = start + xml[start..].find('\"')?;
    Some(xml[start..end].trim().to_string())
}

fn parse_key_block_metas(
    info_bytes: &[u8],
    num_blocks: usize,
    mut block_file_offset: u64,
    utf16: bool,
) -> Result<Vec<KeyBlockMeta>, String> {
    let mut metas = Vec::with_capacity(num_blocks.min(info_bytes.len() / 16));
    let mut offset = 0usize;

    // In MDict v2.0, each string in the key block info is stored as:
    // u16 length (NOT counting the null terminator) + raw bytes + null terminator
    // The null terminator is 2 bytes for UTF-16, 1 byte for UTF-8.
    let null_size = if utf16 { 2 } else { 1 };

    for _ in 0..num_blocks {
        if offset
            .checked_add(8)
            .is_none_or(|end| end > info_bytes.len())
        {
            break;
        }
        let num_entries = u64::from_be_bytes(info_bytes[offset..offset + 8].try_into().unwrap());
        offset += 8;

        // First word: u16 length (excl. null) + bytes + null terminator
        if offset
            .checked_add(2)
            .is_none_or(|end| end > info_bytes.len())
        {
            break;
        }
        let first_len =
            u16::from_be_bytes(info_bytes[offset..offset + 2].try_into().unwrap()) as usize;
        offset += 2;
        let first_word = read_string_with_len(info_bytes, &mut offset, first_len, utf16);
        // Skip null terminator not counted in the stored length
        offset = offset.saturating_add(null_size).min(info_bytes.len());

        // Last word: u16 length (excl. null) + bytes + null terminator
        if offset
            .checked_add(2)
            .is_none_or(|end| end > info_bytes.len())
        {
            break;
        }
        let last_len =
            u16::from_be_bytes(info_bytes[offset..offset + 2].try_into().unwrap()) as usize;
        offset += 2;
        let last_word = read_string_with_len(info_bytes, &mut offset, last_len, utf16);
        // Skip null terminator
        offset = offset.saturating_add(null_size).min(info_bytes.len());

        if offset
            .checked_add(16)
            .is_none_or(|end| end > info_bytes.len())
        {
            break;
        }
        let comp_size_u64 = u64::from_be_bytes(info_bytes[offset..offset + 8].try_into().unwrap());
        let comp_size = checked_usize(comp_size_u64, "key block comp_size")?;
        offset += 8;
        let decomp_size_u64 =
            u64::from_be_bytes(info_bytes[offset..offset + 8].try_into().unwrap());
        let decomp_size = checked_usize(decomp_size_u64, "key block decomp_size")?;
        offset += 8;

        metas.push(KeyBlockMeta {
            first_word: first_word.into_boxed_str(),
            last_word: last_word.into_boxed_str(),
            comp_size,
            decomp_size,
            file_offset: block_file_offset,
            num_entries,
        });

        block_file_offset = block_file_offset
            .checked_add(comp_size_u64)
            .ok_or("MDX key block file offset overflow")?;
    }

    Ok(metas)
}

fn read_string_with_len(data: &[u8], offset: &mut usize, len: usize, utf16: bool) -> String {
    let end = offset.saturating_add(len).min(data.len());
    let slice = &data[*offset..end];
    *offset = end;

    if utf16 {
        let u16_vec: Vec<u16> = slice
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16_vec)
            .trim_matches('\0')
            .to_string()
    } else {
        String::from_utf8_lossy(slice)
            .trim_matches('\0')
            .to_string()
    }
}

fn parse_decompressed_key_block(data: &[u8], utf16: bool) -> Result<Vec<(String, u64)>, String> {
    let mut entries = Vec::new();
    let mut offset = 0usize;

    while offset.checked_add(8).is_some_and(|end| end < data.len()) {
        let record_offset = u64::from_be_bytes(data[offset..offset + 8].try_into().unwrap());
        offset += 8;

        let word = if utf16 {
            let start = offset;
            let mut end = start;
            while end + 1 < data.len() && !(data[end] == 0 && data[end + 1] == 0) {
                end += 2;
            }
            offset = (end + 2).min(data.len());
            let u16_vec: Vec<u16> = data[start..end]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            String::from_utf16_lossy(&u16_vec)
        } else {
            let start = offset;
            let mut end = start;
            while end < data.len() && data[end] != 0 {
                end += 1;
            }
            offset = (end + 1).min(data.len());
            String::from_utf8_lossy(&data[start..end]).to_string()
        };

        if !word.is_empty() {
            entries.push((word, record_offset));
        }
    }

    Ok(entries)
}

fn parse_record_block_metas(
    info_bytes: &[u8],
    num_blocks: usize,
    mut block_file_offset: u64,
) -> Result<Vec<RecordBlockMeta>, String> {
    let mut metas = Vec::with_capacity(num_blocks.min(info_bytes.len() / 16));
    let mut offset = 0usize;
    let mut accum_decomp_offset = 0u64;

    for _ in 0..num_blocks {
        if offset
            .checked_add(16)
            .is_none_or(|end| end > info_bytes.len())
        {
            break;
        }
        let comp_size_u64 = u64::from_be_bytes(info_bytes[offset..offset + 8].try_into().unwrap());
        let comp_size = checked_usize(comp_size_u64, "record block comp_size")?;
        offset += 8;
        let decomp_size_u64 =
            u64::from_be_bytes(info_bytes[offset..offset + 8].try_into().unwrap());
        let decomp_size = checked_usize(decomp_size_u64, "record block decomp_size")?;
        offset += 8;

        metas.push(RecordBlockMeta {
            comp_size,
            decomp_size,
            file_offset: block_file_offset,
            decomp_accum_offset: accum_decomp_offset,
        });

        block_file_offset = block_file_offset
            .checked_add(comp_size_u64)
            .ok_or("MDX record block file offset overflow")?;
        accum_decomp_offset = accum_decomp_offset
            .checked_add(decomp_size_u64)
            .ok_or("MDX decompressed offset overflow")?;
    }

    Ok(metas)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MdxEntryResult {
    pub term: Box<str>,
    pub html: Box<str>,
    pub dictionary_name: Box<str>,
}

// ─────────────────────────────────────────────────────────────────────────────
// DICTIONARY REGISTRY & TAURI COMMANDS
// ─────────────────────────────────────────────────────────────────────────────

fn mdx_dict_cache() -> &'static RwLock<HashMap<String, Arc<MdxDictionary>>> {
    static CACHE: OnceLock<RwLock<HashMap<String, Arc<MdxDictionary>>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn get_mdx_dictionary(app: &AppHandle, dict_id: &str) -> Result<Arc<MdxDictionary>, String> {
    if dict_id.is_empty()
        || dict_id == "."
        || dict_id == ".."
        || dict_id.contains(['/', '\\', '\0'])
    {
        return Err("Invalid dictionary id".to_string());
    }
    {
        let cache = mdx_dict_cache().read().unwrap_or_else(|e| e.into_inner());
        if let Some(dict) = cache.get(dict_id) {
            return Ok(dict.clone());
        }
    }

    let dict_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("dictionaries")
        .join(dict_id);

    // Look for `.mdx` file in dictionary directory
    let mdx_path = if dict_dir.is_file()
        && dict_dir.extension().and_then(|s| s.to_str()) == Some("mdx")
    {
        dict_dir
    } else {
        let mut found = None;
        if let Ok(entries) = std::fs::read_dir(&dict_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("mdx") {
                    found = Some(p);
                    break;
                }
            }
        }
        found.ok_or_else(|| format!("No .mdx file found in dictionary directory {dict_dir:?}"))?
    };

    let dict = Arc::new(MdxDictionary::open(&mdx_path)?);

    let mut cache = mdx_dict_cache().write().unwrap_or_else(|e| e.into_inner());
    cache.insert(dict_id.to_string(), dict.clone());

    Ok(dict)
}

/// Install and validate an MDict (`.mdx`) byte buffer into `app_data_dir/dictionaries/<id>/`.
pub(crate) fn install_mdx_bytes(
    app_data_dir: &Path,
    file_name: &str,
    bytes: &[u8],
) -> Result<(String, String, u64), String> {
    if bytes.is_empty() {
        return Err("MDict file is empty".to_string());
    }
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("dictionary")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect::<String>();
    let safe_name = if stem.is_empty() {
        "dictionary".to_string()
    } else {
        stem
    };

    let id = uuid::Uuid::new_v4().to_string();
    let dict_dir = app_data_dir.join("dictionaries").join(&id);
    std::fs::create_dir_all(&dict_dir).map_err(|e| {
        format!(
            "Failed to create dictionary directory {}: {e}",
            dict_dir.display()
        )
    })?;

    let mdx_file = dict_dir.join(format!("{safe_name}.mdx"));
    if let Err(e) = std::fs::write(&mdx_file, bytes) {
        let _ = std::fs::remove_dir_all(&dict_dir);
        return Err(format!("Failed to write MDX file: {e}"));
    }

    let dict = match MdxDictionary::open(&mdx_file) {
        Ok(dict) => dict,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dict_dir);
            return Err(e);
        }
    };

    let title = if dict.header.title.trim().is_empty() {
        safe_name
    } else {
        dict.header.title.trim().to_string()
    };

    Ok((id, title, bytes.len() as u64))
}

/// Tauri Command: Import an uploaded MDict `.mdx` dictionary into app storage.
#[tauri::command]
pub async fn mdx_import_bytes(
    app: AppHandle,
    filename: String,
    bytes: Vec<u8>,
) -> Result<serde_json::Value, String> {
    let app_for_task = app.clone();
    let (id, name, size_bytes) = tokio::task::spawn_blocking(move || {
        let app_data = app_for_task
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| PathBuf::from("."));
        install_mdx_bytes(&app_data, &filename, &bytes)
    })
    .await
    .map_err(|e| format!("MDX import task failed: {e}"))??;

    let manifest_key = format!("theorem-stardict:{id}:manifest");
    let manifest = serde_json::json!({
        "id": id,
        "name": name,
        "language": "en",
        "sizeBytes": size_bytes,
        "format": "mdx",
    });
    crate::database::sqlite_set_kv(
        app,
        manifest_key,
        serde_json::to_string(&manifest).map_err(|e| e.to_string())?,
    )?;

    Ok(serde_json::json!({
        "id": manifest["id"],
        "name": manifest["name"],
        "language": manifest["language"],
        "sizeBytes": size_bytes,
    }))
}

/// Tauri Command: Lookup word across installed MDX dictionaries
#[tauri::command]
pub async fn mdx_lookup(
    app: AppHandle,
    dictionary_ids: Vec<String>,
    term: String,
) -> Result<Box<[MdxEntryResult]>, String> {
    tokio::task::spawn_blocking(move || {
        let mut results = Vec::new();
        for id in dictionary_ids {
            if let Ok(dict) = get_mdx_dictionary(&app, &id) {
                if let Ok(Some(entry)) = dict.lookup(&term) {
                    results.push(entry);
                }
            }
        }
        Ok(results.into_boxed_slice())
    })
    .await
    .map_err(|e| format!("MDX lookup task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    #[test]
    fn test_extract_xml_attr() {
        let sample = r#"<Dictionary GeneratedByEngineVersion="2.0" RequiredEngineVersion="2.0" Format="Html" Title="English Wiktionary" Encoding="UTF-8"/>"#;
        assert_eq!(
            extract_xml_attr(sample, "Title").as_deref(),
            Some("English Wiktionary")
        );
        assert_eq!(extract_xml_attr(sample, "Format").as_deref(), Some("Html"));
        assert_eq!(
            extract_xml_attr(sample, "GeneratedByEngineVersion").as_deref(),
            Some("2.0")
        );
    }

    fn zlib_compress_with_header(data: &[u8]) -> Vec<u8> {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data).unwrap();
        let comp = encoder.finish().unwrap();

        let mut out = Vec::with_capacity(8 + comp.len());
        out.extend_from_slice(&[0x02, 0x00, 0x00, 0x00]); // 4-byte zlib type flag
        out.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // 4-byte checksum placeholder
        out.extend_from_slice(&comp);
        out
    }

    #[test]
    fn test_synthetic_mdx_lookup() {
        let temp_dir = tempfile::tempdir().unwrap();
        let mdx_path = temp_dir.path().join("test.mdx");
        write_synthetic_mdx(&mdx_path);

        // 4. Test MdxDictionary
        let dict = MdxDictionary::open(&mdx_path).unwrap();
        assert_eq!(&*dict.header.title, "Synthetic Comprehensive Wiktionary");
        assert_eq!(dict.header.num_entries, 3);

        // Exact match
        let res_epiphany = dict.lookup("epiphany").unwrap().unwrap();
        assert!(res_epiphany.html.contains("revelation or insight"));

        // Case insensitive match
        let res_upper = dict.lookup("Ephemeral").unwrap().unwrap();
        assert!(res_upper.html.contains("Lasting for a very short time"));

        // Punctuation match
        let res_punct = dict.lookup("\"ephemeral,\"").unwrap().unwrap();
        assert!(res_punct.html.contains("Lasting for a very short time"));

        // @@@LINK= redirect match
        let res_redir = dict.lookup("epiphanies").unwrap().unwrap();
        assert!(res_redir.html.contains("revelation or insight"));

        // Unknown word
        let res_none = dict.lookup("nonexistentwordxyz").unwrap();
        assert!(res_none.is_none());
    }

    #[test]
    fn lookup_survives_a_poisoned_record_cache() {
        // A panic while a thread held the record-block cache poisons its mutex.
        // Lookups must keep working instead of panicking on every later call.
        let temp_dir = tempfile::tempdir().unwrap();
        let mdx_path = temp_dir.path().join("poisoned.mdx");
        write_synthetic_mdx(&mdx_path);
        let dict = Arc::new(MdxDictionary::open(&mdx_path).unwrap());

        let poisoner = Arc::clone(&dict);
        let joined = std::thread::spawn(move || {
            let _guard = poisoner.record_lru.lock().unwrap();
            panic!("simulated panic while holding the record cache");
        })
        .join();
        assert!(joined.is_err());
        assert!(dict.record_lru.is_poisoned());

        let res = dict.lookup("epiphany").unwrap().unwrap();
        assert!(res.html.contains("revelation or insight"));
        let res = dict.lookup("ephemeral").unwrap().unwrap();
        assert!(res.html.contains("Lasting for a very short time"));
    }

    /// Writes a three-entry MDX (ephemeral, epiphany, and an `epiphanies`
    /// redirect to epiphany) to `mdx_path`.
    fn write_synthetic_mdx(mdx_path: &std::path::Path) {
        let mut file_bytes = Vec::new();

        // 1. Header
        let header_xml = "<Dictionary GeneratedByEngineVersion=\"2.0\" Format=\"Html\" Title=\"Synthetic Comprehensive Wiktionary\" Encoding=\"UTF-8\"/>\0";
        let header_raw = header_xml.as_bytes();
        file_bytes.extend_from_slice(&(header_raw.len() as u32).to_be_bytes());
        file_bytes.extend_from_slice(header_raw);
        file_bytes.extend_from_slice(&[0u8; 4]); // 4-byte Adler32 placeholder

        // 2. Prepare Record Blocks
        let def_epiphany = "<div><span class=\"pos\">noun</span><p>A moment of sudden revelation or insight.</p></div>\0";
        let def_ephemeral = "<div><span class=\"pos\">adjective</span><p>Lasting for a very short time.</p></div>\0";
        let def_redirect = "@@@LINK=epiphany\0";

        let mut record_raw = Vec::new();
        let off_ephemeral = record_raw.len();
        record_raw.extend_from_slice(def_ephemeral.as_bytes());

        let off_epiphany = record_raw.len();
        record_raw.extend_from_slice(def_epiphany.as_bytes());

        let off_epiphanies = record_raw.len();
        record_raw.extend_from_slice(def_redirect.as_bytes());

        let comp_record_block = zlib_compress_with_header(&record_raw);

        // 3. Prepare Keyword Blocks
        let mut key_block_raw = Vec::new();
        key_block_raw.extend_from_slice(&(off_ephemeral as u64).to_be_bytes());
        key_block_raw.extend_from_slice(b"ephemeral\0");
        key_block_raw.extend_from_slice(&(off_epiphanies as u64).to_be_bytes());
        key_block_raw.extend_from_slice(b"epiphanies\0");
        key_block_raw.extend_from_slice(&(off_epiphany as u64).to_be_bytes());
        key_block_raw.extend_from_slice(b"epiphany\0");

        let comp_key_block = zlib_compress_with_header(&key_block_raw);

        // Prepare Key Block Info (UTF-8 format):
        // u64 num_entries, u16 first_len (excl null), bytes, \0, u16 last_len (excl null), bytes, \0, u64 comp, u64 decomp
        let mut key_info_raw = Vec::new();
        key_info_raw.extend_from_slice(&3u64.to_be_bytes()); // num_entries in block
        key_info_raw.extend_from_slice(&9u16.to_be_bytes()); // first word len (excl null)
        key_info_raw.extend_from_slice(b"ephemeral");
        key_info_raw.push(0u8); // null terminator (NOT counted in length)
        key_info_raw.extend_from_slice(&8u16.to_be_bytes()); // last word len (excl null)
        key_info_raw.extend_from_slice(b"epiphany");
        key_info_raw.push(0u8); // null terminator
        key_info_raw.extend_from_slice(&(comp_key_block.len() as u64).to_be_bytes());
        key_info_raw.extend_from_slice(&(key_block_raw.len() as u64).to_be_bytes());

        let comp_key_info = zlib_compress_with_header(&key_info_raw);

        // Write Keyword Section Header
        file_bytes.extend_from_slice(&1u64.to_be_bytes()); // num_key_blocks
        file_bytes.extend_from_slice(&3u64.to_be_bytes()); // num_entries
        file_bytes.extend_from_slice(&(key_info_raw.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&(comp_key_info.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&(comp_key_block.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&[0u8; 4]); // checksum
        file_bytes.extend_from_slice(&comp_key_info);
        file_bytes.extend_from_slice(&comp_key_block);

        // Record Block Info is RAW (not zlib compressed): sequential u64 comp, u64 decomp per block
        let mut rec_info_raw = Vec::new();
        rec_info_raw.extend_from_slice(&(comp_record_block.len() as u64).to_be_bytes());
        rec_info_raw.extend_from_slice(&(record_raw.len() as u64).to_be_bytes());

        // Write Record Section Header
        file_bytes.extend_from_slice(&1u64.to_be_bytes()); // num_record_blocks
        file_bytes.extend_from_slice(&3u64.to_be_bytes()); // num_records
        file_bytes.extend_from_slice(&(rec_info_raw.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&(comp_record_block.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&rec_info_raw); // raw, NOT compressed
        file_bytes.extend_from_slice(&comp_record_block);

        std::fs::write(mdx_path, file_bytes).unwrap();
    }

    #[test]
    fn test_mdx_case_overlapping_blocks_fallback() {
        // Regression: key blocks are byte-ordered (uppercase ranges precede
        // lowercase), so lowercased block ranges overlap. A lowercase query can
        // binary-search into an uppercase block whose lowered range contains it
        // (e.g. "attribute" in [Arshakians..Azbill]) while the key lives in a
        // lowercase block. Lookup must fall back to the overlapping blocks.
        let temp_dir = tempfile::tempdir().unwrap();
        let mdx_path = temp_dir.path().join("overlap.mdx");

        // (block keys in file order; each key gets its own record)
        let blocks: Vec<Vec<(&str, &str)>> = vec![
            vec![
                ("apple", "<div>apple def\0"),
                ("attribute", "<div>attribute def\0"),
                ("azalea", "<div>azalea def\0"),
            ],
            vec![
                ("Arshakians", "<div>arshakians def\0"),
                ("Azbill", "<div>azbill def\0"),
            ],
            vec![("band", "<div>band def\0"), ("bzzz", "<div>bzzz def\0")],
        ];

        let mut file_bytes = Vec::new();
        let header_xml = "<Dictionary GeneratedByEngineVersion=\"2.0\" Format=\"Html\" Title=\"Overlap\" Encoding=\"UTF-8\"/>\0";
        let header_raw = header_xml.as_bytes();
        file_bytes.extend_from_slice(&(header_raw.len() as u32).to_be_bytes());
        file_bytes.extend_from_slice(header_raw);
        file_bytes.extend_from_slice(&[0u8; 4]);

        // Records first (single record block) to learn offsets.
        let mut record_raw = Vec::new();
        let mut key_entries: Vec<Vec<(String, usize)>> = Vec::new();
        for block in &blocks {
            let mut entries = Vec::new();
            for (word, def) in block {
                let off = record_raw.len();
                record_raw.extend_from_slice(def.as_bytes());
                entries.push((word.to_string(), off));
            }
            key_entries.push(entries);
        }
        let comp_record_block = zlib_compress_with_header(&record_raw);

        // Keyword blocks + info.
        let mut key_info_raw = Vec::new();
        let mut comp_key_blocks = Vec::new();
        let mut total_entries = 0u64;
        for entries in &key_entries {
            let mut raw = Vec::new();
            for (word, off) in entries {
                raw.extend_from_slice(&(*off as u64).to_be_bytes());
                raw.extend_from_slice(word.as_bytes());
                raw.push(0u8);
            }
            total_entries += entries.len() as u64;
            let comp = zlib_compress_with_header(&raw);
            key_info_raw.extend_from_slice(&(entries.len() as u64).to_be_bytes());
            let first = &entries.first().unwrap().0;
            key_info_raw.extend_from_slice(&(first.len() as u16).to_be_bytes());
            key_info_raw.extend_from_slice(first.as_bytes());
            key_info_raw.push(0u8);
            let last = &entries.last().unwrap().0;
            key_info_raw.extend_from_slice(&(last.len() as u16).to_be_bytes());
            key_info_raw.extend_from_slice(last.as_bytes());
            key_info_raw.push(0u8);
            key_info_raw.extend_from_slice(&(comp.len() as u64).to_be_bytes());
            key_info_raw.extend_from_slice(&(raw.len() as u64).to_be_bytes());
            comp_key_blocks.push(comp);
        }
        let comp_key_info = zlib_compress_with_header(&key_info_raw);
        let key_blocks_total: usize = comp_key_blocks.iter().map(|b| b.len()).sum();

        file_bytes.extend_from_slice(&(blocks.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&total_entries.to_be_bytes());
        file_bytes.extend_from_slice(&(key_info_raw.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&(comp_key_info.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&(key_blocks_total as u64).to_be_bytes());
        file_bytes.extend_from_slice(&[0u8; 4]);
        file_bytes.extend_from_slice(&comp_key_info);
        for comp in &comp_key_blocks {
            file_bytes.extend_from_slice(comp);
        }

        let mut rec_info_raw = Vec::new();
        rec_info_raw.extend_from_slice(&(comp_record_block.len() as u64).to_be_bytes());
        rec_info_raw.extend_from_slice(&(record_raw.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&1u64.to_be_bytes());
        file_bytes.extend_from_slice(&total_entries.to_be_bytes());
        file_bytes.extend_from_slice(&(rec_info_raw.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&(comp_record_block.len() as u64).to_be_bytes());
        file_bytes.extend_from_slice(&rec_info_raw);
        file_bytes.extend_from_slice(&comp_record_block);

        std::fs::write(&mdx_path, file_bytes).unwrap();

        let dict = MdxDictionary::open(&mdx_path).unwrap();
        assert_eq!(dict.key_blocks.len(), 3);

        // Binary search lands on the uppercase block first; fallback must
        // still find the lowercase key.
        let res = dict.lookup("attribute").unwrap().unwrap();
        assert!(res.html.contains("attribute def"));
        let res_cap = dict.lookup("Attribute").unwrap().unwrap();
        assert!(res_cap.html.contains("attribute def"));

        // Neighbors in every block keep working.
        assert!(dict
            .lookup("Arshakians")
            .unwrap()
            .unwrap()
            .html
            .contains("arshakians"));
        assert!(dict
            .lookup("band")
            .unwrap()
            .unwrap()
            .html
            .contains("band def"));
        assert!(dict
            .lookup("azalea")
            .unwrap()
            .unwrap()
            .html
            .contains("azalea def"));

        // True miss stays a miss.
        assert!(dict.lookup("nonexistentwordxyz").unwrap().is_none());
    }

    #[test]
    fn test_real_mdx_file_lookup_if_present() {
        let real_path = std::path::PathBuf::from("/home/sapiens/.local/share/work.fundamentals.theorem/dictionaries/4d500fc1-6d19-4d17-86a0-beaccdd73297/dict-en-en.mdx");
        if !real_path.exists() {
            return;
        }
        let dict = MdxDictionary::open(&real_path).expect("Failed to open real MDX dictionary");
        println!("Loaded MDX Title: {}", dict.header.title);
        println!("Loaded MDX Version: {}", dict.header.version);
        println!("Loaded MDX Format: {}", dict.header.format);
        println!("Loaded MDX Num Key Blocks: {}", dict.key_blocks.len());
        println!("Loaded MDX Num Record Blocks: {}", dict.record_blocks.len());

        let res = dict.lookup("epiphany").expect("Lookup epiphany error");
        println!("Lookup 'epiphany' result: {:?}", res);
        assert!(
            res.is_some(),
            "Expected 'epiphany' to be found in Wiktionary"
        );
    }
}
