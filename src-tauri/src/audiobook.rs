//! Companion audiobook metadata parser — durations and chapter markers for
//! DRM-free `.m4b`/`.m4a` and `.mp3` files attached to books (audiobook plan,
//! section 3).
//!
//! M4B chapters live in a QuickTime *chapter text track* referenced from the
//! audio track's `udta.chap` atom; [`chapters_from_moov`] keeps the existing
//! chapter-track behavior. Nero chapter lists use mp4ameta. Nothing is
//! decoded — only box metadata and small text samples are read.

use serde::Serialize;
use std::io::{Read, Seek, SeekFrom};

#[derive(Serialize)]
pub struct AudiobookChapter {
    pub id: Box<str>,
    pub title: Box<str>,
    pub start_sec: f64,
    pub end_sec: f64,
}

#[derive(Serialize)]
pub struct AudiobookMetadata {
    pub format: Box<str>,
    /// Total duration in seconds (0 when the container doesn't report one;
    /// the frontend corrects it from the decoded audio element)
    pub duration_sec: f64,
    pub title: Option<Box<str>>,
    pub author: Option<Box<str>>,
    /// Cover art as a data URL, when the file embeds any
    pub cover_data_url: Option<Box<str>>,
    pub chapters: Box<[AudiobookChapter]>,
}

/// std-only base64 (no extra crate): covers are at most a few MB and this
/// runs once per attach.
fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

// ── Minimal QuickTime box walking ────────────────────────────────────────────

/// Recursively find the first descendant box with `kind` under `moov`.
fn find_box(data: &[u8], path: &[&str]) -> Option<(usize, usize)> {
    let (kind, rest) = path.split_first()?;
    let mut pos = 0usize;
    while pos + 8 <= data.len() {
        let size = u32::from_be_bytes(data[pos..pos + 4].try_into().ok()?) as usize;
        let box_kind = &data[pos + 4..pos + 8];
        let (body_start, body_end) = match size {
            0 => (pos + 8, data.len()),
            1 => {
                if pos + 16 > data.len() {
                    break;
                }
                let large = u64::from_be_bytes(data[pos + 8..pos + 16].try_into().ok()?);
                let avail = (data.len() - pos) as u64;
                let bounded = large.min(avail) as usize;
                (pos + 16, pos + bounded)
            }
            s => {
                let end = pos.checked_add(s)?;
                (pos + 8, end)
            }
        };
        if body_start > body_end || body_end > data.len() {
            break;
        }
        if box_kind == kind.as_bytes() {
            return if rest.is_empty() {
                Some((body_start, body_end))
            } else {
                find_box(&data[body_start..body_end], rest)
                    .map(|(s, e)| (body_start + s, body_start + e))
            };
        }
        pos = body_end;
    }
    None
}

/// Iterate direct child boxes of a container atom body.
fn child_boxes(data: &[u8]) -> Vec<(&[u8], usize, usize)> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos + 8 <= data.len() {
        let size = u32::from_be_bytes(data[pos..pos + 4].try_into().unwrap_or([0; 4])) as usize;
        let kind = &data[pos + 4..pos + 8];
        let (body_start, body_end) = match size {
            0 => (pos + 8, data.len()),
            1 => {
                if pos + 16 > data.len() {
                    break;
                }
                let large =
                    u64::from_be_bytes(data[pos + 8..pos + 16].try_into().unwrap_or([0; 8]));
                let avail = (data.len() - pos) as u64;
                let bounded = large.min(avail) as usize;
                (pos + 16, pos + bounded)
            }
            s => match pos.checked_add(s) {
                Some(end) => (pos + 8, end),
                None => break,
            },
        };
        if body_start > body_end || body_end > data.len() {
            break;
        }
        out.push((kind, body_start, body_end));
        pos = body_end;
    }
    out
}

fn be_u32(data: &[u8], off: usize) -> Option<u32> {
    data.get(off..off + 4)
        .and_then(|b| b.try_into().ok())
        .map(u32::from_be_bytes)
}

fn be_u64(data: &[u8], off: usize) -> Option<u64> {
    data.get(off..off + 8)
        .and_then(|b| b.try_into().ok())
        .map(u64::from_be_bytes)
}

/// Extract track id from a `tkhd` body (v0 and v1 share the id position).
fn tkhd_track_id(data: &[u8]) -> Option<u32> {
    be_u32(data, 12)
}

/// Timescale + duration from an `mdhd` body.
fn mdhd_timescale_duration(data: &[u8]) -> (u32, u64) {
    let version = data.first().copied().unwrap_or(0);
    if version == 1 {
        (be_u32(data, 20).unwrap_or(0), be_u64(data, 24).unwrap_or(0))
    } else {
        (
            be_u32(data, 12).unwrap_or(0),
            u64::from(be_u32(data, 16).unwrap_or(0)),
        )
    }
}

/// One entry of the sample table: absolute file offset + size + start time.
struct SampleEntry {
    offset: u64,
    size: u64,
    start: u64,
}

const MAX_AUDIOBOOK_SAMPLES: usize = 10_000_000;

/// Expand stts/stsc/stsz/stco/co64 into per-sample (offset, size, start).
fn expand_sample_table(
    stts: &[u8],
    stsc: &[u8],
    stsz: &[u8],
    stco: &[u8],
    co64: &[u8],
) -> Vec<SampleEntry> {
    // Time-to-sample: cumulative start per sample.
    let stts_entries = be_u32(stts, 4).unwrap_or(0) as usize;
    let max_stts_entries = stts.len().saturating_sub(8) / 8;
    if stts_entries > max_stts_entries {
        return Vec::new();
    }
    let mut starts: Vec<u64> = Vec::new();
    let mut t: u64 = 0;
    for i in 0..stts_entries {
        let base = 8 + i * 8;
        let count = be_u32(stts, base).unwrap_or(0) as usize;
        let delta = be_u32(stts, base + 4).unwrap_or(0);
        if starts.len().saturating_add(count) > MAX_AUDIOBOOK_SAMPLES {
            return Vec::new();
        }
        for _ in 0..count {
            starts.push(t);
            t = t.saturating_add(u64::from(delta));
        }
    }

    // Sample sizes (uniform or table).
    let uniform = be_u32(stsz, 4).unwrap_or(0);
    let sample_count = be_u32(stsz, 8).unwrap_or(0) as usize;
    if sample_count > MAX_AUDIOBOOK_SAMPLES {
        return Vec::new();
    }
    if uniform == 0 && sample_count > stsz.len().saturating_sub(12) / 4 {
        return Vec::new();
    }
    // Even for uniform sample size, sample_count cannot meaningfully exceed `stts` starts.
    let bounded_count = if uniform != 0 {
        sample_count.min(starts.len())
    } else {
        sample_count
    };
    let sizes: Vec<u64> = if uniform != 0 {
        vec![u64::from(uniform); bounded_count]
    } else {
        (0..bounded_count)
            .map(|i| u64::from(be_u32(stsz, 12 + i * 4).unwrap_or(0)))
            .collect()
    };

    // Chunk offsets.
    let is_co64 = co64.len() >= 8;
    let (offset_box, off_base, entry_width) = if is_co64 {
        (co64, 8, 8usize)
    } else {
        (stco, 8, 4usize)
    };
    let chunk_count = be_u32(offset_box, 4).unwrap_or(0) as usize;
    if chunk_count > MAX_AUDIOBOOK_SAMPLES
        || chunk_count > offset_box.len().saturating_sub(off_base) / entry_width
    {
        return Vec::new();
    }
    let chunk_offsets: Vec<u64> = (0..chunk_count)
        .map(|i| {
            if is_co64 {
                be_u64(offset_box, off_base + i * 8).unwrap_or(0)
            } else {
                u64::from(be_u32(offset_box, off_base + i * 4).unwrap_or(0))
            }
        })
        .collect();

    // Sample-to-chunk: walk runs of (first_chunk, samples_per_chunk).
    let stsc_entries = be_u32(stsc, 4).unwrap_or(0) as usize;
    let max_stsc_entries = stsc.len().saturating_sub(8) / 12;
    if stsc_entries > max_stsc_entries {
        return Vec::new();
    }
    let mut samples_per_chunk: Vec<u64> = vec![0; chunk_count.max(1)];
    for i in 0..stsc_entries {
        let base = 8 + i * 12;
        let first_chunk = be_u32(stsc, base).unwrap_or(1).max(1) as usize;
        let spc = u64::from(be_u32(stsc, base + 4).unwrap_or(0));
        let last_chunk = stsc_entries
            .checked_sub(i + 1)
            .and_then(|_| be_u32(stsc, base + 12).map(|v| (v as usize).saturating_sub(1)))
            .unwrap_or(chunk_count);
        for c in first_chunk.saturating_sub(1)..last_chunk.min(chunk_count) {
            if samples_per_chunk.get(c).map(|v| *v == 0).unwrap_or(true) {
                if let Some(slot) = samples_per_chunk.get_mut(c) {
                    *slot = spc;
                }
            }
        }
    }

    // Walk chunks, assigning (offset, size, start) per sample.
    let mut out = Vec::with_capacity(sizes.len().min(starts.len()));
    let mut sample_idx = 0usize;
    for (chunk_idx, &chunk_offset) in chunk_offsets.iter().enumerate() {
        let spc = samples_per_chunk.get(chunk_idx).copied().unwrap_or(0);
        let mut cursor = chunk_offset;
        for _ in 0..spc {
            if sample_idx >= sizes.len() || sample_idx >= starts.len() {
                return out;
            }
            out.push(SampleEntry {
                offset: cursor,
                size: sizes[sample_idx],
                start: starts[sample_idx],
            });
            cursor = cursor.saturating_add(sizes[sample_idx]);
            sample_idx += 1;
        }
    }
    out
}

/// Decode one QuickTime text sample: 2-byte big-endian length prefix, then
/// UTF-8 text (often with a BOM and/or trailing NUL).
fn chapter_title_from_sample(bytes: &[u8]) -> Option<String> {
    let mut text = if bytes.len() >= 2 {
        let len = u16::from_be_bytes([bytes[0], bytes[1]]) as usize;
        let end = (2 + len).min(bytes.len());
        &bytes[2..end]
    } else {
        return None;
    };
    text = text.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(text);
    let end = text.iter().position(|&b| b == 0).unwrap_or(text.len());
    let title = String::from_utf8_lossy(&text[..end]).trim().to_string();
    if title.is_empty() {
        None
    } else {
        Some(title)
    }
}

/// Walk the `moov` box for the chapter track referenced by `udta.chap` and
/// read its sample table. Returns chapters in file order.
fn chapters_from_moov(file: &mut std::fs::File, audio_duration_sec: f64) -> Vec<AudiobookChapter> {
    let mut chapters = Vec::new();
    let moov = match read_top_box(file, b"moov") {
        Some(m) => m,
        None => return chapters,
    };

    // Locate the audio track's `chap` reference (chapter track id).
    let mut chapter_track_id: Option<u32> = None;
    let mut text_track_fallback: Option<u32> = None;
    for (kind, s, e) in child_boxes(&moov) {
        if kind != b"trak" {
            continue;
        }
        let trak = &moov[s..e];
        let handler = find_box(trak, &["mdia", "hdlr"]).and_then(|(s, e)| {
            trak.get(s..e)
                .and_then(|b| b.get(8..12))
                .map(|h| h.to_vec())
        });
        let track_id = find_box(trak, &["tkhd"])
            .and_then(|(s, e)| trak.get(s..e))
            .and_then(tkhd_track_id);
        if handler.as_deref() == Some(b"soun".as_slice()) {
            if track_id.is_some() {
                if let Some((cs, ce)) = find_box(trak, &["udta", "chap"]) {
                    if let Some(bytes) = trak.get(cs..ce) {
                        if bytes.len() >= 4 {
                            chapter_track_id =
                                Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]));
                        }
                    }
                }
            }
        } else if track_id.is_some()
            && text_track_fallback.is_none()
            && matches!(handler.as_deref(), Some(h) if h == b"text" || h == b"sbtl")
        {
            text_track_fallback = track_id;
        }
    }
    let chapter_track_id = chapter_track_id.or(text_track_fallback);
    let Some(chapter_track_id) = chapter_track_id else {
        return chapters;
    };

    // Parse the chapter track's sample table.
    let mut timescale = 600u64;
    let mut tables: Option<Vec<SampleEntry>> = None;
    for (kind, s, e) in child_boxes(&moov) {
        if kind != b"trak" {
            continue;
        }
        let trak = &moov[s..e];
        let track_id = find_box(trak, &["tkhd"])
            .and_then(|(s, e)| trak.get(s..e))
            .and_then(tkhd_track_id);
        if track_id != Some(chapter_track_id) {
            continue;
        }
        if let Some((s, e)) = find_box(trak, &["mdia", "mdhd"]) {
            if let Some(mdhd) = trak.get(s..e) {
                let (ts, _dur) = mdhd_timescale_duration(mdhd);
                if ts > 0 {
                    timescale = u64::from(ts);
                }
            }
        }
        let stbl = find_box(trak, &["mdia", "minf", "stbl"])
            .and_then(|(s, e)| trak.get(s..e).map(|b| b.to_vec()));
        if let Some(stbl) = stbl {
            let grab = |name: &str| -> Vec<u8> {
                find_box(&stbl, &[name])
                    .and_then(|(s, e)| stbl.get(s..e).map(|b| b.to_vec()))
                    .unwrap_or_default()
            };
            let stts = grab("stts");
            let stsc = grab("stsc");
            let stsz = grab("stsz");
            let stco = grab("stco");
            let co64 = grab("co64");
            tables = Some(expand_sample_table(&stts, &stsc, &stsz, &stco, &co64));
        }
        break;
    }
    let Some(samples) = tables else {
        return chapters;
    };

    // Read each text sample from the file and turn it into a chapter.
    for (idx, sample) in samples.iter().enumerate() {
        if sample.size == 0 || sample.size > 4096 {
            continue;
        }
        let mut buf = vec![0u8; sample.size as usize];
        if file.seek(SeekFrom::Start(sample.offset)).is_err() || file.read_exact(&mut buf).is_err()
        {
            continue;
        }
        let title =
            chapter_title_from_sample(&buf).unwrap_or_else(|| format!("Chapter {}", idx + 1));
        let start_sec = sample.start as f64 / timescale as f64;
        // End = next chapter's start; last chapter ends with the audio.
        let end_sec = samples
            .get(idx + 1)
            .map(|next| next.start as f64 / timescale as f64)
            .filter(|end| *end > start_sec)
            .unwrap_or(audio_duration_sec.max(start_sec + 1.0));
        chapters.push(AudiobookChapter {
            id: format!("ch-{idx:03}").into_boxed_str(),
            title: title.into_boxed_str(),
            start_sec,
            end_sec,
        });
    }

    chapters
}

/// Read the body of a top-level box by kind, seeking through the file. The
/// moov box is small relative to the audio data, so buffering it is fine.
fn read_top_box(file: &mut std::fs::File, kind: &[u8; 4]) -> Option<Vec<u8>> {
    let file_len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut pos = 0u64;
    loop {
        let min_end = pos.checked_add(8)?;
        if min_end > file_len {
            return None;
        }
        file.seek(SeekFrom::Start(pos)).ok()?;
        let mut header = [0u8; 8];
        file.read_exact(&mut header).ok()?;
        let size = u32::from_be_bytes(header[..4].try_into().ok()?) as u64;
        let box_kind: [u8; 4] = header[4..].try_into().ok()?;
        let (body_start, body_size) = match size {
            0 => (min_end, file_len.checked_sub(min_end)?),
            1 => {
                let large_start = pos.checked_add(16)?;
                if large_start > file_len {
                    return None;
                }
                let mut large = [0u8; 8];
                file.read_exact(&mut large).ok()?;
                let s = u64::from_be_bytes(large);
                (large_start, s.checked_sub(16)?)
            }
            // A size below the 8-byte header is corrupt; bail out instead of wrapping.
            s => (min_end, s.checked_sub(8)?),
        };
        let box_end = body_start.checked_add(body_size)?;
        if box_end > file_len {
            return None;
        }
        if &box_kind == kind {
            if body_size > 64 * 1024 * 1024 {
                return None;
            }
            file.seek(SeekFrom::Start(body_start)).ok()?;
            let mut buf = vec![0u8; body_size as usize];
            file.read_exact(&mut buf).ok()?;
            return Some(buf);
        }
        pos = if size == 0 { file_len } else { box_end };
    }
}

fn parse_m4b(path: &str) -> Result<AudiobookMetadata, String> {
    let tagged = mp4ameta::Tag::read_from_path(path)
        .map_err(|e| format!("Failed to read M4B atoms: {e}"))?;

    let duration_sec = tagged.duration().as_secs_f64();
    let cover_data_url = tagged.artwork().map(|img| {
        let mime = if img.fmt.is_png() {
            "image/png"
        } else if img.fmt.is_bmp() {
            "image/bmp"
        } else {
            "image/jpeg"
        };
        format!("data:{mime};base64,{}", base64_encode(img.data))
    });

    let mut file = std::fs::File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
    let mut chapters = chapters_from_moov(&mut file, duration_sec);
    if chapters.is_empty() {
        chapters = nero_chapters(tagged.chapter_list(), duration_sec);
    }

    Ok(AudiobookMetadata {
        format: "m4b".into(),
        duration_sec,
        title: tagged.title().map(|s| s.to_string().into_boxed_str()),
        author: tagged.artist().map(|s| s.to_string().into_boxed_str()),
        cover_data_url: cover_data_url.map(|s| s.into_boxed_str()),
        chapters: chapters.into_boxed_slice(),
    })
}

/// mp4ameta reads Nero chpl starts in 100ns units by default. Preserve the
/// existing QuickTime chapter-track precedence when both formats are present.
fn nero_chapters(chapters: &[mp4ameta::Chapter], duration: f64) -> Vec<AudiobookChapter> {
    let mut chapters: Vec<_> = chapters
        .iter()
        .filter(|chapter| duration <= 0.0 || chapter.start.as_secs_f64() < duration)
        .collect();
    chapters.sort_by_key(|chapter| chapter.start);
    chapters.dedup_by_key(|chapter| chapter.start);
    chapters
        .iter()
        .enumerate()
        .map(|(index, chapter)| {
            let start = chapter.start.as_secs_f64();
            AudiobookChapter {
                id: format!("ch{index}").into_boxed_str(),
                title: chapter.title.clone().into_boxed_str(),
                start_sec: start,
                end_sec: chapters
                    .get(index + 1)
                    .map_or(duration.max(start), |next| next.start.as_secs_f64()),
            }
        })
        .collect()
}

fn parse_mp3(path: &str) -> Result<AudiobookMetadata, String> {
    use id3::TagLike;

    // Untagged MP3s are common; only a genuinely unreadable file is an error.
    let tag = match id3::Tag::read_from_path(path) {
        Ok(tag) => tag,
        Err(e) if matches!(e.kind, id3::ErrorKind::NoTag) => id3::Tag::new(),
        Err(e) => return Err(format!("Failed to read ID3 tags: {e}")),
    };

    // ID3v2 chapters arrive as CHAP frames (times in milliseconds).
    let chapters: Vec<AudiobookChapter> = tag
        .chapters()
        .enumerate()
        .map(|(idx, chap)| AudiobookChapter {
            id: format!("ch-{idx:03}").into_boxed_str(),
            title: chap.element_id.trim().to_string().into_boxed_str(),
            start_sec: ms_to_sec(u64::from(chap.start_time)),
            end_sec: ms_to_sec(u64::from(chap.end_time)),
        })
        .collect();

    // Prefer the real stream length (Xing/VBRI frame count, else constant-bitrate
    // estimate); fall back to the last chapter end. The player still corrects it
    // from the decoded audio element.
    let duration_sec = mp3_duration_sec(path)
        .or_else(|| chapters.last().map(|c| c.end_sec))
        .unwrap_or(0.0);

    let cover_data_url = tag.pictures().next().and_then(|pic| {
        let mime = pic
            .mime_type
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !matches!(
            mime.as_str(),
            "image/jpeg"
                | "image/jpg"
                | "image/png"
                | "image/webp"
                | "image/gif"
                | "image/bmp"
                | "image/avif"
        ) {
            return None;
        }
        Some(format!("data:{mime};base64,{}", base64_encode(&pic.data)).into_boxed_str())
    });

    Ok(AudiobookMetadata {
        format: "mp3".into(),
        duration_sec,
        title: tag.title().map(|s| s.to_string().into_boxed_str()),
        author: tag.artist().map(|s| s.to_string().into_boxed_str()),
        cover_data_url,
        chapters: chapters.into_boxed_slice(),
    })
}

const MPEG1_BITRATES: [[u32; 14]; 3] = [
    [
        32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448,
    ],
    [
        32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384,
    ],
    [
        32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
    ],
];
const MPEG2_BITRATES: [[u32; 14]; 3] = [
    [
        32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256,
    ],
    [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
];

/// Duration of an MP3 stream without decoding it: the Xing/Info or VBRI frame
/// count when present, otherwise `audio bytes * 8 / bitrate` for constant bitrate.
fn mp3_duration_sec(path: &str) -> Option<f64> {
    let mut file = std::fs::File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    let mut head = [0u8; 10];
    file.read_exact(&mut head).ok()?;
    let mut start = 0u64;
    if &head[..3] == b"ID3" {
        let size = head[6..10]
            .iter()
            .fold(0u64, |acc, b| (acc << 7) | u64::from(b & 0x7f));
        start = 10 + size + if head[5] & 0x10 != 0 { 10 } else { 0 };
    }
    // Skip padding/garbage up to the first valid frame header (bounded scan).
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut window = vec![0u8; 64 * 1024];
    let read = file.read(&mut window).ok()?;
    let window = &window[..read];
    let (offset, header) = (0..window.len().saturating_sub(4)).find_map(|i| {
        let h = u32::from_be_bytes(window[i..i + 4].try_into().ok()?);
        Mp3Header::parse(h).map(|parsed| (i, parsed))
    })?;
    let frame_start = start + offset as u64;

    let side_info = match (header.mpeg1, header.mono) {
        (true, false) => 32,
        (true, true) | (false, false) => 17,
        (false, true) => 9,
    };
    let crc = if header.protected { 2 } else { 0 };
    let xing_at = offset + 4 + crc + side_info;
    let vbri_at = offset + 4 + 32;
    let frames = window
        .get(xing_at..xing_at + 12)
        .filter(|b| &b[..4] == b"Xing" || &b[..4] == b"Info")
        .and_then(|b| (b[7] & 1 != 0).then(|| u32::from_be_bytes([b[8], b[9], b[10], b[11]])))
        .or_else(|| {
            window
                .get(vbri_at..vbri_at + 18)
                .filter(|b| &b[..4] == b"VBRI")
                .map(|b| u32::from_be_bytes([b[14], b[15], b[16], b[17]]))
        });
    if let Some(frames) = frames.filter(|f| *f > 0) {
        return Some(
            f64::from(frames) * f64::from(header.samples_per_frame) / f64::from(header.sample_rate),
        );
    }

    // Constant bitrate: trim a trailing ID3v1 tag from the audio length.
    let mut audio_end = file_len;
    if file_len >= 128 {
        let mut tail = [0u8; 3];
        file.seek(SeekFrom::Start(file_len - 128)).ok()?;
        file.read_exact(&mut tail).ok()?;
        if &tail == b"TAG" {
            audio_end -= 128;
        }
    }
    let audio_bytes = audio_end.checked_sub(frame_start)?;
    Some(audio_bytes as f64 * 8.0 / (f64::from(header.bitrate_kbps) * 1000.0))
}

struct Mp3Header {
    mpeg1: bool,
    mono: bool,
    protected: bool,
    bitrate_kbps: u32,
    sample_rate: u32,
    samples_per_frame: u32,
}

impl Mp3Header {
    /// Validates a 4-byte MPEG audio frame header; `None` when it is not one.
    fn parse(h: u32) -> Option<Self> {
        if h >> 21 != 0x7ff {
            return None;
        }
        let version = (h >> 19) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
        let layer = (h >> 17) & 3; // 3 = I, 2 = II, 1 = III
        let bitrate_idx = ((h >> 12) & 15) as usize;
        let rate_idx = ((h >> 10) & 3) as usize;
        if version == 1 || layer == 0 || bitrate_idx == 0 || bitrate_idx == 15 || rate_idx == 3 {
            return None;
        }
        let mpeg1 = version == 3;
        let layer_row = (3 - layer) as usize;
        let table = if mpeg1 {
            &MPEG1_BITRATES
        } else {
            &MPEG2_BITRATES
        };
        let sample_rate = match (version, rate_idx) {
            (3, 0) => 44_100,
            (3, 1) => 48_000,
            (3, _) => 32_000,
            (2, 0) => 22_050,
            (2, 1) => 24_000,
            (2, _) => 16_000,
            (_, 0) => 11_025,
            (_, 1) => 12_000,
            _ => 8_000,
        };
        let samples_per_frame = match (layer, mpeg1) {
            (3, _) => 384,
            (1, false) => 576,
            _ => 1152,
        };
        Some(Self {
            mpeg1,
            mono: (h >> 6) & 3 == 3,
            protected: (h >> 16) & 1 == 0,
            bitrate_kbps: table[layer_row][bitrate_idx - 1],
            sample_rate,
            samples_per_frame,
        })
    }
}

fn ms_to_sec(ms: u64) -> f64 {
    ms as f64 / 1000.0
}

#[derive(Serialize)]
pub struct AudiobookPart {
    pub file_path: Box<str>,
    pub title: Box<str>,
    pub format: Box<str>,
    pub duration_sec: f64,
}

#[derive(Serialize)]
pub struct AudiobookFolderMetadata {
    pub format: Box<str>,
    pub duration_sec: f64,
    pub title: Option<Box<str>>,
    pub author: Option<Box<str>>,
    pub cover_data_url: Option<Box<str>>,
    pub chapters: Box<[AudiobookChapter]>,
    pub parts: Box<[AudiobookPart]>,
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.is_empty() || !clean.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Some(out)
}

fn parse_hms_timestamp(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let h: f64 = parts[0].parse().ok()?;
    let m: f64 = parts[1].parse().ok()?;
    let s: f64 = parts[2].parse().ok()?;
    if !h.is_finite() || !m.is_finite() || !s.is_finite() {
        return None;
    }
    Some(h * 3600.0 + m * 60.0 + s)
}

fn parse_flac_picture_data_url(data: &[u8]) -> Option<Box<str>> {
    if data.len() < 32 {
        return None;
    }
    let mime_len = u32::from_be_bytes(data.get(4..8)?.try_into().ok()?) as usize;
    let mime_end = 8usize.checked_add(mime_len)?;
    let mime = std::str::from_utf8(data.get(8..mime_end)?)
        .ok()?
        .trim()
        .to_ascii_lowercase();
    let desc_len_off = mime_end;
    let desc_len_end = desc_len_off.checked_add(4)?;
    let desc_len =
        u32::from_be_bytes(data.get(desc_len_off..desc_len_end)?.try_into().ok()?) as usize;
    let img_len_off = desc_len_end.checked_add(desc_len)?.checked_add(16)?;
    let img_len_end = img_len_off.checked_add(4)?;
    let img_len = u32::from_be_bytes(data.get(img_len_off..img_len_end)?.try_into().ok()?) as usize;
    let img_start = img_len_end;
    let img_end = img_start.checked_add(img_len)?;
    let img_bytes = data.get(img_start..img_end)?;
    if !matches!(
        mime.as_str(),
        "image/jpeg" | "image/jpg" | "image/png" | "image/webp"
    ) {
        return None;
    }
    Some(format!("data:{mime};base64,{}", base64_encode(img_bytes)).into_boxed_str())
}

#[derive(Default)]
struct VorbisCommentFields {
    title: Option<Box<str>>,
    author: Option<Box<str>>,
    track_number: Option<u32>,
    cover_data_url: Option<Box<str>>,
    chapters: Vec<AudiobookChapter>,
}

fn parse_vorbis_comment_block(data: &[u8], duration_sec: f64) -> VorbisCommentFields {
    let mut out = VorbisCommentFields::default();
    if data.len() < 8 {
        return out;
    }
    let vendor_len = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let Some(count_off) = 4usize.checked_add(vendor_len) else {
        return out;
    };
    let Some(count_bytes) = data.get(count_off..count_off + 4) else {
        return out;
    };
    let comment_count = (u32::from_le_bytes([
        count_bytes[0],
        count_bytes[1],
        count_bytes[2],
        count_bytes[3],
    ]) as usize)
        .min(16_384);
    let mut pos = count_off + 4;
    let mut chap_times: std::collections::BTreeMap<String, f64> = std::collections::BTreeMap::new();
    let mut chap_names: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();

    for _ in 0..comment_count {
        let Some(len_end) = pos.checked_add(4) else {
            break;
        };
        let Some(len_bytes) = data.get(pos..len_end) else {
            break;
        };
        let len =
            u32::from_le_bytes([len_bytes[0], len_bytes[1], len_bytes[2], len_bytes[3]]) as usize;
        pos = len_end;
        let Some(raw_end) = pos.checked_add(len) else {
            break;
        };
        let Some(raw) = data.get(pos..raw_end) else {
            break;
        };
        pos = raw_end;
        let Ok(entry) = std::str::from_utf8(raw) else {
            continue;
        };
        let Some((k, v)) = entry.split_once('=') else {
            continue;
        };
        let key_upper = k.trim().to_ascii_uppercase();
        let val = v.trim();
        if val.is_empty() {
            continue;
        }
        match key_upper.as_str() {
            "TITLE" => out.title = Some(val.to_string().into_boxed_str()),
            "ARTIST" | "ALBUMARTIST" if out.author.is_none() => {
                out.author = Some(val.to_string().into_boxed_str());
            }
            "TRACKNUMBER" | "TRACK" if out.track_number.is_none() => {
                out.track_number = val
                    .split('/')
                    .next()
                    .and_then(|s| s.trim().parse::<u32>().ok());
            }
            "METADATA_BLOCK_PICTURE" if out.cover_data_url.is_none() => {
                if let Some(decoded) = decode_base64(val) {
                    out.cover_data_url = parse_flac_picture_data_url(&decoded);
                }
            }
            _ if key_upper.starts_with("CHAPTER") => {
                if let Some(num) = key_upper
                    .strip_prefix("CHAPTER")
                    .and_then(|rest| rest.strip_suffix("NAME"))
                {
                    chap_names.insert(num.to_string(), val.to_string());
                } else if let Some(num) = key_upper.strip_prefix("CHAPTER") {
                    if !num.is_empty() && num.bytes().all(|b| b.is_ascii_digit()) {
                        if let Some(sec) = parse_hms_timestamp(val) {
                            chap_times.insert(num.to_string(), sec);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let mut parsed_chaps: Vec<(f64, String)> = chap_times
        .into_iter()
        .map(|(num, start)| {
            let name = chap_names
                .remove(&num)
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| format!("Chapter {}", num.trim_start_matches('0')));
            (start, name)
        })
        .collect();
    parsed_chaps.sort_by(|a, b| a.0.total_cmp(&b.0));

    out.chapters = parsed_chaps
        .iter()
        .enumerate()
        .map(|(idx, (start, title))| {
            let end = parsed_chaps
                .get(idx + 1)
                .map_or(duration_sec.max(*start), |next| next.0);
            AudiobookChapter {
                id: format!("ch{idx}").into_boxed_str(),
                title: title.clone().into_boxed_str(),
                start_sec: *start,
                end_sec: end,
            }
        })
        .collect();

    out
}

fn parse_ogg(path: &str, ext_hint: &str) -> Result<AudiobookMetadata, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("Failed to stat file: {e}"))?
        .len();

    let mut is_opus = ext_hint == "opus";
    let mut sample_rate: u32 = if is_opus { 48_000 } else { 0 };
    let mut pre_skip: u64 = 0;
    let mut comment_payload: Option<Vec<u8>> = None;
    let mut last_granule: u64 = 0;

    // Scan leading pages (headers + comment packets fit in first few hundred KB).
    let head_cap = file_len.min(2 * 1024 * 1024) as usize;
    let mut head_buf = vec![0u8; head_cap];
    let n = file
        .read(&mut head_buf)
        .map_err(|e| format!("Failed to read Ogg header: {e}"))?;
    head_buf.truncate(n);

    let mut offset = 0usize;
    let mut assembled_comment = Vec::new();
    let mut collecting_comment = false;
    while offset + 27 <= head_buf.len() {
        if &head_buf[offset..offset + 4] != b"OggS" {
            break;
        }
        let header_type = head_buf[offset + 5];
        let granule = i64::from_le_bytes(head_buf[offset + 6..offset + 14].try_into().unwrap());
        if granule > 0 {
            last_granule = last_granule.max(granule as u64);
        }
        let seg_count = head_buf[offset + 26] as usize;
        let seg_table_end = offset + 27 + seg_count;
        if seg_table_end > head_buf.len() {
            break;
        }
        let payload_len: usize = head_buf[offset + 27..seg_table_end]
            .iter()
            .map(|&b| usize::from(b))
            .sum();
        let payload_end = seg_table_end + payload_len;
        if payload_end > head_buf.len() {
            break;
        }
        let payload = &head_buf[seg_table_end..payload_end];
        if payload.starts_with(b"OpusHead") && payload.len() >= 12 {
            is_opus = true;
            sample_rate = 48_000;
            pre_skip = u64::from(u16::from_le_bytes([payload[10], payload[11]]));
        } else if payload.starts_with(b"\x01vorbis") && payload.len() >= 16 {
            is_opus = false;
            sample_rate = u32::from_le_bytes([payload[12], payload[13], payload[14], payload[15]]);
        } else if payload.starts_with(b"OpusTags") {
            assembled_comment.clear();
            assembled_comment.extend_from_slice(&payload[8..]);
            collecting_comment = true;
        } else if payload.starts_with(b"\x03vorbis") {
            assembled_comment.clear();
            assembled_comment.extend_from_slice(&payload[7..]);
            collecting_comment = true;
        } else if collecting_comment && (header_type & 0x01) != 0 {
            assembled_comment.extend_from_slice(payload);
        } else if collecting_comment {
            comment_payload = Some(std::mem::take(&mut assembled_comment));
            collecting_comment = false;
        }

        if comment_payload.is_some() && sample_rate > 0 && payload_end > 64 * 1024 {
            break;
        }
        offset = payload_end;
    }
    if collecting_comment && !assembled_comment.is_empty() {
        comment_payload = Some(assembled_comment);
    }

    // Read tail window to get final page granule_pos for accurate duration.
    if file_len > 27 {
        let tail_start = file_len.saturating_sub(65_536);
        file.seek(SeekFrom::Start(tail_start)).ok();
        let mut tail = Vec::new();
        if file.read_to_end(&mut tail).is_ok() {
            for pos in (0..tail.len().saturating_sub(27)).rev() {
                if &tail[pos..pos + 4] == b"OggS" {
                    let granule = i64::from_le_bytes(tail[pos + 6..pos + 14].try_into().unwrap());
                    if granule > 0 {
                        last_granule = last_granule.max(granule as u64);
                        break;
                    }
                }
            }
        }
    }

    let duration_sec = if sample_rate > 0 && last_granule > pre_skip {
        (last_granule - pre_skip) as f64 / f64::from(sample_rate)
    } else {
        0.0
    };

    let fields = comment_payload
        .as_deref()
        .map(|raw| parse_vorbis_comment_block(raw, duration_sec))
        .unwrap_or_default();

    Ok(AudiobookMetadata {
        format: if is_opus { "opus" } else { "ogg" }.into(),
        duration_sec,
        title: fields.title,
        author: fields.author,
        cover_data_url: fields.cover_data_url,
        chapters: fields.chapters.into_boxed_slice(),
    })
}

fn parse_flac(path: &str) -> Result<AudiobookMetadata, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|e| format!("Failed to read FLAC header: {e}"))?;
    if &magic != b"fLaC" {
        return Err("Not a valid FLAC file".to_string());
    }

    let mut duration_sec = 0.0;
    let mut comment_block: Option<Vec<u8>> = None;
    let mut cover_data_url: Option<Box<str>> = None;

    for _ in 0..64 {
        let mut blk = [0u8; 4];
        if file.read_exact(&mut blk).is_err() {
            break;
        }
        let is_last = (blk[0] & 0x80) != 0;
        let block_type = blk[0] & 0x7f;
        let len = (u32::from(blk[1]) << 16) | (u32::from(blk[2]) << 8) | u32::from(blk[3]);
        let capped_len = (len as usize).min(16 * 1024 * 1024);

        if block_type == 0 && capped_len >= 18 && len as usize <= capped_len {
            let mut info = vec![0u8; capped_len];
            if file.read_exact(&mut info).is_ok() {
                let sample_rate = (u32::from(info[10]) << 12)
                    | (u32::from(info[11]) << 4)
                    | (u32::from(info[12]) >> 4);
                let total_samples = (u64::from(info[13] & 0x0f) << 32)
                    | (u64::from(info[14]) << 24)
                    | (u64::from(info[15]) << 16)
                    | (u64::from(info[16]) << 8)
                    | u64::from(info[17]);
                if sample_rate > 0 && total_samples > 0 {
                    duration_sec = total_samples as f64 / f64::from(sample_rate);
                }
            }
        } else if block_type == 4 && len as usize <= capped_len {
            let mut buf = vec![0u8; capped_len];
            if file.read_exact(&mut buf).is_ok() {
                comment_block = Some(buf);
            }
        } else if block_type == 6 && cover_data_url.is_none() && len as usize <= capped_len {
            let mut buf = vec![0u8; capped_len];
            if file.read_exact(&mut buf).is_ok() {
                cover_data_url = parse_flac_picture_data_url(&buf);
            }
        } else if file.seek(SeekFrom::Current(i64::from(len))).is_err() {
            break;
        }

        if is_last {
            break;
        }
    }

    let fields = comment_block
        .as_deref()
        .map(|raw| parse_vorbis_comment_block(raw, duration_sec))
        .unwrap_or_default();

    Ok(AudiobookMetadata {
        format: "flac".into(),
        duration_sec,
        title: fields.title,
        author: fields.author,
        cover_data_url: cover_data_url.or(fields.cover_data_url),
        chapters: fields.chapters.into_boxed_slice(),
    })
}

fn read_mp3_track_number(path: &std::path::Path) -> Option<u32> {
    use id3::TagLike;
    let tag = id3::Tag::read_from_path(path).ok()?;
    tag.track().or_else(|| {
        tag.get("TRCK")
            .and_then(|f| f.content().text()?.split('/').next()?.trim().parse().ok())
    })
}

fn natural_sort_key(name: &str) -> Vec<(u8, u64, String)> {
    let mut parts = Vec::new();
    let mut chars = name.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_ascii_digit() {
            let mut num = 0u64;
            while let Some(&d) = chars.peek() {
                if d.is_ascii_digit() {
                    num = num
                        .saturating_mul(10)
                        .saturating_add(u64::from(d as u8 - b'0'));
                    chars.next();
                } else {
                    break;
                }
            }
            parts.push((0, num, String::new()));
        } else {
            let mut txt = String::new();
            while let Some(&ch) = chars.peek() {
                if !ch.is_ascii_digit() {
                    txt.extend(ch.to_lowercase());
                    chars.next();
                } else {
                    break;
                }
            }
            parts.push((1, 0, txt));
        }
    }
    parts
}

pub fn extract_audiobook_metadata(path: String) -> Result<AudiobookMetadata, String> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".m4b") || lower.ends_with(".m4a") {
        parse_m4b(&path)
    } else if lower.ends_with(".mp3") {
        parse_mp3(&path)
    } else if lower.ends_with(".opus") {
        parse_ogg(&path, "opus")
    } else if lower.ends_with(".ogg") || lower.ends_with(".oga") {
        parse_ogg(&path, "ogg")
    } else if lower.ends_with(".flac") {
        parse_flac(&path)
    } else {
        Err(
            "Unsupported audiobook format — use .m4b, .m4a, .mp3, .ogg, .opus, or .flac"
                .to_string(),
        )
    }
}

pub fn extract_audiobook_folder_metadata(
    dir_path: String,
) -> Result<AudiobookFolderMetadata, String> {
    let dir = std::path::Path::new(&dir_path);
    if !dir.is_dir() {
        return Err(format!("Audiobook folder not found: {dir_path}"));
    }

    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("Failed to inspect audiobook folder: {e}"))?;
    type TrackCandidate = (Option<u32>, Vec<(u8, u64, String)>, std::path::PathBuf);
    let mut track_files: Vec<TrackCandidate> = Vec::new();
    let mut fallback_cover: Option<std::path::PathBuf> = None;

    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            name.as_str(),
            "cover.jpg" | "cover.jpeg" | "cover.png" | "folder.jpg" | "folder.png"
        ) && fallback_cover.is_none()
        {
            fallback_cover = Some(p.clone());
            continue;
        }
        if name.ends_with(".mp3")
            || name.ends_with(".m4b")
            || name.ends_with(".m4a")
            || name.ends_with(".ogg")
            || name.ends_with(".oga")
            || name.ends_with(".opus")
            || name.ends_with(".flac")
        {
            let track_num = if name.ends_with(".mp3") {
                read_mp3_track_number(&p)
            } else {
                None
            };
            track_files.push((track_num, natural_sort_key(&name), p));
        }
    }

    if track_files.is_empty() {
        return Err(
            "No supported audio files (.mp3, .m4b, .m4a, .ogg, .opus, .flac) found in folder"
                .to_string(),
        );
    }

    track_files.sort_by(|a, b| match (a.0, b.0) {
        (Some(ta), Some(tb)) if ta != tb => ta.cmp(&tb),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        _ => a.1.cmp(&b.1),
    });

    let mut total_duration = 0.0_f64;
    let mut title: Option<Box<str>> = None;
    let mut author: Option<Box<str>> = None;
    let mut cover_data_url: Option<Box<str>> = None;
    let mut parts = Vec::with_capacity(track_files.len());
    let mut chapters = Vec::new();
    let mut primary_format: Box<str> = "mp3".into();

    for (idx, (_, _, path)) in track_files.into_iter().enumerate() {
        let path_str = path.to_string_lossy().into_owned();
        let meta = extract_audiobook_metadata(path_str.clone())?;
        if idx == 0 {
            primary_format = meta.format.clone();
        }
        if author.is_none() {
            author = meta.author.clone();
        }
        if cover_data_url.is_none() {
            cover_data_url = meta.cover_data_url.clone();
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Track")
            .to_string();
        let track_title = meta
            .title
            .as_ref()
            .map(|t| t.to_string())
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| stem.clone());
        if title.is_none() {
            title = dir
                .file_name()
                .and_then(|s| s.to_str())
                .map(|s| s.to_string().into_boxed_str())
                .or_else(|| Some(track_title.clone().into_boxed_str()));
        }

        let start = total_duration;
        let dur = meta.duration_sec.max(0.0);
        if meta.chapters.is_empty() {
            chapters.push(AudiobookChapter {
                id: format!("part-{idx:03}").into_boxed_str(),
                title: track_title.clone().into_boxed_str(),
                start_sec: start,
                end_sec: start + dur,
            });
        } else {
            for ch in meta.chapters.iter() {
                chapters.push(AudiobookChapter {
                    id: format!("part-{idx:03}-{}", ch.id).into_boxed_str(),
                    title: ch.title.clone(),
                    start_sec: start + ch.start_sec,
                    end_sec: start + ch.end_sec,
                });
            }
        }
        total_duration += dur;
        parts.push(AudiobookPart {
            file_path: path_str.into_boxed_str(),
            title: track_title.into_boxed_str(),
            format: meta.format,
            duration_sec: dur,
        });
    }

    if cover_data_url.is_none() {
        if let Some(cover_path) = fallback_cover {
            if let Ok(bytes) = std::fs::read(&cover_path) {
                if bytes.len() <= 5 * 1024 * 1024 {
                    let ext = cover_path
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("jpg")
                        .to_ascii_lowercase();
                    let mime = if ext == "png" {
                        "image/png"
                    } else {
                        "image/jpeg"
                    };
                    cover_data_url = Some(
                        format!("data:{mime};base64,{}", base64_encode(&bytes)).into_boxed_str(),
                    );
                }
            }
        }
    }

    Ok(AudiobookFolderMetadata {
        format: primary_format,
        duration_sec: total_duration,
        title,
        author,
        cover_data_url,
        chapters: chapters.into_boxed_slice(),
        parts: parts.into_boxed_slice(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn atom(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut bytes = ((data.len() + 8) as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(data);
        bytes
    }

    #[test]
    fn m4b_reads_nero_chapter_titles_and_boundaries() {
        let mut mvhd = vec![0; 100];
        mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&100_000u32.to_be_bytes());
        let mut chpl = vec![1, 0, 0, 0, 0, 0, 0, 0, 2];
        for (start, title) in [(0u64, "Opening"), (100_000_000, "第二章")] {
            chpl.extend_from_slice(&start.to_be_bytes());
            chpl.push(title.len() as u8);
            chpl.extend_from_slice(title.as_bytes());
        }
        let mut moov = atom(b"mvhd", &mvhd);
        moov.extend(atom(b"udta", &atom(b"chpl", &chpl)));
        let mut bytes = atom(b"ftyp", b"M4B \0\0\0\0M4B ");
        bytes.extend(atom(b"moov", &moov));
        let file = tempfile::NamedTempFile::with_suffix(".m4b").unwrap();
        std::fs::write(file.path(), bytes).unwrap();
        let metadata = extract_audiobook_metadata(file.path().to_str().unwrap().into()).unwrap();
        assert_eq!(metadata.chapters.len(), 2);
        assert_eq!(&*metadata.chapters[0].title, "Opening");
        assert_eq!(metadata.chapters[0].start_sec, 0.0);
        assert_eq!(metadata.chapters[0].end_sec, 10.0);
        assert_eq!(&*metadata.chapters[1].title, "第二章");
        assert_eq!(metadata.chapters[1].start_sec, 10.0);
        assert_eq!(metadata.chapters[1].end_sec, 100.0);
    }

    #[test]
    fn nero_chapters_normalize_duplicates_order_and_duration_boundaries() {
        use std::time::Duration;
        let chapters = [
            mp4ameta::Chapter::new(Duration::from_secs(10), "Second"),
            mp4ameta::Chapter::new(Duration::ZERO, "First"),
            mp4ameta::Chapter::new(Duration::from_secs(10), "Duplicate"),
            mp4ameta::Chapter::new(Duration::from_secs(20), "At end"),
            mp4ameta::Chapter::new(Duration::from_secs(30), "After end"),
        ];
        let got = nero_chapters(&chapters, 20.0);
        assert_eq!(got.len(), 2);
        assert_eq!(&*got[0].title, "First");
        assert_eq!(got[0].end_sec, 10.0);
        assert_eq!(&*got[1].title, "Second");
        assert_eq!(got[1].end_sec, 20.0);
        assert!(nero_chapters(&[], 0.0).is_empty());
        let unknown_duration = nero_chapters(&chapters, 0.0);
        assert!(unknown_duration
            .iter()
            .all(|chapter| chapter.end_sec >= chapter.start_sec));
    }

    fn be32(v: u32) -> [u8; 4] {
        v.to_be_bytes()
    }

    #[test]
    fn expands_uniform_chunks() {
        // 2 samples in chunk 1, 1 sample in chunk 2; delta 100; uniform size 10.
        let mut stts = Vec::new();
        stts.extend_from_slice(&be32(0)); // version/flags
        stts.extend_from_slice(&be32(1)); // entry count
        stts.extend_from_slice(&be32(3)); // sample count
        stts.extend_from_slice(&be32(100)); // delta

        let mut stsc = Vec::new();
        stsc.extend_from_slice(&be32(0));
        stsc.extend_from_slice(&be32(1)); // one run
        stsc.extend_from_slice(&be32(1)); // first chunk
        stsc.extend_from_slice(&be32(2)); // samples per chunk
        stsc.extend_from_slice(&be32(2)); // sample description id

        let mut stsz = Vec::new();
        stsz.extend_from_slice(&be32(0));
        stsz.extend_from_slice(&be32(10)); // uniform size
        stsz.extend_from_slice(&be32(3)); // sample count

        let mut stco = Vec::new();
        stco.extend_from_slice(&be32(0));
        stco.extend_from_slice(&be32(2)); // chunks
        stco.extend_from_slice(&be32(1000));
        stco.extend_from_slice(&be32(2000));

        let samples = expand_sample_table(&stts, &stsc, &stsz, &stco, &[]);
        assert_eq!(samples.len(), 3);
        assert_eq!(samples[0].offset, 1000);
        assert_eq!(samples[0].start, 0);
        assert_eq!(samples[1].offset, 1010);
        assert_eq!(samples[1].start, 100);
        assert_eq!(samples[2].offset, 2000);
        assert_eq!(samples[2].start, 200);
    }

    #[test]
    fn decodes_chapter_title_sample() {
        let mut sample = vec![0u8, 12]; // length prefix
        sample.extend_from_slice(b"A Short Rest");
        assert_eq!(
            chapter_title_from_sample(&sample).as_deref(),
            Some("A Short Rest")
        );

        let mut bom = vec![0u8, 12];
        bom.extend_from_slice("\u{feff}Chapter 1\u{0}".as_bytes());
        assert_eq!(
            chapter_title_from_sample(&bom).as_deref(),
            Some("Chapter 1")
        );

        assert_eq!(chapter_title_from_sample(&[0, 0]), None);
    }

    fn temp_mp3(name: &str, bytes: &[u8]) -> String {
        let path =
            std::env::temp_dir().join(format!("theorem-audiobook-{}-{name}", std::process::id()));
        std::fs::write(&path, bytes).unwrap();
        path.display().to_string()
    }

    // MPEG1 Layer III, 128 kbps, 44.1 kHz, stereo.
    const CBR_HEADER: [u8; 4] = [0xff, 0xfb, 0x90, 0x00];

    #[test]
    fn cbr_mp3_duration_comes_from_bitrate() {
        let mut bytes = CBR_HEADER.to_vec();
        bytes.resize(160_000, 0); // 128 kbps = 16 000 B/s
        let path = temp_mp3("cbr.mp3", &bytes);
        let secs = mp3_duration_sec(&path).unwrap();
        assert!((secs - 10.0).abs() < 0.01, "got {secs}");
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn vbr_mp3_duration_uses_xing_frame_count() {
        let mut bytes = CBR_HEADER.to_vec();
        bytes.resize(36, 0); // 4 header + 32 side info (MPEG1 stereo)
        bytes.extend_from_slice(b"Xing");
        bytes.extend_from_slice(&1u32.to_be_bytes()); // frames flag
        bytes.extend_from_slice(&1000u32.to_be_bytes());
        bytes.resize(4096, 0);
        let path = temp_mp3("vbr.mp3", &bytes);
        let secs = mp3_duration_sec(&path).unwrap();
        assert!(
            (secs - 1000.0 * 1152.0 / 44_100.0).abs() < 0.001,
            "got {secs}"
        );
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn id3v2_prefix_and_id3v1_suffix_are_not_counted_as_audio() {
        let mut bytes = b"ID3\x03\x00\x00".to_vec();
        bytes.extend_from_slice(&[0, 0, 0, 20]); // syncsafe size 20
        bytes.resize(30, 0);
        bytes.extend_from_slice(&CBR_HEADER);
        bytes.resize(30 + 160_000, 0);
        bytes.extend_from_slice(b"TAG");
        bytes.resize(30 + 160_000 + 128, 0);
        let path = temp_mp3("tagged.mp3", &bytes);
        let secs = mp3_duration_sec(&path).unwrap();
        assert!((secs - 10.0).abs() < 0.01, "got {secs}");
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn untagged_mp3_attaches_instead_of_failing() {
        let mut bytes = CBR_HEADER.to_vec();
        bytes.resize(32_000, 0);
        let path = temp_mp3("untagged.mp3", &bytes);
        let meta = parse_mp3(&path).expect("an MP3 without ID3 is valid");
        assert!(meta.title.is_none());
        assert!(meta.chapters.is_empty());
        assert!((meta.duration_sec - 2.0).abs() < 0.01);
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn non_audio_and_empty_files_have_no_duration() {
        let path = temp_mp3("junk.mp3", &[0u8; 2048]);
        assert!(mp3_duration_sec(&path).is_none());
        let empty = temp_mp3("empty.mp3", &[]);
        assert!(mp3_duration_sec(&empty).is_none());
        std::fs::remove_file(path).ok();
        std::fs::remove_file(empty).ok();
    }

    #[test]
    fn rejects_reserved_mpeg_headers() {
        assert!(Mp3Header::parse(0xfffb_9000).is_some());
        assert!(Mp3Header::parse(0xffeb_9000).is_none()); // reserved version
        assert!(Mp3Header::parse(0xfff9_9000).is_none()); // reserved layer
        assert!(Mp3Header::parse(0xfffb_f000).is_none()); // bad bitrate
        assert!(Mp3Header::parse(0xfffb_9c00).is_none()); // bad sample rate
    }

    #[test]
    fn corrupt_top_box_size_does_not_wrap() {
        let mut bytes = vec![0, 0, 0, 4]; // size below the 8-byte header
        bytes.extend_from_slice(b"moov");
        bytes.resize(64, 0);
        let path = temp_mp3("corrupt.m4b", &bytes);
        let mut file = std::fs::File::open(&path).unwrap();
        assert!(read_top_box(&mut file, b"moov").is_none());
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn corrupt_sample_table_counts_do_not_oom_or_overflow() {
        // stts claiming u32::MAX repetitions in a 16-byte buffer
        let mut stts = vec![0u8; 16];
        stts[4..8].copy_from_slice(&1u32.to_be_bytes());
        stts[8..12].copy_from_slice(&u32::MAX.to_be_bytes());
        stts[12..16].copy_from_slice(&1000u32.to_be_bytes());

        // stsz claiming u32::MAX uniform samples
        let mut stsz = vec![0u8; 12];
        stsz[4..8].copy_from_slice(&128u32.to_be_bytes());
        stsz[8..12].copy_from_slice(&u32::MAX.to_be_bytes());

        let mut stco = vec![0u8; 12];
        stco[4..8].copy_from_slice(&u32::MAX.to_be_bytes());

        let samples = expand_sample_table(&stts, &[], &stsz, &stco, &[]);
        assert!(samples.is_empty());

        // size == 1 large 64-bit box with near-u64::MAX must return None without wrapping.
        let mut large_box = vec![0, 0, 0, 1];
        large_box.extend_from_slice(b"free");
        large_box.extend_from_slice(&(u64::MAX - 4).to_be_bytes());
        large_box.resize(32, 0);
        let large_path = temp_mp3("large-wrap.m4b", &large_box);
        let mut f = std::fs::File::open(&large_path).unwrap();
        assert!(read_top_box(&mut f, b"moov").is_none());
        std::fs::remove_file(large_path).ok();
    }

    fn ogg_page(granule: u64, payload: &[u8], header_type: u8, seq: u32) -> Vec<u8> {
        let mut page = Vec::new();
        page.extend_from_slice(b"OggS");
        page.push(0);
        page.push(header_type);
        page.extend_from_slice(&granule.to_le_bytes());
        page.extend_from_slice(&1u32.to_le_bytes()); // serial
        page.extend_from_slice(&seq.to_le_bytes());
        page.extend_from_slice(&0u32.to_le_bytes()); // crc placeholder
        let mut segs = Vec::new();
        let mut rem = payload.len();
        while rem >= 255 {
            segs.push(255u8);
            rem -= 255;
        }
        segs.push(rem as u8);
        page.push(segs.len() as u8);
        page.extend_from_slice(&segs);
        page.extend_from_slice(payload);
        page
    }

    fn vorbis_comments_payload(pairs: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Vec::new();
        let vendor = b"TheoremTest";
        buf.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
        buf.extend_from_slice(vendor);
        buf.extend_from_slice(&(pairs.len() as u32).to_le_bytes());
        for (k, v) in pairs {
            let entry = format!("{k}={v}");
            buf.extend_from_slice(&(entry.len() as u32).to_le_bytes());
            buf.extend_from_slice(entry.as_bytes());
        }
        buf
    }

    #[test]
    fn ogg_opus_reads_duration_tags_and_chapters() {
        let mut opus_head = b"OpusHead".to_vec();
        opus_head.push(1); // version
        opus_head.push(2); // channels
        opus_head.extend_from_slice(&312u16.to_le_bytes()); // pre_skip
        opus_head.extend_from_slice(&48_000u32.to_le_bytes());
        opus_head.extend_from_slice(&0u16.to_le_bytes());
        opus_head.push(0);

        let mut opus_tags = b"OpusTags".to_vec();
        opus_tags.extend_from_slice(&vorbis_comments_payload(&[
            ("TITLE", "Opus Audiobook"),
            ("ARTIST", "Reader Name"),
            ("CHAPTER001", "00:00:00.000"),
            ("CHAPTER001NAME", "Prologue"),
            ("CHAPTER002", "00:00:05.500"),
            ("CHAPTER002NAME", "Chapter One"),
        ]));

        // 10.0s after pre_skip at 48kHz
        let final_granule = 312u64 + 480_000u64;
        let mut bytes = ogg_page(0, &opus_head, 0x02, 0);
        bytes.extend_from_slice(&ogg_page(0, &opus_tags, 0x00, 1));
        bytes.extend_from_slice(&ogg_page(final_granule, &[0xaa, 0xbb], 0x04, 2));

        let path = temp_mp3("synthetic.opus", &bytes);
        let meta = extract_audiobook_metadata(path.clone()).unwrap();
        assert_eq!(meta.format.as_ref(), "opus");
        assert_eq!(meta.title.as_deref(), Some("Opus Audiobook"));
        assert_eq!(meta.author.as_deref(), Some("Reader Name"));
        assert!((meta.duration_sec - 10.0).abs() < 0.01);
        assert_eq!(meta.chapters.len(), 2);
        assert_eq!(meta.chapters[0].title.as_ref(), "Prologue");
        assert_eq!(meta.chapters[1].title.as_ref(), "Chapter One");
        assert!((meta.chapters[1].start_sec - 5.5).abs() < 0.01);
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn flac_reads_streaminfo_duration_and_vorbis_chapters() {
        let mut bytes = b"fLaC".to_vec();
        // STREAMINFO block (type 0, length 34): 44_100 Hz, 441_000 samples => 10.0s
        let mut streaminfo = vec![0u8; 34];
        let sample_rate: u32 = 44_100;
        let total_samples: u64 = 441_000;
        streaminfo[10] = (sample_rate >> 12) as u8;
        streaminfo[11] = (sample_rate >> 4) as u8;
        streaminfo[12] = ((sample_rate & 0x0f) << 4) as u8;
        streaminfo[13] = ((total_samples >> 32) & 0x0f) as u8;
        streaminfo[14..18].copy_from_slice(&((total_samples & 0xffff_ffff) as u32).to_be_bytes());

        bytes.push(0x00); // type 0, not last
        bytes.extend_from_slice(&(streaminfo.len() as u32).to_be_bytes()[1..4]);
        bytes.extend_from_slice(&streaminfo);

        let comments = vorbis_comments_payload(&[
            ("TITLE", "FLAC Lecture"),
            ("ALBUMARTIST", "Prof X"),
            ("CHAPTER001", "00:00:00.000"),
            ("CHAPTER001NAME", "Intro"),
            ("CHAPTER002", "00:00:04.000"),
            ("CHAPTER002NAME", "Part 2"),
        ]);
        bytes.push(0x84); // type 4, is_last=true
        bytes.extend_from_slice(&(comments.len() as u32).to_be_bytes()[1..4]);
        bytes.extend_from_slice(&comments);

        let path = temp_mp3("synthetic.flac", &bytes);
        let meta = extract_audiobook_metadata(path.clone()).unwrap();
        assert_eq!(meta.format.as_ref(), "flac");
        assert_eq!(meta.title.as_deref(), Some("FLAC Lecture"));
        assert_eq!(meta.author.as_deref(), Some("Prof X"));
        assert!((meta.duration_sec - 10.0).abs() < 0.01);
        assert_eq!(meta.chapters.len(), 2);
        assert_eq!(meta.chapters[0].title.as_ref(), "Intro");
        assert_eq!(meta.chapters[1].title.as_ref(), "Part 2");
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn folder_of_mp3s_orders_by_track_number_then_natural_filename() {
        use id3::TagLike;
        let dir = tempfile::tempdir().unwrap();

        let write_tagged_mp3 = |name: &str, title: &str, track: Option<u32>| {
            let p = dir.path().join(name);
            let mut tag = id3::Tag::new();
            tag.set_title(title);
            tag.set_artist("Author Y");
            if let Some(t) = track {
                tag.set_track(t);
            }
            let mut buf = Vec::new();
            tag.write_to(&mut buf, id3::Version::Id3v24).unwrap();
            buf.extend_from_slice(&[0xff, 0xfb, 0x90, 0x00]);
            buf.resize(buf.len() + 16_000, 0); // 16 KB => ~1.0s at 128 kbps
            std::fs::write(&p, &buf).unwrap();
        };

        write_tagged_mp3("part_10.mp3", "Second Track", Some(2));
        write_tagged_mp3("part_2.mp3", "First Track", Some(1));
        write_tagged_mp3("epilogue_10.mp3", "Epilogue B", None);
        write_tagged_mp3("epilogue_2.mp3", "Epilogue A", None);

        let folder =
            extract_audiobook_folder_metadata(dir.path().to_str().unwrap().into()).unwrap();
        assert_eq!(folder.parts.len(), 4);
        assert_eq!(folder.parts[0].title.as_ref(), "First Track");
        assert_eq!(folder.parts[1].title.as_ref(), "Second Track");
        assert_eq!(folder.parts[2].title.as_ref(), "Epilogue A");
        assert_eq!(folder.parts[3].title.as_ref(), "Epilogue B");
        assert_eq!(folder.chapters.len(), 4);
        assert!(folder.duration_sec > 3.0);
        assert!(folder.chapters[1].start_sec >= folder.chapters[0].end_sec - 0.01);
    }
}
