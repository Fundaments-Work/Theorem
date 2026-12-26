import { formatReadingTime } from "../../core/lib/utils";
import { localDateKey } from "../../core/lib/date-keys";
import { useMemo } from "react";
import type { Annotation } from "../../core/types";
import { getShareCardThemePalette } from "../../core/lib/design-tokens";
import { useSettingsStore } from "../../core/store";
import { TheoremLogo } from "../../shell/TheoremLogo";
import { TheoremBookCover } from "../../ui/TheoremBookCover";

export interface BookInfo {
    title: string;
    author: string;
    source?: string;
}

export interface RecentlyReadBook {
    title: string;
    author: string;
    progress: number;
    coverUrl?: string;
    isCompleted?: boolean;
}

export interface StatsData {
    totalBooks: number;
    completedBooks: number;
    totalReadingTime: number;
    currentStreak: number;
    longestStreak: number;
    booksReadThisYear: number;
    yearlyBookGoal: number;
    totalHighlights: number;
    dailyActivity?: Array<{ date: string; minutes: number }>;
    recentlyReading?: RecentlyReadBook | RecentlyReadBook[];
}

export type CardFormat = "portrait" | "square" | "story";
export type CardTheme = "match" | "dark" | "tinted" | "sepia";

interface ShareCardProps {
    kind: "annotation" | "stats";
    annotation?: Annotation;
    book?: BookInfo;
    statsData?: StatsData;
    format: CardFormat;
    theme: CardTheme;
    showNote: boolean;
    emphasisText?: string;
    footerLeft?: string;
    footerRight?: string;
    onWordSelect?: (start: number, end: number) => void;
}

const CARD_WIDTH_PX = 1080;
const CARD_HEIGHTS: Record<CardFormat, number> = { portrait: 1350, square: 1080, story: 1920 };
const ANNOTATION_LAYOUT: Record<CardFormat, {
    padding: string;
    availableLines: number;
    maxQuoteSize: number;
    headerBottom: number;
    noteTop: number;
    notePadTop: number;
    footerTop: number;
}> = {
    portrait: {
        padding: "96px 88px",
        availableLines: 14,
        maxQuoteSize: 54,
        headerBottom: 36,
        noteTop: 48,
        notePadTop: 34,
        footerTop: 36,
    },
    square: {
        padding: "84px 88px",
        availableLines: 11,
        maxQuoteSize: 52,
        headerBottom: 28,
        noteTop: 42,
        notePadTop: 30,
        footerTop: 28,
    },
    story: {
        padding: "112px 88px",
        availableLines: 21,
        maxQuoteSize: 58,
        headerBottom: 44,
        noteTop: 52,
        notePadTop: 36,
        footerTop: 44,
    },
};
const SANS_FONT = "DM Sans, system-ui, -apple-system, sans-serif";
const SERIF_FONT = "EB Garamond, Georgia, serif";

/** Find the character span `[start, end)` of `emphasisText` inside `text` (exact first, then case-insensitive). */
export function findEmphasisRange(text: string, emphasisText?: string): [number, number] | null {
    const query = emphasisText?.trim();
    if (!query || !text) return null;

    const exactIdx = text.indexOf(query);
    if (exactIdx !== -1) {
        return [exactIdx, exactIdx + query.length];
    }

    const foldedIdx = text.toLowerCase().indexOf(query.toLowerCase());
    if (foldedIdx !== -1) {
        return [foldedIdx, foldedIdx + query.length];
    }

    return null;
}

function buildAttributionLine(book?: BookInfo): string | null {
    const author = book?.author?.trim();
    const source = book?.source?.trim();
    if (author && source && author.toLowerCase() !== source.toLowerCase()) {
        return `${author} · ${source}`;
    }
    return author || source || null;
}

interface QuoteSegment {
    text: string;
    emphasized: boolean;
    baseOffset: number;
}

function renderInteractiveWords(
    segment: QuoteSegment,
    onWordSelect: (start: number, end: number) => void,
) {
    const parts = segment.text.split(/(\s+)/);
    let offset = segment.baseOffset;

    return parts.map((part, idx) => {
        const start = offset;
        offset += part.length;
        if (!part || /^\s+$/.test(part)) {
            return part;
        }
        const end = offset;
        return (
            <span
                key={`${start}-${idx}`}
                onClick={() => onWordSelect(start, end)}
                style={{ cursor: "pointer" }}
            >
                {part}
            </span>
        );
    });
}


export function ShareCard({
    kind,
    annotation,
    book,
    statsData,
    format,
    theme,
    showNote,
    emphasisText,
    footerLeft,
    footerRight,
    onWordSelect,
}: ShareCardProps) {
    const appTheme = useSettingsStore((s) => s.settings.theme);
    const appAccent = useSettingsStore((s) => s.settings.accentColor);
    const height = CARD_HEIGHTS[format];
    const isStory = format === "story";
    const colors = useMemo(
        () => getShareCardThemePalette(theme, appTheme, appAccent, annotation?.color),
        [theme, appTheme, appAccent, annotation?.color]
    );

    const text = annotation?.selectedText || "";
    const charCount = text.length;

    const layout = ANNOTATION_LAYOUT[format];

    const quoteFontSize = useMemo(() => {
        if (!text) return 52;
        const maxWidth = 1080 - 176;
        const avgCharWidth = 0.52;
        const charsPerLine = Math.floor(maxWidth / (avgCharWidth * 48));
        const noteLen = showNote && annotation?.noteContent ? annotation.noteContent.length : 0;
        const noteLines = noteLen > 0 ? Math.min(7, Math.max(3, Math.ceil(noteLen / 55) + 2)) : 0;
        const availableLines = layout.availableLines - noteLines;
        const maxChars = charsPerLine * Math.max(4, availableLines);
        const minSize = 26;
        const maxSize = layout.maxQuoteSize;

        if (charCount <= 0) return maxSize;
        const ratio = Math.min(1, maxChars / Math.max(1, charCount));
        const size = minSize + (maxSize - minSize) * Math.pow(ratio, 0.72);
        return Math.round(Math.max(minSize, Math.min(maxSize, size)));
    }, [text, layout, charCount, showNote, annotation?.noteContent]);

    const emphasisRange = useMemo(
        () => findEmphasisRange(text, emphasisText),
        [text, emphasisText],
    );

    const quoteSegments = useMemo<QuoteSegment[]>(() => {
        if (!text) return [];
        if (!emphasisRange) {
            return [{ text, emphasized: false, baseOffset: 0 }];
        }
        const [start, end] = emphasisRange;
        const segments: QuoteSegment[] = [];
        if (start > 0) {
            segments.push({ text: text.slice(0, start), emphasized: false, baseOffset: 0 });
        }
        segments.push({ text: text.slice(start, end), emphasized: true, baseOffset: start });
        if (end < text.length) {
            segments.push({ text: text.slice(end), emphasized: false, baseOffset: end });
        }
        return segments;
    }, [text, emphasisRange]);

    const attributionLine = useMemo(() => buildAttributionLine(book), [book]);
    const trimmedFooterLeft = footerLeft?.trim();
    const trimmedFooterRight = footerRight?.trim();

    const formattedDate = annotation?.createdAt
        ? new Date(annotation.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
        : null;

    const heatmapDays = useMemo(() => {
        const activityMap = new Map<string, number>();
        if (statsData?.dailyActivity) {
            for (const act of statsData.dailyActivity) {
                activityMap.set(act.date, act.minutes);
            }
        }
        const today = new Date();
        const days: Array<{ date: string; minutes: number; level: number }> = [];
        // 28 days: 4 weeks of 7 days
        for (let i = 27; i >= 0; i--) {
            const d = new Date(today);
            d.setDate(d.getDate() - i);
            const dateStr = localDateKey(d);
            const minutes = activityMap.get(dateStr) || 0;
            let level = 0;
            if (minutes > 0) level = 1;
            if (minutes >= 15) level = 2;
            if (minutes >= 30) level = 3;
            if (minutes >= 60) level = 4;
            days.push({ date: dateStr, minutes, level });
        }
        return days;
    }, [statsData?.dailyActivity]);

    const recentBooks: RecentlyReadBook[] = useMemo(() => {
        if (!statsData?.recentlyReading) return [];
        if (Array.isArray(statsData.recentlyReading)) {
            return statsData.recentlyReading.slice(0, 3);
        }
        return [statsData.recentlyReading];
    }, [statsData?.recentlyReading]);

    const cardContent = kind === "annotation" && annotation ? (
        <div style={{
            display: "flex",
            flexDirection: "column",
            height: "100%",
            fontFamily: SERIF_FONT,
            padding: layout.padding,
            boxSizing: "border-box",
        }}>
            {/* Top-left editorial attribution */}
            <div style={{ fontFamily: SANS_FONT, marginBottom: layout.headerBottom }}>
                <div style={{
                    fontSize: isStory ? 32 : 27,
                    fontWeight: 500,
                    color: colors.fg,
                    opacity: 0.86,
                    lineHeight: 1.3,
                }}>
                    {book?.title || "Untitled"}
                </div>
                {attributionLine && (
                    <div style={{
                        fontSize: isStory ? 24 : 21,
                        fontWeight: 400,
                        color: colors.subtext,
                        marginTop: 6,
                        lineHeight: 1.35,
                    }}>
                        {attributionLine}
                    </div>
                )}
            </div>

            {/* Centered editorial quote + optional NOTE */}
            <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center" }}>
                {annotation.selectedText && (
                    <div style={{
                        fontSize: quoteFontSize,
                        lineHeight: 1.48,
                        color: colors.fg,
                        textAlign: "left",
                    }}>
                        {quoteSegments.map((segment, index) => {
                            const content = onWordSelect
                                ? renderInteractiveWords(segment, onWordSelect)
                                : segment.text;
                            if (!segment.emphasized) {
                                return <span key={`seg-${index}`}>{content}</span>;
                            }
                            return (
                                <span
                                    key={`seg-${index}`}
                                    data-emphasis="true"
                                    style={{
                                        textDecorationLine: "underline",
                                        textDecorationStyle: "solid",
                                        textDecorationColor: colors.accent,
                                        textDecorationThickness: "3px",
                                        textUnderlineOffset: "8px",
                                        textDecorationSkipInk: "none",
                                    }}
                                >
                                    {content}
                                </span>
                            );
                        })}
                    </div>
                )}
                {showNote && annotation.noteContent && (
                    <div style={{
                        marginTop: annotation.selectedText ? layout.noteTop : 0,
                        paddingTop: annotation.selectedText ? layout.notePadTop : 0,
                        borderTop: `1px solid ${colors.border}`,
                        fontFamily: SANS_FONT,
                    }}>
                        <div style={{
                            fontSize: isStory ? 18 : 16,
                            fontWeight: 600,
                            letterSpacing: "0.1em",
                            textTransform: "uppercase",
                            color: colors.accent,
                            marginBottom: isStory ? 14 : 10,
                        }}>
                            NOTE
                        </div>
                        <div style={{
                            fontSize: isStory ? 28 : 24,
                            lineHeight: 1.55,
                            color: colors.fg,
                            opacity: 0.85,
                        }}>
                            {annotation.noteContent}
                        </div>
                    </div>
                )}
            </div>

            {/* Clean open bottom footer */}
            <div style={{
                marginTop: layout.footerTop,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 24,
                fontFamily: SANS_FONT,
            }}>
                {trimmedFooterLeft ? (
                    <span style={{
                        fontSize: isStory ? 24 : 21,
                        fontWeight: 400,
                        color: colors.subtext,
                        lineHeight: 1.3,
                    }}>
                        {trimmedFooterLeft}
                    </span>
                ) : (
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <div style={{ color: colors.accent, display: "flex", alignItems: "center" }}>
                            <TheoremLogo size={isStory ? 28 : 24} />
                        </div>
                        <span style={{
                            fontSize: isStory ? 22 : 19,
                            fontWeight: 500,
                            color: colors.subtext,
                            letterSpacing: "-0.01em",
                        }}>
                            Theorem Reader
                        </span>
                    </div>
                )}
                {trimmedFooterRight ? (
                    <span style={{
                        fontSize: isStory ? 24 : 21,
                        fontWeight: 400,
                        color: colors.subtext,
                        lineHeight: 1.3,
                    }}>
                        {trimmedFooterRight}
                    </span>
                ) : (!trimmedFooterLeft && formattedDate) ? (
                    <span style={{
                        fontSize: isStory ? 22 : 19,
                        fontWeight: 400,
                        color: colors.subtext,
                        lineHeight: 1.3,
                    }}>
                        {formattedDate}
                    </span>
                ) : null}
            </div>
        </div>
    ) : statsData ? (
        <div style={{
            display: "flex",
            flexDirection: "column",
            height: "100%",
            fontFamily: "system-ui, -apple-system, sans-serif",
            padding: isStory ? "88px 84px 64px 84px" : "36px 56px 32px 56px",
            position: "relative",
            boxSizing: "border-box",
            justifyContent: "space-between",
        }}>
            {/* 1. Header Row */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end" }}>
                <span style={{ fontSize: isStory ? 20 : 16, color: colors.subtext, fontWeight: 600 }}>
                    {new Date().toLocaleDateString("en-US", { month: "short", year: "numeric" })}
                </span>
            </div>

            {/* 2. Hero Section: Total Reading Time (Clean, confident, no redundant label) */}
            <div style={{ marginTop: isStory ? 24 : 8, marginBottom: isStory ? 20 : 8 }}>
                <div style={{
                    fontSize: isStory ? 124 : 82,
                    fontWeight: 300,
                    color: colors.fg,
                    lineHeight: 0.95,
                    letterSpacing: "-0.03em",
                }}>
                    {statsData.totalReadingTime > 0 ? formatReadingTime(statsData.totalReadingTime) : "0m"}
                </div>
            </div>

            {/* 3. Bento Metric Grid: 2x2 in Story, 1x4 in Square (Optimized without obvious redundant labels) */}
            <div style={{
                display: "grid",
                gridTemplateColumns: isStory ? "1fr 1fr" : "repeat(4, 1fr)",
                gap: isStory ? 20 : 12,
            }}>
                {/* Metric 1: Books Completed */}
                <div style={{
                    background: colors.cardBg,
                    border: `1px solid ${colors.border}`,
                    borderRadius: 0,
                    padding: isStory ? "24px 26px" : "12px 14px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                }}>
                    <div style={{ fontSize: isStory ? 18 : 13, color: colors.subtext, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                        Books Read
                    </div>
                    <div style={{ display: "flex", alignItems: "baseline", gap: isStory ? 10 : 6, marginTop: isStory ? 10 : 4 }}>
                        <span style={{ fontSize: isStory ? 52 : 34, fontWeight: 700, color: colors.fg, lineHeight: 1 }}>
                            {statsData.completedBooks}
                        </span>
                    </div>
                </div>

                {/* Metric 2: Streak */}
                <div style={{
                    background: colors.cardBg,
                    border: `1px solid ${colors.border}`,
                    borderRadius: 0,
                    padding: isStory ? "24px 26px" : "12px 14px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                }}>
                    <div style={{ fontSize: isStory ? 18 : 13, color: colors.subtext, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                        Streak
                    </div>
                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: isStory ? 8 : 4, marginTop: isStory ? 10 : 4 }}>
                        <span style={{ fontSize: isStory ? 52 : 34, fontWeight: 700, color: colors.accent, lineHeight: 1 }}>
                            {statsData.currentStreak}d
                        </span>
                        {statsData.longestStreak > 0 && (
                            <span style={{ fontSize: isStory ? 18 : 13, color: colors.subtext, fontWeight: 500 }}>
                                best {statsData.longestStreak}d
                            </span>
                        )}
                    </div>
                </div>

                {/* Metric 3: Yearly Goal */}
                <div style={{
                    background: colors.cardBg,
                    border: `1px solid ${colors.border}`,
                    borderRadius: 0,
                    padding: isStory ? "24px 26px" : "12px 14px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                }}>
                    <div style={{ fontSize: isStory ? 18 : 13, color: colors.subtext, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                        Yearly Goal
                    </div>
                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: isStory ? 8 : 4, marginTop: isStory ? 10 : 4 }}>
                        <span style={{ fontSize: isStory ? 44 : 26, fontWeight: 700, color: colors.fg, lineHeight: 1 }}>
                            {statsData.booksReadThisYear} <span style={{ fontSize: isStory ? 22 : 15, fontWeight: 500, color: colors.subtext }}>/ {statsData.yearlyBookGoal}</span>
                        </span>
                        <span style={{ fontSize: isStory ? 18 : 13, fontWeight: 700, color: colors.accent }}>
                            {Math.round((statsData.booksReadThisYear / Math.max(1, statsData.yearlyBookGoal)) * 100)}%
                        </span>
                    </div>
                </div>

                {/* Metric 4: Highlights */}
                <div style={{
                    background: colors.cardBg,
                    border: `1px solid ${colors.border}`,
                    borderRadius: 0,
                    padding: isStory ? "24px 26px" : "12px 14px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                }}>
                    <div style={{ fontSize: isStory ? 18 : 13, color: colors.subtext, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                        Highlights
                    </div>
                    <div style={{ display: "flex", alignItems: "baseline", gap: isStory ? 10 : 6, marginTop: isStory ? 10 : 4 }}>
                        <span style={{ fontSize: isStory ? 52 : 34, fontWeight: 700, color: colors.fg, lineHeight: 1 }}>
                            {statsData.totalHighlights}
                        </span>
                    </div>
                </div>
            </div>

            {/* 4. Activity Heatmap */}
            <div style={{
                background: colors.cardBg,
                border: `1px solid ${colors.border}`,
                borderRadius: 0,
                padding: isStory ? "28px 30px" : "14px 18px",
                display: "flex",
                flexDirection: "column",
                gap: isStory ? 16 : 8,
            }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <span style={{ fontSize: isStory ? 18 : 14, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.1em", color: colors.subtext }}>
                            Reading Consistency
                        </span>
                        <span style={{ fontSize: isStory ? 17 : 13, color: colors.subtext, fontWeight: 500 }}>
                            • Last 4 Weeks
                        </span>
                    </div>
                    {/* Intensity Legend */}
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span style={{ fontSize: isStory ? 15 : 12, color: colors.subtext, fontWeight: 500 }}>Less</span>
                        {[0, 1, 2, 3, 4].map((lvl) => (
                            <div
                                key={lvl}
                                style={{
                                    width: isStory ? 14 : 10,
                                    height: isStory ? 14 : 10,
                                    borderRadius: 0,
                                    background: lvl === 0 ? colors.border : colors.accent,
                                    opacity: lvl === 0 ? 0.35 : 0.3 + lvl * 0.175,
                                }}
                            />
                        ))}
                        <span style={{ fontSize: isStory ? 15 : 12, color: colors.subtext, fontWeight: 500 }}>More</span>
                    </div>
                </div>

                {/* 7 Columns x 4 Rows Grid */}
                <div style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(7, 1fr)",
                    gap: isStory ? 10 : 6,
                }}>
                    {heatmapDays.map((day) => (
                        <div
                            key={day.date}
                            data-date={day.date}
                            data-level={day.level}
                            style={{
                                height: isStory ? 44 : 20,
                                borderRadius: 0,
                                background: day.level === 0 ? colors.border : colors.accent,
                                opacity: day.level === 0 ? 0.3 : 0.3 + day.level * 0.175,
                                transition: "opacity 0.2s ease",
                            }}
                        />
                    ))}
                </div>
            </div>

            {/* 5. Recently Read (Top 3 with Cover Artworks, Clean, Direct on Canvas) */}
            {recentBooks.length > 0 ? (
                <div>
                    <div style={{
                        fontSize: isStory ? 17 : 14,
                        fontWeight: 700,
                        textTransform: "uppercase",
                        letterSpacing: "0.12em",
                        color: colors.accent,
                        marginBottom: isStory ? 14 : 10,
                    }}>
                        Recently Read
                    </div>
                    <div style={{
                        display: "grid",
                        gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                        gap: isStory ? 24 : 18,
                    }}>
                        {recentBooks.map((book, idx) => {
                            const isCompleted = Boolean(book.isCompleted || book.progress >= 0.99);
                            const progressPercent = Math.min(100, Math.round(book.progress * 100));
                            const cleanTitle = (book.title || "Untitled").replace(/_/g, " ").trim();

                            return (
                                <div key={idx} style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                                    {/* Cover Image Container (Clean, exact artwork, full width) */}
                                    <div style={{
                                        position: "relative",
                                        width: "100%",
                                        aspectRatio: "2 / 3",
                                        overflow: "hidden",
                                        border: `1px solid ${colors.border}`,
                                        background: colors.cardBg,
                                        boxShadow: "0 6px 18px rgba(0, 0, 0, 0.22)",
                                    }}>
                                        <TheoremBookCover
                                            title={cleanTitle}
                                            author={book.author}
                                            coverUrl={book.coverUrl}
                                            className="w-full h-full"
                                        />
                                    </div>

                                    {/* Metadata Row 1: Title */}
                                    <div style={{
                                        marginTop: isStory ? 12 : 8,
                                        fontSize: isStory ? 19 : 14,
                                        fontWeight: 700,
                                        color: colors.fg,
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap",
                                        lineHeight: 1.25,
                                    }}>
                                        {cleanTitle}
                                    </div>

                                    {/* Metadata Row 2: Author & Status (% or checkmark) */}
                                    <div style={{
                                        marginTop: 3,
                                        display: "flex",
                                        alignItems: "baseline",
                                        justifyContent: "space-between",
                                        gap: 6,
                                    }}>
                                        <div style={{
                                            fontSize: isStory ? 15 : 12,
                                            color: colors.subtext,
                                            fontWeight: 500,
                                            overflow: "hidden",
                                            textOverflow: "ellipsis",
                                            whiteSpace: "nowrap",
                                            flex: 1,
                                        }}>
                                            {book.author || "Unknown"}
                                        </div>
                                        <span style={{
                                            fontSize: isStory ? 15 : 12,
                                            fontWeight: 700,
                                            color: colors.accent,
                                            flexShrink: 0,
                                            whiteSpace: "nowrap",
                                        }}>
                                            {isCompleted ? "✓ 100%" : `${progressPercent}%`}
                                        </span>
                                    </div>

                                    {/* Progress Bar */}
                                    <div style={{
                                        marginTop: isStory ? 8 : 5,
                                        height: isStory ? 5 : 4,
                                        background: colors.progressTrack,
                                        borderRadius: 0,
                                        overflow: "hidden",
                                    }}>
                                        <div style={{
                                            height: "100%",
                                            width: `${isCompleted ? 100 : progressPercent}%`,
                                            background: colors.accent,
                                            borderRadius: 0,
                                        }} />
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            ) : null}

            {/* 6. Footer Watermark */}
            <div style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                paddingTop: isStory ? 24 : 14,
                borderTop: `1px solid ${colors.border}`,
            }}>
                <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                    <div style={{ color: colors.accent, display: "flex", alignItems: "center" }}>
                        <TheoremLogo size={isStory ? 40 : 30} />
                    </div>
                    <span style={{
                        fontSize: isStory ? 24 : 19,
                        fontWeight: 700,
                        color: colors.fg,
                        letterSpacing: "-0.01em",
                    }}>
                        Theorem
                    </span>
                </div>
                <span style={{ fontSize: isStory ? 18 : 14, color: colors.subtext, fontWeight: 500 }}>
                    theorem.fundaments.work
                </span>
            </div>
        </div>
    ) : null;

    return (
        <div style={{ width: CARD_WIDTH_PX, height, background: colors.bg, overflow: "hidden", position: "relative", boxSizing: "border-box" }}>
            {cardContent}
        </div>
    );
}
