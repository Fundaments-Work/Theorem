# Research: Tiny Machine Learning Models (<1 MB) for Theorem

**Date:** 2026-11-18  
**Status:** Evaluated & Documented  
**Scope:** Offline, sub-1MB, non-LLM machine learning potentials for desktop and mobile reading.

---

## 1. Executive Summary & Guiding Principles

Theorem is designed around local-first privacy, instant startup (<700 kB frontend budget), and Rust-native performance. While Large Language Models (LLMs) require hundreds of megabytes or gigabytes of memory and dedicated GPU/NPU acceleration, **tiny, task-specific classical machine learning models (<1 MB)** can deliver intelligent, autonomous features with microsecond inference times, deterministic outputs, and zero telemetry.

### Core Architectural Rules for Micro-ML in Theorem

1. **Zero C/C++ Dynamic Library Bloat**: Avoid requiring external dynamic libraries (e.g. standard ONNX Runtime dylibs are 30–50 MB). Rely on pure-safe Rust inference:
   - Direct linear algebra / SIMD array operations (`packed_simd` / auto-vectorized loops).
   - Pure-Rust inference engines such as [`tract`](https://github.com/sonos/tract) (compact ONNX/NNEF runtime) or [`treelite`](https://github.com/dmlc/treelite) / [`smartcore`](https://github.com/smartcorelib/smartcore).
2. **Deterministic & Offline-First**: Models must operate completely on-device without phoning home or requiring API keys.
3. **Strict Memory Footprint**: Models and intermediate inference buffers must use bounded memory ($\le 2$ MB heap), using `Box<[u8]>` / `Box<[f32]>` layouts and zero dynamic reallocation during inference.
4. **Graceful Fallbacks**: Every ML-enhanced feature must fail open into existing deterministic heuristics (e.g., if genre classification confidence is below threshold, preserve existing raw metadata without tags).

---

## 2. High-Potential Feature Opportunities

### 2.1 Zero-Cloud Book Genre & Topic Classifier
* **Target Size:** ~250 KB – 450 KB
* **Inference Latency:** < 0.5 ms per book on CPU
* **Target Area:** `src-tauri/src/batch_ingest/` and `src-tauri/src/commands.rs`

#### The Problem
Books imported from raw `.epub`, `.pdf`, `.mobi`, or `.fb2` files often lack `dc:subject` metadata or contain noisy, inconsistent tags (e.g. `"General"`, `"eBooks"`, `"Fiction / General"`). Users must manually assign shelves or tags.

#### Model Architecture
* **Algorithm:** Hashed Character & Word N-gram Bag-of-Words + Multinomial Logistic Regression (FastText-style linear classification).
* **Feature Representation:**
  - Input: Title, book description/blurb, table of contents headers.
  - Hashing Trick: Features hashed into $V = 16,384$ bins (modulo hash).
  - Classes: $K = 24$ primary literary and non-fiction taxonomies (e.g. *Science Fiction*, *Fantasy*, *Philosophy*, *Computer Science*, *History*, *Biography*, *Poetry*, *Economics*, *Mystery*, *Psychology*, etc.).
* **Weight Compression:**
  - $16,384 \times 24 = 393,216$ coefficients.
  - Symmetric 8-bit quantization (`i8` per weight with per-class scale factors `f32`):
    $$393,216 \text{ bytes} \approx 384\text{ KB}$$
* **Runtime Implementation:**
  - Tokenization and hashing in pure Rust (`theorem-core::classification`).
  - Dot product between binary sparse feature counts and int8 weights using SIMD dot products.
  - Output: Top-3 predicted genres with confidence scores $\in [0, 1]$.
  - Automatic Smart Shelf suggestions shown in Library upon batch import.

---

### 2.2 Personalized Complexity-Aware Reading Pace & "Time to Finish"
* **Target Size:** ~15 KB – 30 KB
* **Inference Latency:** < 10 microseconds
* **Target Area:** `theorem-core::reading_rhythm` and `src/features/reader/hooks/useReadingTime.ts`

#### The Problem
Theorem currently calculates "minutes left in chapter" and "total book reading time" using a flat average words-per-minute (`averageReadingSpeed`). In reality, reading speed varies widely: a person might read dense academic philosophy or mathematics at 90 WPM, but read dialogue-heavy fiction at 300 WPM. Static WPM produces misleading completion estimates.

#### Model Architecture
* **Algorithm:** Ridge Regression or a compact 16-leaf Decision Tree / Gradient Boosted Ensemble (GBDT).
* **Inputs / Features:**
  1. *Lexical Complexity*: Average syllables per word, average sentence length, Flesch-Kincaid grade level, Type-Token Ratio (lexical diversity).
  2. *Structural Markup*: Density of code blocks, dialogue quotation frequency, formula / math notation presence.
  3. *Contextual / Temporal*: Hour of day (circadian fatigue), session duration elapsed.
  4. *Historical Velocity*: Exponential moving average of the reader’s pace across 3 text complexity bands, pulled from SQLite `reading_sessions`.
* **Runtime Implementation:**
  - Pure Rust feature extractor on the chapter text during pagination / pre-render.
  - Constant-memory model weights embedded as a static array `&[f32]`.
  - Re-evaluates in <0.01 ms whenever a new chapter loads.
  - Displays dynamic, realistic "8 mins left in chapter" tailored to content difficulty.

---

### 2.3 Guided View Comic & Manga Panel Boundary Segmenter (CBZ/CBR)
* **Target Size:** ~400 KB – 800 KB
* **Inference Latency:** < 25 ms per page
* **Target Area:** `src-tauri/src/comic.rs` and `src/features/reader/components/ComicViewer.tsx`

#### The Problem
Reading graphic novels, comics, and manga on mobile devices or narrow window viewports requires constant manual pinch-to-zoom and dragging across pages.

#### Model Architecture
* **Algorithm:** Hybrid Computer Vision Gutter Detection + Micro-Convolutional Segmentation or Quantized MobileNet-SSD / Tiny-UNet (8-bit int8).
* **Inputs:** Downsampled page image ($512 \times 512$ grayscale, 1 channel).
* **Output:** Ordered list of panel bounding boxes `Vec<{ x: u16, y: u16, w: u16, h: u16, reading_order: u8 }>`.
* **Execution Strategy:**
  - Inferred via pure-Rust `tract-onnx` in a low-priority background thread upon opening a comic.
  - Cached in SQLite `comic_panels` table.
  - Reader UI enables "Guided Mode": tapping the right arrow or screen edge animates and zooms seamlessly to the next panel, following Western (L-to-R) or Manga (R-to-L) reading order.

---

### 2.4 On-Device RSS Signal Scorer & Cross-Feed Story Deduplication
* **Target Size:** ~40 KB – 80 KB
* **Inference Latency:** < 0.1 ms per article
* **Target Area:** `src-tauri/src/rss/` and `src/features/feeds/Feeds.tsx`

#### The Problem
Subscribers to multiple RSS feeds (e.g. Hacker News, Ars Technica, tech blogs) experience feed fatigue from duplicated news stories and variable article signal-to-noise ratios. Cloud-based ranking algorithms compromise reading privacy.

#### Model Architecture
* **Part A: Near-Duplicate Detection (MinHash LSH / SimHash)**
  - 64-bit SimHash of article title + lead paragraph computed on feed fetch.
  - Hamming distance $\le 3$ flags duplicates/syndicated crossposts across different feeds.
  - Groups duplicates into a single expandable headline card.
* **Part B: On-Device Signal Scoring (Online Passive-Aggressive / Perceptron)**
  - Fully local weights updated whenever the user reads, stars, or swipes away an article without reading.
  - Features: Bag of title bigrams, feed source, author, time since publication.
  - Highlights high-probability interest items with a subtle "High Signal" badge.

---

## 3. Technology Stack & Inference Runtimes

| Runtime / Technique | Memory Overhead | Binary Impact | C/C++ Dep | Use Case in Theorem |
|---------------------|-----------------|---------------|-----------|---------------------|
| **Pure Safe Rust (Hand-rolled SIMD / Matrix math)** | ~0 KB extra | +15 KB | None | Genre Classifier, Reading Pace Regression |
| **`tract` (Sonos ONNX/NNEF runner)** | ~1.5 MB heap | ~600 KB | None (Pure Rust) | Panel Segmentation |
| **`smartcore` / `treelite`** | < 100 KB heap | ~80 KB | None | Decision Trees & Ensembles |
| **MinHash / SimHash bitwise** | Zero allocation | +5 KB | None | RSS Deduplication |

---

## 4. Next Steps & GitHub Action Items

1. **Issue 1 (Library)**: Create issue for Zero-Cloud Genre Classification (`library`, `enhancement`, `help wanted`).
2. **Issue 2 (Reader)**: Create issue for Adaptive Complexity-Aware Reading Pace Predictor (`reader`, `performance`, `enhancement`, `help wanted`).
3. **Issue 3 (Comics / Mobile)**: Create issue for Guided View Comic Panel Detection (`reader`, `mobile`, `enhancement`, `help wanted`).
4. **Issue 4 (RSS)**: Create issue for RSS MinHash Deduplication & Local Signal Ranking (`rss`, `enhancement`, `help wanted`).
