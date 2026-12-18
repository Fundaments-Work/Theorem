import { isTauri } from "./env";
import type { RssArticle } from "../types";

export interface RssArticleSignalInfo {
    id: string;
    score: number;
    highSignal: boolean;
    clusterPrimaryId: string;
}

export interface RssDuplicateClusterInfo {
    primaryId: string;
    duplicateIds: string[];
}

export interface RssSignalEvaluation {
    trainedUpdates: number;
    articles: RssArticleSignalInfo[];
    clusters: RssDuplicateClusterInfo[];
}

interface NativeRssSignalInput {
    id: string;
    feedId: string;
    title: string;
    author: string | null;
    summary: string | null;
    publishedAt: number | null;
}

function toSignalInput(article: RssArticle): NativeRssSignalInput {
    const publishedMs = article.publishedAt ? new Date(article.publishedAt).getTime() : NaN;
    return {
        id: article.id,
        feedId: article.feedId,
        title: article.title,
        author: article.author ?? null,
        summary: article.summary ?? null,
        publishedAt: Number.isFinite(publishedMs) ? Math.floor(publishedMs / 1000) : null,
    };
}

// ── Browser / Test fallback (zero-network deterministic SimHash + local PA model) ──
const LOCAL_MODEL_KEY = "theorem:rss-signal-model:v1";
const MODEL_DIM = 4096;
const MAX_DUPLICATE_HAMMING = 3;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const STOPWORDS = new Set([
    "the", "and", "for", "with", "that", "this", "from", "into", "about", "over", "after",
    "are", "was", "were", "have", "has", "had", "not", "but", "you", "your", "how", "why",
]);

function fnv1a64(text: string): bigint {
    let hash = FNV_OFFSET;
    for (let i = 0; i < text.length; i++) {
        hash ^= BigInt(text.charCodeAt(i) & 0xff);
        hash = BigInt.asUintN(64, hash * FNV_PRIME);
    }
    return hash;
}

function tokenize(text: string): string[] {
    return text
        .replace(/<[^>]*>/g, " ")
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function computeStorySimhashJs(title: string, summary: string): bigint {
    const votes = new Int32Array(64);
    const apply = (tokens: string[], weight: number) => {
        for (let i = 0; i < tokens.length; i++) {
            const h = fnv1a64(tokens[i]);
            for (let b = 0; b < 64; b++) {
                votes[b] += (h >> BigInt(b)) & 1n ? weight : -weight;
            }
            if (i + 1 < tokens.length) {
                const bg = fnv1a64(`${tokens[i]} ${tokens[i + 1]}`);
                for (let b = 0; b < 64; b++) {
                    votes[b] += (bg >> BigInt(b)) & 1n ? weight * 2 : -weight * 2;
                }
            }
        }
    };
    apply(tokenize(title), 3);
    apply(tokenize(summary).slice(0, 48), 1);

    let out = 0n;
    for (let b = 0; b < 64; b++) {
        if (votes[b] > 0) out |= 1n << BigInt(b);
    }
    return out;
}

function hammingDistanceJs(a: bigint, b: bigint): number {
    let diff = a ^ b;
    let count = 0;
    while (diff !== 0n) {
        diff &= diff - 1n;
        count++;
    }
    return count;
}

interface JsSignalModel {
    version: number;
    trainedUpdates: number;
    bias: number;
    weights: Record<string, number>;
}

function loadJsModel(): JsSignalModel {
    try {
        if (typeof localStorage !== "undefined") {
            const raw = localStorage.getItem(LOCAL_MODEL_KEY);
            if (raw) {
                const parsed = JSON.parse(raw) as JsSignalModel;
                if (parsed?.version === 1 && parsed.weights) return parsed;
            }
        }
    } catch { /* ignore */ }
    return { version: 1, trainedUpdates: 0, bias: 0, weights: {} };
}

function saveJsModel(model: JsSignalModel): void {
    try {
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(LOCAL_MODEL_KEY, JSON.stringify(model));
        }
    } catch { /* ignore */ }
}

function extractFeaturesJs(article: RssArticle): Array<[number, number]> {
    const counts = new Map<number, number>();
    const add = (key: string, weight: number) => {
        const bin = Number(fnv1a64(key) % BigInt(MODEL_DIM));
        counts.set(bin, (counts.get(bin) ?? 0) + weight);
    };
    const titleTokens = tokenize(article.title);
    for (const tok of titleTokens) add(`t:${tok}`, 1);
    for (let i = 0; i + 1 < titleTokens.length; i++) {
        add(`bg:${titleTokens[i]}:${titleTokens[i + 1]}`, 1.4);
    }
    add(`feed:${article.feedId}`, 1);
    if (article.author?.trim()) add(`auth:${article.author.trim().toLowerCase()}`, 0.8);
    if (article.summary) {
        for (const tok of tokenize(article.summary).slice(0, 20)) add(`s:${tok}`, 0.5);
    }
    let sq = 0;
    for (const v of counts.values()) sq += v * v;
    const norm = Math.max(1, Math.sqrt(sq));
    return Array.from(counts.entries(), ([k, v]) => [k, v / norm]);
}

function evaluateLocally(articles: RssArticle[]): RssSignalEvaluation {
    const model = loadJsModel();
    const hashes = articles.map((a) => computeStorySimhashJs(a.title, a.summary ?? ""));
    const parent = articles.map((_, i) => i);
    const find = (x: number): number => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };

    for (let i = 0; i < articles.length; i++) {
        for (let j = i + 1; j < articles.length; j++) {
            if (articles[i].feedId !== articles[j].feedId
                && hammingDistanceJs(hashes[i], hashes[j]) <= MAX_DUPLICATE_HAMMING) {
                const ri = find(i);
                const rj = find(j);
                if (ri !== rj) {
                    if (ri < rj) parent[rj] = ri;
                    else parent[ri] = rj;
                }
            }
        }
    }

    const groups = new Map<number, number[]>();
    for (let i = 0; i < articles.length; i++) {
        const r = find(i);
        const list = groups.get(r) ?? [];
        list.push(i);
        groups.set(r, list);
    }

    const primaryByIdx = new Array<number>(articles.length);
    const clusters: RssDuplicateClusterInfo[] = [];
    for (const members of groups.values()) {
        if (members.length <= 1) {
            primaryByIdx[members[0]] = members[0];
            continue;
        }
        members.sort((a, b) => {
            const lenA = (articles[a].summary?.length ?? 0) + articles[a].title.length;
            const lenB = (articles[b].summary?.length ?? 0) + articles[b].title.length;
            return lenB - lenA || a - b;
        });
        const primary = members[0];
        const duplicateIds: string[] = [];
        for (const idx of members) {
            primaryByIdx[idx] = primary;
            if (idx !== primary) duplicateIds.push(articles[idx].id);
        }
        clusters.push({ primaryId: articles[primary].id, duplicateIds });
    }

    const outArticles: RssArticleSignalInfo[] = articles.map((a, idx) => {
        const feats = extractFeaturesJs(a);
        let dot = 0;
        for (const [bin, val] of feats) dot += (model.weights[String(bin)] ?? 0) * val;
        const score = 1 / (1 + Math.exp(-(model.bias + dot)));
        return {
            id: a.id,
            score,
            highSignal: model.trainedUpdates >= 2 && score >= 0.62,
            clusterPrimaryId: articles[primaryByIdx[idx]].id,
        };
    });

    return { trainedUpdates: model.trainedUpdates, articles: outArticles, clusters };
}

export async function evaluateRssIntelligence(
    articles: RssArticle[],
): Promise<RssSignalEvaluation> {
    if (articles.length === 0) {
        return { trainedUpdates: 0, articles: [], clusters: [] };
    }
    if (isTauri()) {
        try {
            const { invoke } = await import("@tauri-apps/api/core");
            return await invoke<RssSignalEvaluation>("evaluate_rss_feed_intelligence", {
                articles: articles.map(toSignalInput),
            });
        } catch (err) {
            console.warn("[rss-signal] native evaluation fell back to JS:", err);
        }
    }
    return evaluateLocally(articles);
}

export async function recordRssSignalFeedback(
    article: RssArticle,
    positive: boolean,
): Promise<number> {
    if (isTauri()) {
        try {
            const { invoke } = await import("@tauri-apps/api/core");
            return await invoke<number>("record_rss_signal_feedback", {
                article: toSignalInput(article),
                positive,
            });
        } catch (err) {
            console.warn("[rss-signal] native feedback fell back to JS:", err);
        }
    }
    const model = loadJsModel();
    const feats = extractFeaturesJs(article);
    const target = positive ? 1 : -1;
    let raw = model.bias;
    for (const [bin, val] of feats) raw += (model.weights[String(bin)] ?? 0) * val;
    const loss = Math.max(0, 1 - target * raw);
    if (loss > 0) {
        let normSq = 1;
        for (const [, val] of feats) normSq += val * val;
        const tau = Math.min(2, loss / (normSq + 1));
        for (const [bin, val] of feats) {
            const key = String(bin);
            const next = Math.max(-6, Math.min(6, (model.weights[key] ?? 0) + target * tau * val));
            if (Math.abs(next) > 1e-4) model.weights[key] = Math.round(next * 1000) / 1000;
            else delete model.weights[key];
        }
        model.bias = Math.max(-3, Math.min(3, model.bias + target * tau * 0.25));
    }
    model.trainedUpdates += 1;
    saveJsModel(model);
    return model.trainedUpdates;
}
