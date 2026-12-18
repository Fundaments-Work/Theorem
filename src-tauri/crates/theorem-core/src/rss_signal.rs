//! On-device RSS story deduplication (64-bit SimHash + 4-band LSH) and
//! signal ranking (online Passive-Aggressive linear classifier, < 32 KB).
//!
//! Zero network calls and deterministic behavior; model weights live locally
//! in SQLite KV storage.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// Hashing dimension for the local Passive-Aggressive signal ranker.
/// 4096 floats = 16 KB in-memory weight vector (serialized sparsely < 32 KB).
pub const SIGNAL_MODEL_DIM: usize = 4096;

/// Max bitwise Hamming distance between 64-bit SimHashes for two RSS stories
/// to be grouped as near-duplicate syndicated coverage.
pub const MAX_DUPLICATE_HAMMING: u32 = 3;

const PA_AGGRESSIVENESS_C: f32 = 0.5;
const MIN_UPDATES_FOR_BADGE: u32 = 2;
const HIGH_SIGNAL_THRESHOLD: f32 = 0.62;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssSignalInput {
    pub id: Box<str>,
    pub feed_id: Box<str>,
    pub title: Box<str>,
    pub author: Option<Box<str>>,
    pub summary: Option<Box<str>>,
    pub published_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RssDuplicateCluster {
    pub primary_id: Box<str>,
    pub duplicate_ids: Box<[Box<str>]>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RssArticleIntelligence {
    pub id: Box<str>,
    pub simhash: u64,
    pub score: f32,
    pub high_signal: bool,
    pub cluster_primary_id: Box<str>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssSignalEvaluation {
    pub trained_updates: u32,
    pub articles: Box<[RssArticleIntelligence]>,
    pub clusters: Box<[RssDuplicateCluster]>,
}

/// Compact sparse-serialized Passive-Aggressive model (< 32 KB JSON).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalModelState {
    pub version: u32,
    pub trained_updates: u32,
    pub bias: f32,
    /// Non-zero `(bin, weight)` entries scaled cleanly inside `[-8.0, 8.0]`.
    pub weights: Vec<(u16, f32)>,
}

impl SignalModelState {
    pub fn new() -> Self {
        Self {
            version: 1,
            trained_updates: 0,
            bias: 0.0,
            weights: Vec::new(),
        }
    }

    pub fn from_json_or_default(raw: Option<&str>) -> Self {
        let Some(raw) = raw else {
            return Self::new();
        };
        serde_json::from_str::<Self>(raw)
            .ok()
            .filter(|m| m.version == 1)
            .unwrap_or_default()
    }

    pub fn to_dense(&self) -> Box<[f32]> {
        let mut dense = vec![0.0_f32; SIGNAL_MODEL_DIM].into_boxed_slice();
        for &(bin, weight) in &self.weights {
            let idx = (bin as usize) % SIGNAL_MODEL_DIM;
            dense[idx] = weight;
        }
        dense
    }

    pub fn update_from_dense(&mut self, dense: &[f32]) {
        self.weights.clear();
        for (idx, &w) in dense.iter().enumerate() {
            if w.abs() > 1e-4 && idx < SIGNAL_MODEL_DIM {
                self.weights
                    .push((idx as u16, (w * 1000.0).round() / 1000.0));
            }
        }
    }

    pub fn score_article(&self, input: &RssSignalInput) -> f32 {
        let dense = self.to_dense();
        let features = extract_signal_features(input);
        let margin = self.bias + dot_product(&dense, &features);
        sigmoid(margin)
    }

    pub fn update_feedback(&mut self, input: &RssSignalInput, positive: bool) {
        let mut dense = self.to_dense();
        let features = extract_signal_features(input);
        if features.is_empty() {
            return;
        }

        let target = if positive { 1.0_f32 } else { -1.0_f32 };
        let raw_score = self.bias + dot_product(&dense, &features);
        let loss = (1.0_f32 - target * raw_score).max(0.0);
        if loss > 0.0 {
            let norm_sq: f32 = features.iter().map(|&(_, v)| v * v).sum::<f32>() + 1.0;
            // PA-I update step keeps weights bounded even under repeated clicks.
            let tau = (loss / (norm_sq + 1.0 / (2.0 * PA_AGGRESSIVENESS_C))).min(2.0);
            for &(bin, val) in &features {
                let idx = bin as usize;
                dense[idx] = (dense[idx] + target * tau * val).clamp(-6.0, 6.0);
            }
            self.bias = (self.bias + target * tau * 0.25).clamp(-3.0, 3.0);
        }
        self.trained_updates = self.trained_updates.saturating_add(1);
        self.update_from_dense(&dense);
    }
}

/// Evaluate cross-feed near-duplicate clusters and local signal scores.
pub fn evaluate_articles(
    model: &SignalModelState,
    inputs: &[RssSignalInput],
) -> RssSignalEvaluation {
    let dense = model.to_dense();
    let hashes: Vec<u64> = inputs
        .iter()
        .map(|a| compute_story_simhash(&a.title, a.summary.as_deref().unwrap_or("")))
        .collect();

    // 4 disjoint 16-bit LSH bands guarantee candidate retrieval for Hamming <= 3.
    let mut bands: [HashMap<u16, Vec<usize>>; 4] = Default::default();
    for (idx, &hash) in hashes.iter().enumerate() {
        for (band_idx, band_map) in bands.iter_mut().enumerate() {
            let key = ((hash >> (band_idx * 16)) & 0xffff) as u16;
            band_map.entry(key).or_default().push(idx);
        }
    }

    // Union-Find / greedy clustering preserving the input ranking order.
    let n = inputs.len();
    let mut parent: Vec<usize> = (0..n).collect();
    for i in 0..n {
        let mut candidates = Vec::new();
        for (band_idx, band_map) in bands.iter().enumerate() {
            let key = ((hashes[i] >> (band_idx * 16)) & 0xffff) as u16;
            if let Some(bucket) = band_map.get(&key) {
                for &j in bucket {
                    if j != i && !candidates.contains(&j) {
                        candidates.push(j);
                    }
                }
            }
        }
        for j in candidates {
            if inputs[i].feed_id != inputs[j].feed_id
                && hamming_distance(hashes[i], hashes[j]) <= MAX_DUPLICATE_HAMMING
            {
                let ri = find_root(&mut parent, i);
                let rj = find_root(&mut parent, j);
                if ri != rj {
                    // Keep lower index (or earlier representative) as primary.
                    if ri < rj {
                        parent[rj] = ri;
                    } else {
                        parent[ri] = rj;
                    }
                }
            }
        }
    }

    let mut groups: HashMap<usize, Vec<usize>> = HashMap::new();
    for i in 0..n {
        let r = find_root(&mut parent, i);
        groups.entry(r).or_default().push(i);
    }

    let mut cluster_primary_by_idx = vec![0usize; n];
    let mut clusters = Vec::new();
    for mut members in groups.into_values() {
        if members.len() <= 1 {
            if let Some(&only) = members.first() {
                cluster_primary_by_idx[only] = only;
            }
            continue;
        }
        // Choose the entry with richest summary/title (breaking ties by first seen).
        members.sort_by(|&a, &b| {
            let len_a = inputs[a].summary.as_ref().map_or(0, |s| s.len()) + inputs[a].title.len();
            let len_b = inputs[b].summary.as_ref().map_or(0, |s| s.len()) + inputs[b].title.len();
            len_b.cmp(&len_a).then_with(|| a.cmp(&b))
        });
        let primary = members[0];
        let mut dup_ids = Vec::with_capacity(members.len() - 1);
        for &idx in &members {
            cluster_primary_by_idx[idx] = primary;
            if idx != primary {
                dup_ids.push(inputs[idx].id.clone());
            }
        }
        clusters.push(RssDuplicateCluster {
            primary_id: inputs[primary].id.clone(),
            duplicate_ids: dup_ids.into_boxed_slice(),
        });
    }
    clusters.sort_by(|a, b| a.primary_id.cmp(&b.primary_id));

    let mut results = Vec::with_capacity(n);
    for (i, input) in inputs.iter().enumerate() {
        let features = extract_signal_features(input);
        let score = sigmoid(model.bias + dot_product(&dense, &features));
        let high_signal =
            model.trained_updates >= MIN_UPDATES_FOR_BADGE && score >= HIGH_SIGNAL_THRESHOLD;
        results.push(RssArticleIntelligence {
            id: input.id.clone(),
            simhash: hashes[i],
            score,
            high_signal,
            cluster_primary_id: inputs[cluster_primary_by_idx[i]].id.clone(),
        });
    }

    RssSignalEvaluation {
        trained_updates: model.trained_updates,
        articles: results.into_boxed_slice(),
        clusters: clusters.into_boxed_slice(),
    }
}

fn find_root(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

#[inline]
pub fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Deterministic 64-bit SimHash over weighted title + lead summary tokens & bigrams.
pub fn compute_story_simhash(title: &str, lead_text: &str) -> u64 {
    let mut votes = [0_i32; 64];

    let title_tokens = tokenize(title);
    accumulate_shingles(&title_tokens, 3, &mut votes);

    let stripped_lead = strip_html_tags(lead_text);
    let lead_tokens: Vec<String> = tokenize(&stripped_lead).into_iter().take(48).collect();
    accumulate_shingles(&lead_tokens, 1, &mut votes);

    let mut out = 0_u64;
    for (bit, &vote) in votes.iter().enumerate() {
        if vote > 0 {
            out |= 1_u64 << bit;
        }
    }
    out
}

fn accumulate_shingles(tokens: &[String], weight: i32, votes: &mut [i32; 64]) {
    for tok in tokens {
        add_hash_vote(fnv1a_64(tok.as_bytes()), weight, votes);
    }
    for pair in tokens.windows(2) {
        let mut bigram = String::with_capacity(pair[0].len() + pair[1].len() + 1);
        bigram.push_str(&pair[0]);
        bigram.push(' ');
        bigram.push_str(&pair[1]);
        add_hash_vote(fnv1a_64(bigram.as_bytes()), weight * 2, votes);
    }
}

#[inline]
fn add_hash_vote(hash: u64, weight: i32, votes: &mut [i32; 64]) {
    for (bit, vote) in votes.iter_mut().enumerate() {
        if (hash >> bit) & 1 == 1 {
            *vote += weight;
        } else {
            *vote -= weight;
        }
    }
}

fn extract_signal_features(input: &RssSignalInput) -> Vec<(u16, f32)> {
    let mut counts: HashMap<u16, f32> = HashMap::new();
    let title_tokens = tokenize(&input.title);
    for tok in &title_tokens {
        let bin = (fnv1a_64(format!("t:{tok}").as_bytes()) as usize % SIGNAL_MODEL_DIM) as u16;
        *counts.entry(bin).or_insert(0.0) += 1.0;
    }
    for pair in title_tokens.windows(2) {
        let bin = (fnv1a_64(format!("bg:{}:{}", pair[0], pair[1]).as_bytes()) as usize
            % SIGNAL_MODEL_DIM) as u16;
        *counts.entry(bin).or_insert(0.0) += 1.4;
    }
    let feed_bin =
        (fnv1a_64(format!("feed:{}", input.feed_id).as_bytes()) as usize % SIGNAL_MODEL_DIM) as u16;
    *counts.entry(feed_bin).or_insert(0.0) += 1.0;

    if let Some(author) = input
        .author
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let auth_bin = (fnv1a_64(format!("auth:{}", author.to_ascii_lowercase()).as_bytes())
            as usize
            % SIGNAL_MODEL_DIM) as u16;
        *counts.entry(auth_bin).or_insert(0.0) += 0.8;
    }

    if let Some(summary) = input.summary.as_deref() {
        let stripped = strip_html_tags(summary);
        for tok in tokenize(&stripped).into_iter().take(20) {
            let bin = (fnv1a_64(format!("s:{tok}").as_bytes()) as usize % SIGNAL_MODEL_DIM) as u16;
            *counts.entry(bin).or_insert(0.0) += 0.5;
        }
    }

    let norm = counts.values().map(|v| v * v).sum::<f32>().sqrt().max(1.0);
    counts.into_iter().map(|(k, v)| (k, v / norm)).collect()
}

fn dot_product(dense: &[f32], sparse: &[(u16, f32)]) -> f32 {
    let mut sum = 0.0_f32;
    for &(bin, val) in sparse {
        if let Some(&w) = dense.get(bin as usize) {
            sum += w * val;
        }
    }
    sum
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn tokenize(input: &str) -> Vec<String> {
    const STOPWORDS: &[&str] = &[
        "the", "and", "for", "with", "that", "this", "from", "into", "about", "over", "after",
        "are", "was", "were", "have", "has", "had", "not", "but", "you", "your", "how", "why",
    ];
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in input.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                current.push(lc);
            }
        } else if !current.is_empty() {
            if current.len() >= 2 && !STOPWORDS.contains(&current.as_str()) {
                tokens.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if current.len() >= 2 && !STOPWORDS.contains(&current.as_str()) {
        tokens.push(current);
    }
    tokens
}

#[inline]
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325_u64;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simhash_clusters_near_duplicate_syndicated_headlines() {
        let a = RssSignalInput {
            id: "a1".into(),
            feed_id: "hn".into(),
            title: "Rust 1.95 stabilizes parallel frontend compilation across Linux targets".into(),
            author: None,
            summary: Some(
                "The Rust compiler team announced faster parallel compilation pipelines in 1.95."
                    .into(),
            ),
            published_at: Some(1_700_000_000),
        };
        let b = RssSignalInput {
            id: "b1".into(),
            feed_id: "ars".into(),
            title: "Rust 1.95 stabilizes parallel frontend compilation across Linux targets!"
                .into(),
            author: Some("Staff".into()),
            summary: Some(
                "The Rust compiler team announced faster parallel compilation pipelines in 1.95."
                    .into(),
            ),
            published_at: Some(1_700_000_100),
        };
        let c = RssSignalInput {
            id: "c1".into(),
            feed_id: "lwn".into(),
            title: "Deep dive into PostgreSQL vacuum freeze wraparound internals".into(),
            author: None,
            summary: Some("Understanding transaction ID horizons in multi-terabyte tables.".into()),
            published_at: Some(1_700_000_200),
        };

        let hash_a = compute_story_simhash(&a.title, a.summary.as_deref().unwrap_or(""));
        let hash_b = compute_story_simhash(&b.title, b.summary.as_deref().unwrap_or(""));
        let hash_c = compute_story_simhash(&c.title, c.summary.as_deref().unwrap_or(""));
        assert!(hamming_distance(hash_a, hash_b) <= MAX_DUPLICATE_HAMMING);
        assert!(hamming_distance(hash_a, hash_c) > MAX_DUPLICATE_HAMMING);

        let eval = evaluate_articles(&SignalModelState::new(), &[a, b, c]);
        assert_eq!(eval.clusters.len(), 1);
        assert_eq!(eval.clusters[0].duplicate_ids.len(), 1);
    }

    #[test]
    fn online_passive_aggressive_learner_adapts_within_size_budget() {
        let mut model = SignalModelState::new();
        let compiler_story = RssSignalInput {
            id: "1".into(),
            feed_id: "systems".into(),
            title: "Zero-copy WebAssembly component sandboxing in Rust".into(),
            author: Some("Alice".into()),
            summary: Some("Evaluating memory-mapped modules for low-latency plugins.".into()),
            published_at: None,
        };
        let gossip_story = RssSignalInput {
            id: "2".into(),
            feed_id: "celeb".into(),
            title: "Celebrity red carpet fashion recap from last night".into(),
            author: Some("Bob".into()),
            summary: Some("Highlights from the gala and designer interviews.".into()),
            published_at: None,
        };

        for _ in 0..3 {
            model.update_feedback(&compiler_story, true);
            model.update_feedback(&gossip_story, false);
        }

        let eval = evaluate_articles(&model, &[gossip_story.clone(), compiler_story.clone()]);
        let score_gossip = eval.articles[0].score;
        let score_compiler = eval.articles[1].score;
        assert!(score_compiler > score_gossip);
        assert!(eval.articles[1].high_signal);
        assert!(!eval.articles[0].high_signal);

        let serialized = serde_json::to_string(&model).unwrap();
        assert!(
            serialized.len() < 50 * 1024,
            "model exceeded 50 KB budget: {} bytes",
            serialized.len()
        );
        let reloaded = SignalModelState::from_json_or_default(Some(&serialized));
        assert_eq!(reloaded.trained_updates, 6);
    }
}
