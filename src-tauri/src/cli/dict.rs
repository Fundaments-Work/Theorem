//! `theorem dict`: offline dictionaries first, then the online fallback.

use super::*;
use std::path::Path;

#[derive(Subcommand)]
pub(super) enum DictCommand {
    /// Import a local StarDict (.ifo/.idx/.dict/.zip) or MDict (.mdx) dictionary
    Import {
        /// Dictionary format (`stardict` or `mdict`; auto-detected when omitted)
        #[arg(long)]
        format: Option<String>,
        /// Path to a StarDict directory/.ifo/.idx/.dict/.zip or an MDict .mdx file
        path: PathBuf,
    },
}

pub(super) fn run_dict_subcommand(output: &Output, ctx: &Ctx, command: DictCommand) -> i32 {
    match command {
        DictCommand::Import { format, path } => {
            run_dict_import(output, ctx, format.as_deref(), &path)
        }
    }
}

fn run_dict_import(output: &Output, ctx: &Ctx, format: Option<&str>, path: &Path) -> i32 {
    if !path.exists() {
        output.note(&format!("dictionary path not found: {}", path.display()));
        return 1;
    }

    let detected_format = match format.map(|f| f.trim().to_ascii_lowercase()) {
        Some(f) if f == "stardict" || f == "star" => "stardict",
        Some(f) if f == "mdict" || f == "mdx" => "mdict",
        Some(other) => {
            output.note(&format!(
                "unsupported dictionary format '{other}'; expected stardict or mdict"
            ));
            return 2;
        }
        None => {
            let is_mdx = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("mdx"))
                || (path.is_dir() && find_mdx_in_dir(path).is_some());
            if is_mdx {
                "mdict"
            } else {
                "stardict"
            }
        }
    };

    let result = match detected_format {
        "mdict" => import_mdict_path(ctx, path),
        _ => import_stardict_path(ctx, path),
    };

    match result {
        Ok(manifest) => {
            if output.json {
                output.print_json(&manifest)
            } else {
                println!(
                    "Imported {} ({}, {} bytes) [{}]",
                    manifest["name"].as_str().unwrap_or("Dictionary"),
                    manifest["format"].as_str().unwrap_or(detected_format),
                    manifest["sizeBytes"].as_u64().unwrap_or(0),
                    manifest["id"].as_str().unwrap_or(""),
                );
                0
            }
        }
        Err(err) => {
            output.note(&format!("dictionary import failed: {err}"));
            1
        }
    }
}

fn find_mdx_in_dir(dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    entries
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("mdx"))
        })
}

fn import_mdict_path(ctx: &Ctx, path: &Path) -> Result<serde_json::Value, String> {
    let mdx_path = if path.is_dir() {
        find_mdx_in_dir(path).ok_or_else(|| format!("no .mdx file found in {}", path.display()))?
    } else {
        path.to_path_buf()
    };
    let file_name = mdx_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("dictionary.mdx")
        .to_string();
    let bytes = std::fs::read(&mdx_path)
        .map_err(|e| format!("failed to read {}: {e}", mdx_path.display()))?;
    let (id, name, size_bytes) = crate::mdict::install_mdx_bytes(ctx.dir(), &file_name, &bytes)?;

    let manifest = serde_json::json!({
        "id": id,
        "name": name,
        "language": "en",
        "sizeBytes": size_bytes,
        "format": "mdx",
    });
    save_manifest(ctx, manifest["id"].as_str().unwrap_or_default(), &manifest)?;
    Ok(manifest)
}

fn import_stardict_path(ctx: &Ctx, path: &Path) -> Result<serde_json::Value, String> {
    let (ifo, idx, dict, syn) = if path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("zip"))
    {
        let zip_bytes = std::fs::read(path)
            .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
        crate::dictionary_net::extract_stardict_parts_from_zip(&zip_bytes)?
    } else {
        let dir = if path.is_dir() {
            path
        } else {
            path.parent()
                .ok_or_else(|| format!("cannot determine directory for {}", path.display()))?
        };
        read_stardict_parts_from_dir(dir)?
    };

    let ifo_text = String::from_utf8_lossy(&ifo);
    let parsed_ifo = crate::stardict::StarDictIfo::parse(&ifo_text);
    let name = if parsed_ifo.bookname.trim().is_empty() {
        "StarDict Dictionary".to_string()
    } else {
        parsed_ifo.bookname.trim().to_string()
    };

    let id = uuid::Uuid::new_v4().to_string();
    let dest_dir = ctx.dir().join("dictionaries").join(&id);
    std::fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("failed to create {}: {e}", dest_dir.display()))?;

    let write_res = (|| -> Result<(), String> {
        std::fs::write(dest_dir.join("dict.ifo"), &ifo)
            .map_err(|e| format!("failed to write dict.ifo: {e}"))?;
        std::fs::write(dest_dir.join("dict.idx"), &idx)
            .map_err(|e| format!("failed to write dict.idx: {e}"))?;
        // StarDict::open auto-detects `.dict.dz` gzip magic vs plain `.dict`.
        let dict_name = if dict.len() >= 2 && dict[0] == 0x1f && dict[1] == 0x8b {
            "dict.dict.dz"
        } else {
            "dict.dict"
        };
        std::fs::write(dest_dir.join(dict_name), &dict)
            .map_err(|e| format!("failed to write {dict_name}: {e}"))?;
        if let Some(ref syn_bytes) = syn {
            std::fs::write(dest_dir.join("dict.syn"), syn_bytes)
                .map_err(|e| format!("failed to write dict.syn: {e}"))?;
        }
        crate::stardict::StarDict::open(&dest_dir).map(|_| ())
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_dir_all(&dest_dir);
        return Err(err);
    }

    let size_bytes = (ifo.len() as u64)
        .saturating_add(idx.len() as u64)
        .saturating_add(dict.len() as u64)
        .saturating_add(syn.as_ref().map_or(0, |s| s.len() as u64));

    let manifest = serde_json::json!({
        "id": id,
        "name": name,
        "language": "en",
        "sizeBytes": size_bytes,
        "format": "stardict",
        "hasSyn": syn.is_some(),
    });
    save_manifest(ctx, manifest["id"].as_str().unwrap_or_default(), &manifest)?;
    Ok(manifest)
}

type StardictParts = (Vec<u8>, Vec<u8>, Vec<u8>, Option<Vec<u8>>);

fn read_stardict_parts_from_dir(dir: &Path) -> Result<StardictParts, String> {
    let entries = std::fs::read_dir(dir)
        .map_err(|e| format!("failed to read {}: {e}", dir.display()))?;
    let mut ifo = None;
    let mut idx = None;
    let mut dict_dz = None;
    let mut dict_plain = None;
    let mut syn = None;

    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let lower = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if lower.ends_with(".ifo") {
            ifo = Some(p);
        } else if lower.ends_with(".idx") || lower.ends_with(".index") {
            idx = Some(p);
        } else if lower.ends_with(".dict.dz") || lower.ends_with(".dz") {
            dict_dz = Some(p);
        } else if lower.ends_with(".dict") {
            dict_plain = Some(p);
        } else if lower.ends_with(".syn") {
            syn = Some(p);
        }
    }

    let ifo_path = ifo.ok_or_else(|| format!("missing .ifo file in {}", dir.display()))?;
    let idx_path = idx.ok_or_else(|| format!("missing .idx file in {}", dir.display()))?;
    let dict_path = dict_dz
        .or(dict_plain)
        .ok_or_else(|| format!("missing .dict or .dict.dz file in {}", dir.display()))?;

    let ifo_bytes = std::fs::read(&ifo_path).map_err(|e| e.to_string())?;
    let idx_bytes = std::fs::read(&idx_path).map_err(|e| e.to_string())?;
    let dict_bytes = std::fs::read(&dict_path).map_err(|e| e.to_string())?;
    let syn_bytes = syn.as_ref().and_then(|p| std::fs::read(p).ok());

    Ok((ifo_bytes, idx_bytes, dict_bytes, syn_bytes))
}

fn save_manifest(ctx: &Ctx, id: &str, manifest: &serde_json::Value) -> Result<(), String> {
    let key = format!("theorem-stardict:{id}:manifest");
    let json = serde_json::to_string(manifest).map_err(|e| e.to_string())?;
    ctx.store
        .with_connection(|conn| crate::database::sqlite_set_kv_inner(conn, &key, &json))
        .map_err(|e| e.to_string())
}

pub(super) fn run_dict(output: &Output, ctx: &Ctx, term: &str, online: bool) -> i32 {
    let started = std::time::Instant::now();
    let stardict_results = crate::stardict::lookup_all_installed(ctx.dir(), term);
    let mdx_results = mdx_lookup_all_installed(ctx, term);
    let elapsed = started.elapsed().as_secs_f64() * 1000.0;

    let online_result = if online {
        match block_on(|| crate::fetch_online_definition(term.to_string())) {
            Ok(value) => Some(value),
            Err(e) => {
                output.note(&format!("online lookup failed: {e}"));
                None
            }
        }
    } else {
        None
    };

    let stardict_len = stardict_results.len();
    let mdx_len = mdx_results.len();

    if output.json {
        return output.print_json(&serde_json::json!({
            "term": term,
            "stardict": stardict_results,
            "mdx": mdx_results,
            "online": online_result,
            "elapsedMs": elapsed,
        }));
    }

    if stardict_len == 0 && mdx_len == 0 && online_result.is_none() {
        output.note(&format!(
            "no definitions for '{term}' in {} installed dictionaries",
            stardict_len + mdx_len
        ));
        return 1;
    }

    for entry in &stardict_results {
        println!(
            "{} {}",
            output.bold(&entry.word),
            output.dim(&format!("({})", entry.dictionary_name))
        );
        for meaning in &entry.meanings {
            if !meaning.part_of_speech.is_empty() {
                println!("  {}", output.cyan(&meaning.part_of_speech));
            }
            for definition in &meaning.definitions {
                println!("    {definition}");
            }
        }
        println!();
    }
    for entry in &mdx_results {
        println!(
            "{} {}",
            output.bold(&entry.term),
            output.dim(&format!("({})", entry.dictionary_name))
        );
        let text = crate::book_search::html_to_plain_text(&entry.html);
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            println!("    {}", line.trim());
        }
        println!();
    }
    if let Some(value) = online_result {
        println!("{} {}", output.bold(term), output.dim("(online)"));
        if let Some(text) = value.get("textContent").and_then(|v| v.as_str()) {
            for line in text.lines().take(30) {
                println!("    {line}");
            }
        } else {
            println!("    {value}");
        }
    }
    output.note(&format!("({:.2}ms)", elapsed));
    0
}

/// Look up a term in every installed MDict (.mdx) dictionary.
fn mdx_lookup_all_installed(ctx: &Ctx, term: &str) -> Vec<crate::mdict::MdxEntryResult> {
    let mut results = Vec::new();
    for id in crate::stardict::list_installed_dict_ids(ctx.dir()) {
        let dict_dir = ctx.dir().join("dictionaries").join(&id);
        let mdx_path = match std::fs::read_dir(&dict_dir) {
            Ok(entries) => entries.flatten().map(|e| e.path()).find(|p| {
                p.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("mdx"))
                    .unwrap_or(false)
            }),
            Err(_) => None,
        };
        let Some(mdx_path) = mdx_path else { continue };
        let dict = match crate::mdict::MdxDictionary::open(&mdx_path) {
            Ok(dict) => dict,
            Err(_) => continue,
        };
        if let Ok(Some(entry)) = dict.lookup(term) {
            results.push(entry);
        }
    }
    results
}
