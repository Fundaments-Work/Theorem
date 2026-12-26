import { useState, useCallback, useEffect, useRef } from "react";
import { Modal, ModalHeader, ModalBody, ModalFooter, Button, Chip, Checkbox, Spinner, TextInput } from "../../ui";
import { Download, Share2, CheckCircle, AlertCircle } from "lucide-react";
import { downloadImage, shareImageNative, buildImageFilename } from "../../core/lib/share";
import { ShareCard, findEmphasisRange, type CardFormat, type BookInfo, type StatsData } from "./ShareCard";
import type { Annotation } from "../../core/types";

const FOOTER_LEFT_STORAGE_KEY = "theorem-share-footer-left";
const FOOTER_RIGHT_STORAGE_KEY = "theorem-share-footer-right";

function readStoredString(key: string): string {
    try {
        return typeof window !== "undefined" ? (window.localStorage.getItem(key) ?? "") : "";
    } catch {
        return "";
    }
}

function writeStoredString(key: string, value: string): void {
    try {
        if (typeof window !== "undefined") {
            if (value) {
                window.localStorage.setItem(key, value);
            } else {
                window.localStorage.removeItem(key);
            }
        }
    } catch {
        // Ignore storage quota or private browsing errors
    }
}

interface AnnotationShareProps {
    kind: "annotation";
    annotation: Annotation;
    book: BookInfo | undefined;
}

interface StatsShareProps {
    kind: "stats";
    statsData: StatsData;
}

type ShareCardModalProps = (AnnotationShareProps | StatsShareProps) & {
    onClose: () => void;
};

const CARD_W = 1080;

const CARD_HEIGHTS: Record<CardFormat, number> = {
    portrait: 1350,
    square: 1080,
    story: 1920,
};

const ANNOTATION_FORMAT_OPTIONS: ReadonlyArray<readonly [CardFormat, string]> = [
    ["portrait", "Portrait (4:5)"],
    ["story", "Story (9:16)"],
];

const STATS_FORMAT_OPTIONS: ReadonlyArray<readonly [CardFormat, string]> = [
    ["square", "Square (1:1)"],
    ["story", "Story (9:16)"],
];

export function ShareCardModal(props: ShareCardModalProps) {
    const { kind, onClose } = props;
    const annotation = kind === "annotation" ? (props as AnnotationShareProps).annotation : undefined;
    const book = kind === "annotation" ? (props as AnnotationShareProps).book : undefined;
    const statsData = kind === "stats" ? (props as StatsShareProps).statsData : undefined;

    const [format, setFormat] = useState<CardFormat>(kind === "annotation" ? "portrait" : "square");
    const [showNote, setShowNote] = useState(true);
    const [emphasisText, setEmphasisText] = useState("");
    const [emphasisAnchor, setEmphasisAnchor] = useState<[number, number] | null>(null);
    const [footerLeft, setFooterLeft] = useState(() => readStoredString(FOOTER_LEFT_STORAGE_KEY));
    const [footerRight, setFooterRight] = useState(() => readStoredString(FOOTER_RIGHT_STORAGE_KEY));
    const [isGenerating, setIsGenerating] = useState(false);
    const [toast, setToast] = useState<{ type: "success" | "error"; message: string } | null>(null);

    const handleWordSelect = useCallback((wordStart: number, wordEnd: number) => {
        const quote = annotation?.selectedText;
        if (!quote) return;

        const currentRange = findEmphasisRange(quote, emphasisText);
        if (emphasisAnchor) {
            const [anchorStart, anchorEnd] = emphasisAnchor;
            if (wordStart === anchorStart && wordEnd === anchorEnd) {
                setEmphasisText("");
                setEmphasisAnchor(null);
                return;
            }
            const rangeStart = Math.min(anchorStart, wordStart);
            const rangeEnd = Math.max(anchorEnd, wordEnd);
            setEmphasisText(quote.slice(rangeStart, rangeEnd));
            setEmphasisAnchor(null);
            return;
        }

        if (currentRange && wordStart >= currentRange[0] && wordEnd <= currentRange[1]) {
            setEmphasisText("");
            setEmphasisAnchor(null);
            return;
        }

        setEmphasisText(quote.slice(wordStart, wordEnd));
        setEmphasisAnchor([wordStart, wordEnd]);
    }, [annotation?.selectedText, emphasisText, emphasisAnchor]);

    const handleFooterLeftChange = useCallback((value: string) => {
        setFooterLeft(value);
        writeStoredString(FOOTER_LEFT_STORAGE_KEY, value.trim());
    }, []);

    const handleFooterRightChange = useCallback((value: string) => {
        setFooterRight(value);
        writeStoredString(FOOTER_RIGHT_STORAGE_KEY, value.trim());
    }, []);

    const cardH = CARD_HEIGHTS[format];
    const formatOptions = kind === "annotation" ? ANNOTATION_FORMAT_OPTIONS : STATS_FORMAT_OPTIONS;

    const containerRef = useRef<HTMLDivElement>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    const [scale, setScale] = useState(0.28);

    // Dynamically calculate the scale to perfectly fit preview container without distortion
    useEffect(() => {
        const updateScale = () => {
            if (!containerRef.current) return;
            const { clientWidth, clientHeight } = containerRef.current;
            if (clientWidth > 0 && clientHeight > 0) {
                const padding = 32;
                const scaleX = (clientWidth - padding) / CARD_W;
                const scaleY = (clientHeight - padding) / cardH;
                const calculatedScale = Math.min(scaleX, scaleY, 0.45);
                setScale(Math.max(0.15, calculatedScale));
            }
        };

        updateScale();
        const observer = new ResizeObserver(updateScale);
        if (containerRef.current) {
            observer.observe(containerRef.current);
        }
        return () => observer.disconnect();
    }, [cardH]);

    useEffect(() => {
        if (toast) {
            const t = setTimeout(() => setToast(null), 3000);
            return () => clearTimeout(t);
        }
    }, [toast]);

    const generateBlob = useCallback(async (): Promise<Blob | null> => {
        if (!cardRef.current) return null;
        setIsGenerating(true);
        try {
            await document.fonts.ready;
            const { toBlob } = await import("html-to-image");
            const blob = await toBlob(cardRef.current, {
                quality: 0.95,
                pixelRatio: 2,
                cacheBust: true,
                width: CARD_W,
                height: cardH,
                style: {
                    transform: "none",
                    margin: "0",
                    borderRadius: "0",
                    boxShadow: "none",
                },
            });
            return blob;
        } catch {
            setToast({ type: "error", message: "Failed to generate high-resolution image" });
            return null;
        } finally {
            setIsGenerating(false);
        }
    }, [cardH]);

    const handleDownload = useCallback(async () => {
        const blob = await generateBlob();
        if (!blob) return;
        const filename = buildImageFilename(kind === "annotation" ? book?.title || "Highlight" : "ReadingStats");
        const result = await downloadImage(blob, filename);
        if (result.ok) {
            setToast({ type: "success", message: "Image saved" });
        } else if (result.reason !== "Cancelled") {
            setToast({ type: "error", message: result.reason });
        }
    }, [generateBlob, book, kind]);

    const handleNativeShare = useCallback(async () => {
        const blob = await generateBlob();
        if (!blob) return;
        try {
            await shareImageNative(blob, kind === "annotation" ? book?.title || "Highlight" : "ReadingStats");
            onClose();
        } catch {
            setToast({ type: "error", message: "Share failed" });
        }
    }, [generateBlob, book, kind, onClose]);

    return (
        <Modal isOpen={true} onClose={onClose} size="xl">
            <ModalHeader title={kind === "annotation" ? "Share Highlight" : "Share Reading Stats"} onClose={onClose} />
            <ModalBody className="flex flex-col md:flex-row gap-6 p-4 sm:p-6 items-stretch">
                {/* Real-time Live Scaled Preview Container */}
                <div
                    ref={containerRef}
                    className="flex-1 flex items-center justify-center bg-[var(--color-surface-muted)] border border-[var(--color-border)] p-4 relative min-h-[200px] sm:min-h-[320px] max-h-[45dvh] md:max-h-[460px] overflow-hidden"
                >
                    {isGenerating && (
                        <div className="absolute inset-0 z-[var(--z-popover)] flex items-center justify-center bg-[var(--color-overlay-medium)]">
                            <div className="flex items-center gap-2 font-sans text-sm text-[color:var(--color-text-primary)] bg-[var(--color-surface)] border border-[var(--color-border)] px-3 py-2">
                                <Spinner size="sm" />
                                Exporting high-res image...
                            </div>
                        </div>
                    )}

                    {/* Scaled Preview Wrapper with exact aspect ratio */}
                    <div
                        style={{
                            width: CARD_W * scale,
                            height: cardH * scale,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            position: "relative",
                            flexShrink: 0,
                        }}
                    >
                        <div
                            ref={cardRef}
                            style={{
                                width: CARD_W,
                                height: cardH,
                                transform: `scale(${scale})`,
                                transformOrigin: "top left",
                                position: "absolute",
                                top: 0,
                                left: 0,
                                borderRadius: 0,
                                overflow: "hidden",
                                boxShadow: "0 16px 48px -8px rgba(0, 0, 0, 0.2)",
                            }}
                        >
                            <ShareCard
                                kind={kind}
                                annotation={annotation}
                                book={book}
                                statsData={statsData}
                                format={format}
                                theme="match"
                                showNote={kind === "annotation" ? showNote : false}
                                emphasisText={kind === "annotation" ? emphasisText : undefined}
                                footerLeft={kind === "annotation" ? footerLeft : undefined}
                                footerRight={kind === "annotation" ? footerRight : undefined}
                                onWordSelect={kind === "annotation" ? handleWordSelect : undefined}
                            />
                        </div>
                    </div>
                </div>

                {/* Sidebar Options */}
                <div className="w-full md:w-64 flex flex-col gap-4 shrink-0 md:max-h-[460px] md:overflow-y-auto md:pr-1">
                    <div>
                        <h3 className="text-[11px] text-[color:var(--color-text-secondary)] mb-2">
                            Format
                        </h3>
                        <div className="grid grid-cols-2 md:grid-cols-1 gap-1.5">
                            {formatOptions.map(([val, label]) => (
                                <Chip
                                    key={val}
                                    active={format === val}
                                    onClick={() => setFormat(val)}
                                    className="w-full justify-center md:justify-start text-xs"
                                >
                                    {label}
                                </Chip>
                            ))}
                        </div>
                    </div>

                    {kind === "annotation" && annotation?.selectedText && (
                        <div>
                            <div className="flex items-center justify-between mb-1.5">
                                <label
                                    htmlFor="share-emphasis-input"
                                    className="text-[11px] text-[color:var(--color-text-secondary)]"
                                >
                                    Underline phrase
                                </label>
                                {emphasisText && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setEmphasisText("");
                                            setEmphasisAnchor(null);
                                        }}
                                        className="text-[11px] text-[color:var(--color-text-muted)] hover:text-[color:var(--color-accent)] cursor-pointer"
                                    >
                                        Clear
                                    </button>
                                )}
                            </div>
                            <TextInput
                                id="share-emphasis-input"
                                value={emphasisText}
                                onChange={(e) => {
                                    setEmphasisText(e.target.value);
                                    setEmphasisAnchor(null);
                                }}
                                placeholder="Type or click words..."
                                className="h-8 px-2.5 text-xs"
                            />
                            <p className="mt-1 text-[10px] leading-snug text-[color:var(--color-text-muted)]">
                                Click a start and end word in the quote to underline.
                            </p>
                        </div>
                    )}

                    {kind === "annotation" && (
                        <div className="flex flex-col gap-2.5">
                            <div>
                                <label
                                    htmlFor="share-footer-left-input"
                                    className="block text-[11px] text-[color:var(--color-text-secondary)] mb-1.5"
                                >
                                    Footer label
                                </label>
                                <TextInput
                                    id="share-footer-left-input"
                                    value={footerLeft}
                                    onChange={(e) => handleFooterLeftChange(e.target.value)}
                                    placeholder="Theorem Reader"
                                    className="h-8 px-2.5 text-xs"
                                />
                            </div>
                            <div>
                                <label
                                    htmlFor="share-footer-right-input"
                                    className="block text-[11px] text-[color:var(--color-text-secondary)] mb-1.5"
                                >
                                    Handle
                                </label>
                                <TextInput
                                    id="share-footer-right-input"
                                    value={footerRight}
                                    onChange={(e) => handleFooterRightChange(e.target.value)}
                                    placeholder="@handle"
                                    className="h-8 px-2.5 text-xs"
                                />
                            </div>
                            <p className="text-[10px] leading-snug text-[color:var(--color-text-muted)]">
                                Saved automatically for future highlights.
                            </p>
                        </div>
                    )}

                    {kind === "annotation" && annotation?.noteContent && (
                        <div>
                            <h3 className="text-[11px] text-[color:var(--color-text-secondary)] mb-2">
                                Options
                            </h3>
                            <Checkbox
                                label="Include my note"
                                checked={showNote}
                                onChange={(e) => setShowNote(e.target.checked)}
                            />
                        </div>
                    )}
                </div>
            </ModalBody>

            <ModalFooter className="flex-wrap">
                {toast && (
                    <div
                        role={toast.type === "error" ? "alert" : "status"}
                        aria-live="polite"
                        className={`absolute bottom-full left-0 right-0 mb-2 flex items-center justify-center gap-1.5 text-xs py-2 bg-[var(--color-surface)] border border-[var(--color-border)] ${toast.type === "success" ? "text-[color:var(--color-success)]" : "text-[color:var(--color-error)]"}`}
                    >
                        {toast.type === "success" ? <CheckCircle className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
                        {toast.message}
                    </div>
                )}
                <div className="flex-1" />
                <Button variant="ghost" onClick={onClose}>Cancel</Button>
                <Button variant="primary" onClick={handleDownload} disabled={isGenerating}>
                    <Download className="w-4 h-4" />
                    Download
                </Button>
                {typeof navigator !== "undefined" && typeof navigator.share === "function" && (
                    <Button onClick={handleNativeShare} disabled={isGenerating}>
                        <Share2 className="w-4 h-4" />
                        Share...
                    </Button>
                )}
            </ModalFooter>
        </Modal>
    );
}
