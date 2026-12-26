
import {
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useCallback,
    forwardRef,
    useImperativeHandle,
    useMemo,
    memo,
} from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { cn } from "../../../core/lib/utils";
import { isTauri, isWebKitBrowserEngine } from "../../../core/lib/env";
import { configurePdfJsWorker, getSharedPdfJsWorker, PDFJS_ASSET_OPTIONS } from "../../../core/lib/pdfjs-runtime";
import { isPlaceholderMetadataTitle } from "../../../core/lib/cover-extractor";
import { pdfFileNameStem } from "./pdf-display-title";
import * as pdfjsLib from "pdfjs-dist";
import { Dropdown, PageLoader } from "../../../ui";
import { AlertCircle, ChevronLeft, ChevronRight } from "lucide-react";
import { buildPdfSearchPattern, findPdfTextMatches, normalizeSearchText, pdfSearchExcerpt, pdfSearchLocation } from "./pdf-search";
import { formatPageIndicator, normalizePageLabels, pageLabelAt, pageNumberForLabel, parsePdfDate } from "./pdf-page-labels";
import { attachmentBytes, listPdfAttachments } from "./pdf-attachments";
import { clearPrintJob, printPdfDocument, type PrintOptions } from "./pdf-print";
import { viewRotation } from "./pdf-rotation";
import { isFastScroll } from "./pdf-render-quality";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { Annotation, HighlightColor, PdfZoomMode, SearchResult } from "../../../core/types";
import { PdfLinkHandlersContext, type PdfLinkHandlers } from "../components/PDFLinkLayer";
import { resolvePdfDestTarget, type PdfDestTarget, type PdfLink } from "./pdf-links";
import { buildPdfLensPreview, type PdfLensPreview } from "./pdf-lens";
import { pushPdfHistory, stepPdfHistory, type PdfHistoryEntry } from "./pdf-history";
import { captureZoomAnchor, resolveZoomAnchor, wheelZoomFactor, type ZoomAnchor } from "./pdf-zoom-anchor";
import { PageCanvas } from "./pdf/PdfPageCanvas";
import {
    ANDROID_CANVAS_RENDER_PAGE_WINDOW,
    buildPdfInfoCacheKey,
    buildPdfToc,
    clearPageTextContentCache,
    computeVirtualPageTops,
    DEFAULT_CANVAS_RENDER_PAGE_WINDOW,
    DEFAULT_SCALE,
    DEFAULT_ZOOM_MODE,
    DESTINATION_SETTLE_MS,
    EDGE_PREFETCH_MIN_INTERVAL_MS,
    EMPTY_ANNOTATIONS,
    findPageForScrollCenter,
    getCachedPdfDocumentInfo,
    getCssDimension,
    getFitPageScale,
    getFitPageScaleFromPts,
    getFitWidthScale,
    getFitWidthScaleFromPts,
    getNormalizedPageText,
    getPageTextContent,
    getPreferredPdfRangeChunkSize,
    getSpreads,
    HIGH_ZOOM_RENDER_WINDOW_SCALE,
    INITIAL_PAGE_LOAD_SIZE,
    INITIAL_RENDER_STABILIZATION_MS,
    isEditableKeyboardTarget,
    KEYBOARD_SCROLL_STEP_MIN_PX,
    KEYBOARD_SCROLL_STEP_RATIO,
    LENS_HOVER_DELAY_MS,
    LENS_PREVIEW_CSS_WIDTH,
    MAX_ZOOM,
    MIN_ZOOM,
    openExternalUrl,
    PAGE_EDGE_PREFETCH_COUNT,
    PAGE_LOAD_AHEAD_THRESHOLD,
    PAGE_LOAD_BATCH_SIZE,
    PAGE_PROXY_KEEP_WINDOW,
    PAGE_PROXY_LOAD_CONCURRENCY,
    PAGE_PROXY_PAGED_KEEP_WINDOW,
    PDF_SEARCH_EXACT_LIMIT,
    PDF_SEARCH_EXCERPT_CONTEXT_CHARS,
    PDF_TO_CSS_UNITS,
    type PageLayoutEntry,
    type PDFDocumentInfo,
    type PDFSearchState,
    type PdfStructure,
    renderedPageCache,
    renderPdfThumbnail,
    RESIZE_OBSERVER_DEBOUNCE_MS,
    setCachedPdfDocumentInfo,
    TauriPdfRangeTransport,
    toSerializablePdfData,
    VIEWPORT_INTERACTION_IDLE_MS,
    WEBKIT_CANVAS_RENDER_PAGE_WINDOW,
    WEBKIT_TEXT_LAYER_PAGE_WINDOW,
    WHEEL_ZOOM_SETTLE_MS,
    ZOOM_SETTLE_EPSILON,
    ZOOM_STEP,
} from "./pdf/pdf-helpers";

export type { PDFDocumentInfo, PDFSearchState };

import "./pdfjs-engine.css";
import {
    extractPdfPageLines,
    extractPdfPageTextForTts,
    type PdfTextLayerItemLike,
} from "../audio/pdf-tts";

configurePdfJsWorker(pdfjsLib);

export interface PDFJsEngineProps {
    pdfPath: string;
    pdfData?: Uint8Array;
    originalFilename?: string;
    /**
     * The book's real on-disk file name (e.g. `0132180146.pdf`).
     *
     * Distinct from `originalFilename`, which carries the library *title*. Used
     * only to recognise a PDF `Title` that merely echoes the file name, which
     * scanners and archival tools emit routinely.
     */
    sourceFilename?: string;
    initialPage?: number;
    initialZoom?: number;
    initialZoomMode?: PdfZoomMode;
    presentationMode?: 'scroll' | 'paged' | 'two-page';
    onPresentationModeChange?: (mode: 'scroll' | 'paged' | 'two-page') => void;
    onLoad?: (info: PDFDocumentInfo) => void;
    onError?: (error: Error) => void;
    onPageChange?: (page: number, totalPages: number, scale: number) => void;
    onZoomModeChange?: (mode: PdfZoomMode) => void;
    onViewportTap?: () => void;
    showControls?: boolean;
    className?: string;
    annotations?: Annotation[];
    annotationMode?: 'none' | 'highlight' | 'pen' | 'text' | 'erase';
    highlightColor?: HighlightColor;
    penColor?: HighlightColor;
    penWidth?: number;
    onAnnotationAdd?: (annotation: Partial<Annotation>) => void;
    onAnnotationChange?: (annotation: Annotation) => void;
    onAnnotationRemove?: (id: string) => void;
    /** Back/forward availability after link, TOC and page jumps. */
    onHistoryChange?: (state: { canGoBack: boolean; canGoForward: boolean }) => void;
    /** Theorem Lens preview for an internal link; null asks to hide a hover preview. */
    onLinkPreview?: (event: PdfLinkPreviewEvent | null) => void;
}

export interface PdfLinkPreviewEvent {
    preview: PdfLensPreview;
    target: PdfDestTarget;
    /** Viewport rect of the link that triggered the preview. */
    anchorRect: { top: number; left: number; right: number; bottom: number; width: number; height: number };
    /** Hover previews close when the pointer leaves; tap previews stay until dismissed. */
    mode: "hover" | "tap";
}

export interface PDFJsEngineRef {
    goToPage: (page: number) => void;
    nextPage: () => void;
    prevPage: () => void;
    zoomIn: () => void;
    zoomOut: () => void;
    zoomReset: () => void;
    setZoom: (scale: number) => void;
    getZoom: () => number;
    getCurrentPage: () => number;
    getTotalPages: () => number;
    rotateClockwise: () => void;
    rotateCounterClockwise: () => void;
    zoomFitPage: () => void;
    zoomFitWidth: () => void;
    setPresentationMode: (mode: 'scroll' | 'paged' | 'two-page') => void;
    getPresentationMode: () => 'scroll' | 'paged' | 'two-page';
    search: (query: string, options?: { matchCase?: boolean; wholeWord?: boolean }) => AsyncGenerator<SearchResult | { progress: number } | "done">;
    clearSearch: () => void;
    goBack: () => void;
    goForward: () => void;
    canGoBack: () => boolean;
    canGoForward: () => boolean;
    /** Jump to a resolved destination (records history), e.g. from the Lens. */
    goToDestination: (target: PdfDestTarget) => void;
    getPageLabel: (pageNumber: number) => string | undefined;
    getPageNumberFromLabel: (label: string) => number | null;
    /** Bytes and name of an embedded file listed in `PDFDocumentInfo.attachments`. */
    getAttachment: (key: string) => Promise<{ name: string; bytes: Uint8Array } | null>;
    /** Render every page for printing, then open the print dialog. */
    print: (options?: PrintOptions) => Promise<void>;
    /** Extract narration-ready text from the active page(s), stripping headers/footers. */
    getVisiblePageTextForTts: () => Promise<{ text: string; startWordId: string; isScanned?: boolean } | null>;
    /** Extract narration-ready text for the upcoming page (used for neural prefetch). */
    getNextPageTextForTts: () => Promise<{ text: string; startWordId: string } | null>;
    /** JPEG of a page `cssWidth` CSS px wide, rendered after all visible pages. */
    renderThumbnail: (pageNumber: number, cssWidth: number, signal?: AbortSignal) => Promise<Blob | null>;
}

/**
 * How long a parked scroll jump keeps retrying before giving up.
 *
 * A jump target is often not in the DOM yet (pages are virtualized) and
 * `loadSpecificPages` may early-return without touching `pages` when the
 * target is already loaded or in flight, so no state change re-triggers the
 * layout effect. This deadline-bounded rAF loop retries on its own instead of
 * relying on a coincidental re-render.
 */
const PENDING_SCROLL_RETRY_MS = 1200;









export const PDFJsEngine = memo(forwardRef<PDFJsEngineRef, PDFJsEngineProps>(
    function PDFJsEngine({
        pdfPath, pdfData, originalFilename, sourceFilename,
        initialPage = 1, initialZoom = DEFAULT_SCALE, initialZoomMode = DEFAULT_ZOOM_MODE,
        presentationMode: initialPresentationMode = 'scroll', onPresentationModeChange,
        onLoad, onError, onPageChange, onZoomModeChange, onViewportTap, showControls = true, className,
        annotations = [], annotationMode = 'none',
        highlightColor = "yellow", penColor = "blue", penWidth = 2,
        onAnnotationAdd, onAnnotationChange, onAnnotationRemove,
        onHistoryChange, onLinkPreview,
    }, ref) {
        const containerRef = useRef<HTMLDivElement>(null);
        const zoomContainerRef = useRef<HTMLDivElement>(null);
        /**
         * Starts `true`: before the load effect runs there is nothing to show but
         * empty page slots, and painting those before the loader is what made a PDF
         * open on a blank page template instead of a spinner.
         */
        const [isLoading, setIsLoading] = useState(true);
        /** rAF handle for the reveal-on-converged check. */
        const revealRafRef = useRef<number | null>(null);
        const loadingGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
        const [error, setError] = useState<string | null>(null);
        const [currentPage, setCurrentPage] = useState(initialPage);
        const [totalPages, setTotalPages] = useState(0);
        const [pageLabels, setPageLabels] = useState<string[] | null>(null);
        const [scale, setScale] = useState(DEFAULT_SCALE);
        const [rotation, setRotation] = useState(0);
        const rotationRef = useRef(0);
        rotationRef.current = rotation;
        const [presentationMode, setPresentationModeState] = useState<'scroll' | 'paged' | 'two-page'>(initialPresentationMode);
        const presentationModeRef = useRef<'scroll' | 'paged' | 'two-page'>(initialPresentationMode);
        const [activeSearchQuery, setActiveSearchQuery] = useState<string>("");


        const [isViewportInteracting, setIsViewportInteracting] = useState(false);
        const [isInitialRenderStabilizing, setIsInitialRenderStabilizing] = useState(false);
        const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null);
        // Free a print job's page images when the reader closes.
        useEffect(() => clearPrintJob, []);
        const [pages, setPages] = useState<PDFPageProxy[]>([]);
        const firstLoadedPage = useMemo(() => pages.length > 0 ? pages[0] : undefined, [pages]);
        const hasAppliedInitialViewStateRef = useRef(false);
        const initialPageRestoreTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
        const interactionIdleTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
        
        const loadingTaskRef = useRef<any>(null);
        const pendingScrollPageRef = useRef<number | null>(null);
        /** rAF handle for the bounded retry loop started by `retryPendingScroll`. */
        const pendingScrollRetryRafRef = useRef<number | null>(null);
        const pendingScrollAdjustmentRef = useRef<ZoomAnchor | null>(null);
        /**
         * Visual zoom preview (CSS transform on the zoom container) waiting for
         * the real re-layout. Cleared in the same layout pass that applies the
         * new scale and scroll, so the swap is invisible.
         */
        const zoomPreviewActiveRef = useRef(false);
        /** In-progress Ctrl+wheel gesture; kept in a ref so effect re-subscriptions keep it. */
        const wheelGestureRef = useRef<{ targetScale: number; focus: { x: number; y: number }; timer: ReturnType<typeof setTimeout> | null } | null>(null);
        const loadingPageNumbersRef = useRef<Set<number>>(new Set());
        const loadedPageBoundsRef = useRef<{ min: number; max: number }>({ min: 0, max: 0 });
        const lastEdgePrefetchAtRef = useRef(0);
        const lastScrollTopRef = useRef(0);
        const lastScrollTimeRef = useRef(0);
        const pageLayoutRef = useRef<PageLayoutEntry[]>([]);
        const currentPageRef = useRef(initialPage);
        const totalPagesRef = useRef(0);
        const scaleRef = useRef(DEFAULT_SCALE);
        const initialPageToRestoreRef = useRef(initialPage);
        const zoomModeRef = useRef<PdfZoomMode>(initialZoomMode);
        const searchSessionRef = useRef(0);
        /** Pre-computed cumulative page-top positions from `prefetch_pdf_structure`. */
        const pageTopsRef = useRef<Float64Array>(new Float64Array(0));
        /** Raw structure returned by the Rust `prefetch_pdf_structure` command. */
        const prefetchedStructureRef = useRef<PdfStructure | null>(null);
        /** Target page currently being navigated to via programmatic jump. Suppresses intermediate scroll overwrites. */
        const isNavigatingPageRef = useRef<number | null>(null);
        const navigationTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
        /** IntersectionObserver watching placeholder divs for lazy pre-fetching */
        const placeholderObserverRef = useRef<IntersectionObserver | null>(null);
        
        const resizeDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
        

        const isDesktopWebKit = useMemo(() => isWebKitBrowserEngine(), []);
        const isAndroidRuntime = useMemo(
            () => typeof navigator !== "undefined" && /android/i.test(navigator.userAgent),
            [],
        );
        const canvasRenderWindow = isDesktopWebKit
            ? WEBKIT_CANVAS_RENDER_PAGE_WINDOW
            : isAndroidRuntime
                ? ANDROID_CANVAS_RENDER_PAGE_WINDOW
                : DEFAULT_CANVAS_RENDER_PAGE_WINDOW;
        
        const textLayerPageWindow = isDesktopWebKit
            ? Math.max(WEBKIT_TEXT_LAYER_PAGE_WINDOW, canvasRenderWindow)
            : Math.max(1, canvasRenderWindow);
        const enableTextLayer = true;
        const useStreamTextLayer = !isDesktopWebKit;

        const callbacksRef = useRef({ onLoad, onError, onPageChange, onZoomModeChange });
        useEffect(() => { callbacksRef.current = { onLoad, onError, onPageChange, onZoomModeChange }; }, [onLoad, onError, onPageChange, onZoomModeChange]);

        useEffect(() => { currentPageRef.current = currentPage; }, [currentPage]);
        useEffect(() => { totalPagesRef.current = totalPages; }, [totalPages]);
        useEffect(() => { scaleRef.current = scale; }, [scale]);
        useEffect(() => {
            if (pages.length === 0) {
                loadedPageBoundsRef.current = { min: 0, max: 0 };
                return;
            }
            loadedPageBoundsRef.current = {
                min: pages[0]?.pageNumber ?? 0,
                max: pages[pages.length - 1]?.pageNumber ?? 0,
            };
        }, [pages]);

        const markViewportInteracting = useCallback(() => {
            setIsViewportInteracting((prev) => (prev ? prev : true));
            if (interactionIdleTimeoutRef.current) clearTimeout(interactionIdleTimeoutRef.current);
            interactionIdleTimeoutRef.current = setTimeout(() => {
                interactionIdleTimeoutRef.current = null;
                setIsViewportInteracting(false);
            }, VIEWPORT_INTERACTION_IDLE_MS);
        }, []);

        useEffect(() => () => {
            if (interactionIdleTimeoutRef.current) {
                clearTimeout(interactionIdleTimeoutRef.current);
                interactionIdleTimeoutRef.current = null;
            }
            if (revealRafRef.current !== null) { cancelAnimationFrame(revealRafRef.current); revealRafRef.current = null; }
        }, []);

        const prunePageProxyCache = useCallback((existingPages: PDFPageProxy[], centerPage: number, pageCount: number) => {
            if (existingPages.length === 0) return existingPages;
            if (presentationModeRef.current === 'paged') {
                const keepStart = Math.max(1, centerPage - PAGE_PROXY_PAGED_KEEP_WINDOW);
                const keepEnd = Math.min(pageCount, centerPage + PAGE_PROXY_PAGED_KEEP_WINDOW);
                let changed = false;
                const nextPages: PDFPageProxy[] = [];
                for (const page of existingPages) {
                    if (page.pageNumber < keepStart || page.pageNumber > keepEnd) { changed = true; page.cleanup(); continue; }
                    nextPages.push(page);
                }
                return changed ? nextPages : existingPages;
            }
            // In continuous scroll mode, retain loaded page proxies to preserve exact DOM layout height
            // and prevent scroll jumps, blank pages, or halting. Prune only under extreme memory pressure (>80 pages).
            if (existingPages.length <= 80) return existingPages;
            const keepStart = Math.max(1, centerPage - PAGE_PROXY_KEEP_WINDOW);
            const keepEnd = Math.min(pageCount, centerPage + PAGE_PROXY_KEEP_WINDOW);
            let changed = false;
            const nextPages: PDFPageProxy[] = [];
            for (const page of existingPages) {
                if (page.pageNumber < keepStart || page.pageNumber > keepEnd) { changed = true; page.cleanup(); continue; }
                nextPages.push(page);
            }
            return changed ? nextPages : existingPages;
        }, []);

        const rebuildPageLayout = useCallback(() => {
            const container = containerRef.current;
            if (!container) { pageLayoutRef.current = []; return; }
            const total = totalPagesRef.current;
            const currentScale = scaleRef.current;
            const mode = presentationModeRef.current;

            if (total <= 0) {
                pageLayoutRef.current = [];
                return;
            }

            const pageNodes = container.querySelectorAll<HTMLElement>(".pdf-page-wrapper");
            // If few nodes are mounted (e.g. <= 8 in paged mode or small document), direct measurement is instant.
            // For large document lists, sampling the first slots and computing mathematically
            // eliminates massive layout thrashing (forced reflows across hundreds of DOM nodes).
            if (pageNodes.length > 0 && pageNodes.length <= 8) {
                const entries: PageLayoutEntry[] = [];
                for (let i = 0; i < pageNodes.length; i++) {
                    const node = pageNodes[i];
                    const pageNumber = Number(node.dataset.pageNumber);
                    if (!Number.isFinite(pageNumber)) continue;
                    entries.push({ pageNumber, top: node.offsetTop, bottom: node.offsetTop + node.offsetHeight, left: node.offsetLeft, width: node.offsetWidth });
                }
                entries.sort((l, r) => l.pageNumber - r.pageNumber);
                pageLayoutRef.current = entries;

                const maxPage = entries[entries.length - 1].pageNumber;
                const tops = new Float64Array(Math.max(total, maxPage));
                for (let i = 0; i < entries.length; i++) {
                    const e = entries[i];
                    if (e.pageNumber - 1 < tops.length) {
                        tops[e.pageNumber - 1] = e.top;
                    }
                }
                pageTopsRef.current = tops;
                return;
            }

            const prefetched = prefetchedStructureRef.current;
            const defWidthPt = prefetched?.default_width_pt ?? (firstLoadedPage ? firstLoadedPage.getViewport({ scale: 1 }).width / PDF_TO_CSS_UNITS : 612);
            const defHeightPt = prefetched?.default_height_pt ?? (firstLoadedPage ? firstLoadedPage.getViewport({ scale: 1 }).height / PDF_TO_CSS_UNITS : 792);

            const isSmall = container.clientWidth < 640;
            const fallbackTopPad = isSmall ? 8 : 16;
            const fallbackGap = isSmall ? 8 : 16;

            const firstNode = pageNodes.length > 0 ? pageNodes[0] : null;
            // The first page of the next row: in two-page mode pages 1 and 2 share a row.
            const nextRowNode = pageNodes[mode === 'two-page' ? 2 : 1] ?? null;
            const topPad = firstNode ? firstNode.offsetTop : fallbackTopPad;
            const defaultH = Math.max(1, getCssDimension(defHeightPt * PDF_TO_CSS_UNITS * currentScale, isDesktopWebKit)) + 2;
            const defaultW = Math.max(1, getCssDimension(defWidthPt * PDF_TO_CSS_UNITS * currentScale, isDesktopWebKit)) + 2;
            const gap = (firstNode && nextRowNode)
                ? Math.max(0, nextRowNode.offsetTop - (firstNode.offsetTop + firstNode.offsetHeight))
                : fallbackGap;

            const entries: PageLayoutEntry[] = new Array(total);
            const tops = new Float64Array(total);
            const containerWidth = container.clientWidth;

            if (mode === 'paged') {
                const left = Math.max(0, (containerWidth - defaultW) / 2);
                for (let i = 0; i < total; i++) {
                    const pageNum = i + 1;
                    entries[i] = { pageNumber: pageNum, top: 0, bottom: defaultH, left, width: defaultW };
                    tops[i] = 0;
                }
            } else if (mode === 'two-page') {
                const spreadGap = isSmall ? 8 : 16;
                const halfW = containerWidth / 2;
                for (let i = 0; i < total; i++) {
                    const pageNum = i + 1;
                    // Same rows as getSpreads: [1,2], [3,4], ...
                    const spreadIndex = Math.floor((pageNum - 1) / 2);
                    const isLeft = pageNum % 2 === 1;
                    const top = topPad + spreadIndex * (defaultH + gap);
                    const left = isLeft
                        ? Math.max(0, halfW - spreadGap / 2 - defaultW)
                        : Math.max(0, halfW + spreadGap / 2);
                    entries[i] = { pageNumber: pageNum, top, bottom: top + defaultH, left, width: defaultW };
                    tops[i] = top;
                }
            } else {
                let currentY = topPad;
                const left = Math.max(0, (containerWidth - defaultW) / 2);
                for (let i = 0; i < total; i++) {
                    const pageNum = i + 1;
                    entries[i] = { pageNumber: pageNum, top: currentY, bottom: currentY + defaultH, left, width: defaultW };
                    tops[i] = currentY;
                    currentY += defaultH + gap;
                }
            }

            pageLayoutRef.current = entries;
            pageTopsRef.current = tops;
        }, [isDesktopWebKit, firstLoadedPage]);

        const scrollToPage = useCallback((targetPage: number, behavior: ScrollBehavior = "smooth"): boolean => {
            if (presentationModeRef.current === 'paged') {
                containerRef.current?.scrollTo({ top: 0, left: 0, behavior: "auto" });
                return true;
            }
            const container = containerRef.current;
            if (!container) return false;

            // 1. Primary: query the exact DOM node for targetPage (100% pixel-perfect layout)
            const pageNode = container.querySelector<HTMLElement>(`.pdf-page-wrapper[data-page-number="${targetPage}"]`);
            if (pageNode) {
                container.scrollTo({ top: Math.max(0, pageNode.offsetTop - 8), behavior });
                return true;
            }

            // 2. Fallback: use pre-computed or measured pageTops
            const tops = pageTopsRef.current;
            const idx = targetPage - 1;
            if (tops.length > idx && tops.length > 0 && tops[idx] > 0) {
                container.scrollTo({ top: Math.max(0, tops[idx] - 8), behavior });
                return true;
            }

            return false;
        }, []);

        const retryPendingScroll = useCallback((
            targetPage: number,
            behavior: ScrollBehavior,
            deadline: number = Date.now() + PENDING_SCROLL_RETRY_MS,
        ) => {
            // Superseded by a newer jump, or the document was torn down.
            if (pendingScrollPageRef.current !== targetPage) return;

            rebuildPageLayout();
            if (scrollToPage(targetPage, behavior)) {
                pendingScrollPageRef.current = null;
                pendingScrollRetryRafRef.current = null;
                return;
            }

            if (Date.now() < deadline) {
                pendingScrollRetryRafRef.current = window.requestAnimationFrame(() => {
                    retryPendingScroll(targetPage, behavior, deadline);
                });
            }
        }, [rebuildPageLayout, scrollToPage]);

        useLayoutEffect(() => {
            const rafId = window.requestAnimationFrame(() => {
                rebuildPageLayout();
                if (pendingScrollPageRef.current !== null && presentationModeRef.current !== 'paged') {
                    const target = pendingScrollPageRef.current;
                    if (scrollToPage(target, "smooth")) {
                        pendingScrollPageRef.current = null;
                    }
                }
            });
            return () => { cancelAnimationFrame(rafId); };
        }, [pages, scale, rotation, totalPages, rebuildPageLayout, scrollToPage]);

        useLayoutEffect(() => {
            const container = containerRef.current;
            // Page sizes for the new scale are already applied (children's layout
            // effects run first), so measure, then put the anchor back under the focus.
            if (zoomPreviewActiveRef.current && zoomContainerRef.current) {
                zoomPreviewActiveRef.current = false;
                zoomContainerRef.current.style.transform = "";
                zoomContainerRef.current.style.transformOrigin = "";
                zoomContainerRef.current.style.willChange = "";
            }
            rebuildPageLayout();
            const anchor = pendingScrollAdjustmentRef.current;
            if (container && anchor && Math.abs(anchor.scale - scale) < 0.001) {
                pendingScrollAdjustmentRef.current = null;
                const position = resolveZoomAnchor(pageLayoutRef.current, anchor);
                if (position) {
                    container.scrollLeft = position.left;
                    container.scrollTop = position.top;
                }
            }
        }, [scale, rebuildPageLayout]);

        const setZoomMode = useCallback((mode: PdfZoomMode, force = false) => {
            if (!force && zoomModeRef.current === mode) return;
            zoomModeRef.current = mode;
            callbacksRef.current.onZoomModeChange?.(mode);
        }, []);

        const applyZoom = useCallback((
            requestedScale: number,
            options?: {
                mode?: PdfZoomMode;
                preserveMode?: boolean;
                /** Focus point (px from the container's top-left) kept fixed; default: viewport centre; false: no anchoring. */
                anchor?: { x: number; y: number } | false;
            },
        ): number => {
            const clampedScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, requestedScale));
            if (options?.mode) setZoomMode(options.mode);
            else if (!options?.preserveMode) setZoomMode("custom");
            if (Math.abs(clampedScale - scaleRef.current) < 0.0001) {
                if (zoomPreviewActiveRef.current && zoomContainerRef.current) {
                    zoomPreviewActiveRef.current = false;
                    zoomContainerRef.current.style.transform = "";
                    zoomContainerRef.current.style.transformOrigin = "";
                    zoomContainerRef.current.style.willChange = "";
                }
                return scaleRef.current;
            }

            const oldScale = scaleRef.current;
            scaleRef.current = clampedScale;

            // Keep the page point under the focus fixed across the re-layout.
            const container = containerRef.current;
            if (container && options?.anchor !== false && Math.abs(clampedScale - oldScale) > 0.0001) {
                if (pageLayoutRef.current.length === 0) rebuildPageLayout();
                const focus = options?.anchor ?? { x: container.clientWidth / 2, y: container.clientHeight / 2 };
                pendingScrollAdjustmentRef.current = captureZoomAnchor(
                    pageLayoutRef.current,
                    container.scrollLeft,
                    container.scrollTop,
                    focus.x,
                    focus.y,
                    clampedScale,
                );
            } else {
                pendingScrollAdjustmentRef.current = null;
            }

            setScale(clampedScale);
            callbacksRef.current.onPageChange?.(currentPageRef.current, totalPagesRef.current, clampedScale);
            return clampedScale;
        }, [setZoomMode, rebuildPageLayout]);

        // Keep pageTopsRef in sync with scale changes so that scrollToPage remains accurate
        // after the user zooms in or out.
        useEffect(() => {
            const struct = prefetchedStructureRef.current;
            if (!struct || struct.total_pages <= 0) return;
            pageTopsRef.current = computeVirtualPageTops(
                struct.total_pages,
                struct.default_height_pt,
                scale,
                presentationModeRef.current === 'two-page',
            );
        }, [scale, presentationMode]);

        useEffect(() => {
            const container = containerRef.current;
            if (!container || typeof ResizeObserver === "undefined") return;
            const observer = new ResizeObserver(() => {
                if (resizeDebounceTimerRef.current !== null) clearTimeout(resizeDebounceTimerRef.current);
                resizeDebounceTimerRef.current = setTimeout(() => {
                    resizeDebounceTimerRef.current = null;
                    window.requestAnimationFrame(() => {
                        rebuildPageLayout();
                        const fp = pages[0];
                        if (fp && containerRef.current) {
                            const isTwoPage = presentationModeRef.current === 'two-page';
                            if (zoomModeRef.current === 'width-fit') {
                                applyZoom(getFitWidthScale(containerRef.current, fp, isTwoPage), { preserveMode: true });
                            } else if (zoomModeRef.current === 'page-fit') {
                                applyZoom(getFitPageScale(containerRef.current, fp, isTwoPage), { preserveMode: true });
                            }
                        }
                    });
                }, RESIZE_OBSERVER_DEBOUNCE_MS);
            });
            observer.observe(container);
            return () => {
                observer.disconnect();
                if (resizeDebounceTimerRef.current !== null) { clearTimeout(resizeDebounceTimerRef.current); resizeDebounceTimerRef.current = null; }
            };
        }, [rebuildPageLayout, applyZoom, pages]);

        useEffect(() => {
            if (presentationModeRef.current === initialPresentationMode) return;
            presentationModeRef.current = initialPresentationMode;
            setPresentationModeState(initialPresentationMode);
            const isTwoPage = initialPresentationMode === 'two-page';
            const fp = pages[0];
            if (containerRef.current && fp) {
                if (initialPresentationMode === 'paged') {
                    applyZoom(getFitPageScale(containerRef.current, fp, false), { mode: "page-fit", preserveMode: true });
                } else if (isTwoPage) {
                    const nextScale = zoomModeRef.current === 'page-fit'
                        ? getFitPageScale(containerRef.current, fp, true)
                        : getFitWidthScale(containerRef.current, fp, true);
                    applyZoom(nextScale, { mode: zoomModeRef.current, preserveMode: true });
                } else {
                    const nextScale = zoomModeRef.current === 'page-fit'
                        ? getFitPageScale(containerRef.current, fp, false)
                        : getFitWidthScale(containerRef.current, fp, false);
                    applyZoom(nextScale, { mode: zoomModeRef.current, preserveMode: true });
                }
            }
        }, [initialPresentationMode, pages, applyZoom]);

        const getLoadedPageNumbers = useCallback(() => new Set(pages.map((page) => page.pageNumber)), [pages]);

        const loadSpecificPages = useCallback(async (pageNumbers: number[]) => {
            if (!pdfDocument) return false;
            const loadedPageNumbers = getLoadedPageNumbers();
            const numbersToLoad = pageNumbers
                .filter((pn) => pn >= 1 && pn <= pdfDocument.numPages)
                .filter((pn) => !loadedPageNumbers.has(pn))
                .filter((pn) => !loadingPageNumbersRef.current.has(pn));
            if (numbersToLoad.length === 0) return false;
            numbersToLoad.forEach((pn) => loadingPageNumbersRef.current.add(pn));
            try {
                let loadedAnyPage = false;
                for (let offset = 0; offset < numbersToLoad.length; offset += PAGE_PROXY_LOAD_CONCURRENCY) {
                    const batchNumbers = numbersToLoad.slice(offset, offset + PAGE_PROXY_LOAD_CONCURRENCY);
                    if (batchNumbers.length === 0) continue;
                    const loadedBatch = await Promise.all(batchNumbers.map(async (pageNumber) => {
                        try {
                            return await pdfDocument.getPage(pageNumber);
                        } catch (error) {
                            const msg = error instanceof Error ? error.message : String(error);
                            if (!msg.includes("Transport") && !msg.includes("destroyed")) {
                            }
                            return null;
                        }
                    }));
                    const resolvedPages = loadedBatch.filter((page): page is PDFPageProxy => page !== null);
                    if (resolvedPages.length === 0) continue;
                    loadedAnyPage = true;
                    setPages((previousPages) => {
                        const pageMap = new Map(previousPages.map((p) => [p.pageNumber, p]));
                        for (const page of resolvedPages) pageMap.set(page.pageNumber, page);
                        const mergedPages = Array.from(pageMap.values()).sort((l, r) => l.pageNumber - r.pageNumber);
                        return prunePageProxyCache(mergedPages, currentPageRef.current, pdfDocument.numPages);
                    });
                }
                return loadedAnyPage;
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                if (!msg.includes("Transport") && !msg.includes("destroyed")) 
                return false;
            } finally {
                numbersToLoad.forEach((pn) => loadingPageNumbersRef.current.delete(pn));
            }
        }, [getLoadedPageNumbers, pdfDocument, prunePageProxyCache]);

        useEffect(() => {
            if (typeof IntersectionObserver === "undefined") return;
            const observer = new IntersectionObserver(
                (entries) => {
                    const pagesToLoad: number[] = [];
                    for (const entry of entries) {
                        if (entry.isIntersecting) {
                            const pn = Number((entry.target as HTMLElement).dataset.pageNumber);
                            if (pn && !loadingPageNumbersRef.current.has(pn)) {
                                pagesToLoad.push(pn);
                            }
                        }
                    }
                    if (pagesToLoad.length > 0) {
                        void loadSpecificPages(pagesToLoad);
                    }
                },
                { root: null, rootMargin: "120% 0px" }
            );
            placeholderObserverRef.current = observer;
            return () => {
                observer.disconnect();
                placeholderObserverRef.current = null;
            };
        }, [loadSpecificPages]);

        const registerPlaceholderRef = useCallback((node: HTMLElement | null) => {
            if (!node) return;
            placeholderObserverRef.current?.observe(node);
        }, []);

        const clearSearch = useCallback(() => {
            searchSessionRef.current += 1;
            setActiveSearchQuery("");
        }, []);

        const restoreInitialPageWithRetry = useCallback((targetPage: number, attempts = 0) => {
            const container = containerRef.current;
            if (!container) return;
            // Primary: exact DOM node offset
            const pageNode = container.querySelector<HTMLElement>(`.pdf-page-wrapper[data-page-number="${targetPage}"]`);
            if (pageNode) {
                container.scrollTo({ top: Math.max(0, pageNode.offsetTop - 8), behavior: "auto" });
                currentPageRef.current = targetPage;
                setCurrentPage(targetPage);
                callbacksRef.current.onPageChange?.(targetPage, totalPagesRef.current, scaleRef.current);
                return;
            }
            // Fallback: pre-computed or measured pageTops
            const tops = pageTopsRef.current;
            const idx = targetPage - 1;
            if (tops.length > idx && tops.length > 0 && tops[idx] > 0) {
                container.scrollTo({ top: Math.max(0, tops[idx] - 8), behavior: "auto" });
                currentPageRef.current = targetPage;
                setCurrentPage(targetPage);
                callbacksRef.current.onPageChange?.(targetPage, totalPagesRef.current, scaleRef.current);
                return;
            }
            if (attempts >= 100) return;
            if (initialPageRestoreTimeoutRef.current) clearTimeout(initialPageRestoreTimeoutRef.current);
            initialPageRestoreTimeoutRef.current = setTimeout(() => { restoreInitialPageWithRetry(targetPage, attempts + 1); }, 50);
        }, []);

        const search = useCallback(async function* (
            query: string,
            options?: { matchCase?: boolean; wholeWord?: boolean }
        ): AsyncGenerator<SearchResult | { progress: number } | "done"> {
            const normalizedQuery = query.trim();
            setActiveSearchQuery(normalizedQuery);
            if (!normalizedQuery) { yield "done"; return; }
            const activePdfDocument = pdfDocument;
            if (!activePdfDocument) { yield "done"; return; }

            searchSessionRef.current += 1;
            const sessionId = searchSessionRef.current;
            const matchCase = options?.matchCase ?? false;
            const wholeWord = options?.wholeWord ?? false;

            // pdf.js text only: it decodes the fonts, so matches are what the
            // reader sees. (The native `search_book_content` PDF path parsed raw
            // content streams without font decoding and numbered streams, not
            // pages, which produced garbled snippets and wrong pages.)
            const pattern = buildPdfSearchPattern(normalizedQuery, { matchCase, wholeWord });
            let matchCount = 0;
            const totalPageCount = Math.max(1, activePdfDocument.numPages);

            for (let pageNumber = 1; pageNumber <= totalPageCount; pageNumber++) {
                if (searchSessionRef.current !== sessionId) return;
                let pageText = "";
                try {
                    const page = await activePdfDocument.getPage(pageNumber);
                    pageText = normalizeSearchText(getNormalizedPageText(await getPageTextContent(page)));
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    if (msg.includes("Transport") || msg.includes("destroyed")) return;
                }
                const matches = findPdfTextMatches(pageText, pattern, PDF_SEARCH_EXACT_LIMIT - matchCount);
                for (let ordinal = 0; ordinal < matches.length; ordinal++) {
                    yield { cfi: pdfSearchLocation(pageNumber, ordinal), excerpt: pdfSearchExcerpt(pageText, matches[ordinal], PDF_SEARCH_EXCERPT_CONTEXT_CHARS) };
                }
                matchCount += matches.length;
                yield { progress: pageNumber / totalPageCount };
                if (matchCount >= PDF_SEARCH_EXACT_LIMIT) break;
            }

            if (searchSessionRef.current !== sessionId) return;
            yield "done";
        }, [pdfDocument]);

        const annotationsByPage = useMemo(() => {
            const grouped = new Map<number, Annotation[]>();
            for (const annotation of annotations) {
                if (annotation.pageNumber == null) continue;
                const arr = grouped.get(annotation.pageNumber);
                if (arr) arr.push(annotation); else grouped.set(annotation.pageNumber, [annotation]);
            }
            return grouped;
        }, [annotations]);

        useEffect(() => {
            let cancelled = false;
            let loadedPdf: PDFDocumentProxy | null = null;
            let activeRangeTransport: TauriPdfRangeTransport | null = null;

            const loadPdf = async () => {
                const isVirtualPath = pdfPath.startsWith("idb://") || pdfPath.startsWith("browser://") || pdfPath.startsWith("sqlite://");
                const requiresProvidedData = !isTauri() || isVirtualPath || !pdfPath;
                if (requiresProvidedData && !pdfData) {
                    // `isLoading` starts true, so bail out through the normal error
                    // path or the spinner would never go away.
                    setError("PDF data was not provided. Please reopen the book.");
                    setIsInitialRenderStabilizing(false);
                    setIsLoading(false);
                    return;
                }

                try {
                    setError(null); setPages([]);
                    // Show the loader straight away. Deferring it behind the grace
                    // timer below let the empty page-slot template paint first, so
                    // opening a PDF flashed a column of blank pages before the
                    // spinner appeared.
                    setIsLoading(true);

                    if (loadingGraceTimerRef.current) clearTimeout(loadingGraceTimerRef.current);
                    loadingGraceTimerRef.current = setTimeout(() => {
                        loadingGraceTimerRef.current = null;
                        setIsLoading(true);
                    }, 300);
                    setIsViewportInteracting(false);
                    setIsInitialRenderStabilizing(true);
                    pageLayoutRef.current = [];
                    pageTopsRef.current = new Float64Array(0);
                    prefetchedStructureRef.current = null;
                    loadingPageNumbersRef.current.clear();
                    lastEdgePrefetchAtRef.current = 0;
                    lastScrollTopRef.current = 0;
                    pendingScrollPageRef.current = null;
                    if (pendingScrollRetryRafRef.current !== null) { cancelAnimationFrame(pendingScrollRetryRafRef.current); pendingScrollRetryRafRef.current = null; }
                    clearPageTextContentCache();
                    searchSessionRef.current += 1;
                    hasAppliedInitialViewStateRef.current = false;
                    if (initialPageRestoreTimeoutRef.current) { clearTimeout(initialPageRestoreTimeoutRef.current); initialPageRestoreTimeoutRef.current = null; }
                    if (revealRafRef.current !== null) { cancelAnimationFrame(revealRafRef.current); revealRafRef.current = null; }
                    zoomModeRef.current = initialZoomMode;

                    const canUseDirectAssetUrl = isTauri() && Boolean(pdfPath) && !isVirtualPath && !pdfData;

                    // ── Rust pre-fetch ──────────────────────────────────────────────────────────
                    // Fire `prefetch_pdf_structure` in parallel with data preparation so we
                    // know the full page count + default page dimensions as early as possible.
                    // This lets us:
                    //  1. Set `totalPages` before any `PDFPageProxy` is loaded
                    //  2. Render N placeholder <div>s with correct sizes immediately
                    //  3. Make `scrollToPage` work instantly without DOM queries
                    let prefetchPromise: Promise<PdfStructure | null> = Promise.resolve(null);
                    if (canUseDirectAssetUrl && pdfPath) {
                        prefetchPromise = invoke<PdfStructure>("prefetch_pdf_structure", { path: pdfPath })
                            .catch(() => null);
                    }

                    let data: Uint8Array | undefined;
                    let dataByteLength: number | undefined;
                    if (pdfData) {
                        data = pdfData;
                        dataByteLength = data.byteLength;
                    } else if (!canUseDirectAssetUrl) {
                        throw new Error("PDF data not provided. Please ensure the book is properly loaded.");
                    }

                    // Wait for the Rust pre-fetch to complete (it runs in <5ms on disk).
                    const prefetched = await prefetchPromise;
                    if (cancelled) return;

                    // The zoom *mode* must decide the opening zoom, not the saved numeric zoom.
                    // "Fit width"/"fit page" are viewport-relative, so honouring the raw
                    // `initialZoom` here rendered the document at a stale size that jumped
                    // to the fitted size once the first page proxy landed.
                    const zoomContainer = containerRef.current;
                    const isTwoPageAtOpen = initialPresentationMode === 'two-page';
                    let openingScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, initialZoom));
                    if (
                        zoomContainer
                        && (initialZoomMode === 'width-fit' || initialZoomMode === 'page-fit')
                        && prefetched
                        && prefetched.default_width_pt > 0
                        && prefetched.default_height_pt > 0
                    ) {
                        openingScale = initialZoomMode === 'page-fit'
                            ? getFitPageScaleFromPts(
                                zoomContainer,
                                prefetched.default_width_pt,
                                prefetched.default_height_pt,
                                isTwoPageAtOpen,
                            )
                            : getFitWidthScaleFromPts(
                                zoomContainer,
                                prefetched.default_width_pt,
                                isTwoPageAtOpen,
                            );
                    }

                    if (prefetched && prefetched.total_pages > 0) {
                        prefetchedStructureRef.current = prefetched;
                        // Pre-compute page tops using default aspect ratio, at the same
                        // scale the pages will actually render at.
                        pageTopsRef.current = computeVirtualPageTops(
                            prefetched.total_pages,
                            prefetched.default_height_pt,
                            openingScale,
                            isTwoPageAtOpen,
                        );
                        // Set totalPages immediately so N placeholder divs render right away
                        totalPagesRef.current = prefetched.total_pages;
                        setTotalPages(prefetched.total_pages);
                        // Update dataByteLength for the range transport if not already set
                        if (dataByteLength === undefined) {
                            dataByteLength = prefetched.file_size_bytes;
                        }
                    }

                    if (cancelled) return;

                    // `pdfPath` may point at the internal `<book-id>.book` cache entry, so a
                    // path-derived name can be the raw book id. Never surface that as a
                    // document title — fall back to a neutral label instead.
                    const pathDerivedName = pdfPath.split("/").pop()?.replace(/\.[^/.]+$/, "");
                    const displayFilename = originalFilename
                        || (isPlaceholderMetadataTitle(pathDerivedName) ? "document" : pathDerivedName)
                        || "document";
                    // Best-known real file-name stem, used only to detect a PDF
                    // `Title` that is just the file name echoed back.
                    const sourceFilenameStem = pdfFileNameStem(sourceFilename || pathDerivedName);
                    const infoCacheKey = buildPdfInfoCacheKey(pdfPath, originalFilename, dataByteLength);
                    const sharedWorker = getSharedPdfJsWorker(pdfjsLib);
                    const commonPdfOptions = {
                        ...PDFJS_ASSET_OPTIONS,
                        ...(sharedWorker ? { worker: sharedWorker } : {}),
                    };
                    const preferredRangeChunkSize = getPreferredPdfRangeChunkSize();

                    let pdf: PDFDocumentProxy;
                    if (canUseDirectAssetUrl) {
                        try {
                            const directUrl = convertFileSrc(pdfPath);
                            const task = pdfjsLib.getDocument({
                                ...commonPdfOptions,
                                url: directUrl,
                                rangeChunkSize: preferredRangeChunkSize,
                                disableAutoFetch: true,
                                disableStream: true,
                            });
                            loadingTaskRef.current = task;
                            pdf = await task.promise;
                        } catch (urlLoadError) {
                            try {
                                const fileSize = await invoke<number>("read_pdf_file_size", { path: pdfPath });
                                dataByteLength = fileSize;
                                activeRangeTransport?.abort();
                                activeRangeTransport = new TauriPdfRangeTransport(pdfPath, fileSize);
                                const task = pdfjsLib.getDocument({
                                    ...commonPdfOptions,
                                    range: activeRangeTransport,
                                    rangeChunkSize: preferredRangeChunkSize,
                                    disableStream: true,
                                    disableAutoFetch: true,
                                });
                                loadingTaskRef.current = task;
                                pdf = await task.promise;
                            } catch (rangeLoadError) {
                                const fallbackData = await invoke<Uint8Array>("read_pdf_file", { path: pdfPath });
                                dataByteLength = fallbackData.byteLength;
                                const task = pdfjsLib.getDocument({
                                    ...commonPdfOptions,
                                    data: toSerializablePdfData(fallbackData),
                                    disableAutoFetch: true,
                                    disableStream: true,
                                });
                                loadingTaskRef.current = task;
                                pdf = await task.promise;
                            }
                        }
                    } else {
                        const task = pdfjsLib.getDocument({
                            ...commonPdfOptions,
                            data: toSerializablePdfData(data as Uint8Array),
                            disableAutoFetch: true,
                            disableStream: true,
                        });
                        loadingTaskRef.current = task;
                        pdf = await task.promise;
                    }

                    loadedPdf = pdf;
                    if (cancelled) {
                        pdf.cleanup();
                        try { void (pdf as any)?.destroy?.(); } catch {}
                        try { void loadingTaskRef.current?.destroy(); } catch {}
                        loadingTaskRef.current = null;
                        return;
                    }

                    setPdfDocument(pdf);
                    const totalPageCount = Math.max(1, pdf.numPages);
                    const clampedInitialPage = Math.max(1, Math.min(initialPage, totalPageCount));
                    initialPageToRestoreRef.current = clampedInitialPage;
                    currentPageRef.current = clampedInitialPage;
                    totalPagesRef.current = totalPageCount;
                    scaleRef.current = openingScale;
                    setCurrentPage(clampedInitialPage); setTotalPages(totalPageCount); setScale(openingScale);
                    setZoomMode(initialZoomMode, true);

                    const initialPages = [await pdf.getPage(clampedInitialPage)];
                    if (!cancelled) {
                        setPages(initialPages.sort((l, r) => l.pageNumber - r.pageNumber));
                        if (loadingGraceTimerRef.current) { clearTimeout(loadingGraceTimerRef.current); loadingGraceTimerRef.current = null; }
                        // Reveal as soon as the opening zoom has actually converged, rather
                        // than after a fixed delay. The pages used to be painted at a
                        // provisional scale and then re-fitted ~120ms later by the
                        // ResizeObserver, so the reader watched the level change after opening.
                        // Polling until the fitted scale matches (bounded by the
                        // stabilization window) keeps the common case instant — no resize means
                        // the scale is already correct and the pages appear immediately.
                        const revealDeadline = Date.now() + INITIAL_RENDER_STABILIZATION_MS;
                        const firstPageForReveal = initialPages[0];
                        const tryReveal = () => {
                            revealRafRef.current = null;
                            const mode = zoomModeRef.current;
                            const revealContainer = containerRef.current;
                            if (
                                (mode === 'width-fit' || mode === 'page-fit')
                                && revealContainer
                                && firstPageForReveal
                            ) {
                                const isTwoPage = presentationModeRef.current === 'two-page';
                                const fitted = mode === 'page-fit'
                                    ? getFitPageScale(revealContainer, firstPageForReveal, isTwoPage)
                                    : getFitWidthScale(revealContainer, firstPageForReveal, isTwoPage);
                                if (Math.abs(fitted - scaleRef.current) > ZOOM_SETTLE_EPSILON) {
                                    if (Date.now() < revealDeadline) {
                                        revealRafRef.current = window.requestAnimationFrame(tryReveal);
                                        return;
                                    }
                                    // Out of budget: converge now rather than showing a
                                    // stale scale, then reveal.
                                    applyZoom(fitted, { mode, preserveMode: true, anchor: false });
                                }
                            }
                            setIsInitialRenderStabilizing(false);
                            setIsLoading(false);
                        };
                        revealRafRef.current = window.requestAnimationFrame(tryReveal);
                        const cachedInfo = getCachedPdfDocumentInfo(infoCacheKey, totalPageCount);
                        const initialInfo: PDFDocumentInfo = cachedInfo ?? { title: displayFilename, totalPages: totalPageCount, filename: displayFilename, sourceFilename: sourceFilenameStem, hasOutline: false, toc: [] };
                        callbacksRef.current.onLoad?.(initialInfo);
                        callbacksRef.current.onPageChange?.(clampedInitialPage, totalPageCount, scaleRef.current);
                        const warmupTargets: number[] = [clampedInitialPage];
                        if (presentationModeRef.current !== 'paged') {
                            if (clampedInitialPage + 1 <= totalPageCount) warmupTargets.push(clampedInitialPage + 1);
                            if (clampedInitialPage - 1 >= 1) warmupTargets.push(clampedInitialPage - 1);
                        }
                        void loadSpecificPages(warmupTargets);
                    } else {
                        initialPages.forEach((p) => p.cleanup());
                        pdf.cleanup();
                        try { void (pdf as any)?.destroy?.(); } catch {}
                        try { void loadingTaskRef.current?.destroy(); } catch {}
                        loadingTaskRef.current = null;
                    }

                    if (!cancelled && !getCachedPdfDocumentInfo(infoCacheKey, totalPageCount)) {
                        void (async () => {
                            try {
                                const [metadata, { tocItems, hasOutline }, rawLabels, rawAttachments] = await Promise.all([
                                    pdf.getMetadata(),
                                    buildPdfToc(pdf),
                                    pdf.getPageLabels().catch(() => null),
                                    pdf.getAttachments().catch(() => null),
                                ]);
                                if (cancelled) return;
                                const labels = normalizePageLabels(rawLabels, totalPageCount) ?? undefined;
                                setPageLabels(labels ?? null);
                                const metaInfo = metadata.info as Record<string, unknown>;
                                const pdfVersion = (metaInfo?.PDFFormatVersion as string) || undefined;
                                const creator = metaInfo?.Creator as string | undefined;
                                const producer = metaInfo?.Producer as string | undefined;

                                let pageSize: string | undefined;
                                const struct = prefetchedStructureRef.current;
                                if (struct && struct.default_width_pt > 0 && struct.default_height_pt > 0) {
                                    const w = Math.round(struct.default_width_pt);
                                    const h = Math.round(struct.default_height_pt);
                                    if ((w === 612 && h === 792) || (w === 792 && h === 612)) {
                                        pageSize = "Letter (8.5 × 11 in)";
                                    } else if ((w === 595 && h === 842) || (w === 842 && h === 595)) {
                                        pageSize = "A4 (210 × 297 mm)";
                                    } else {
                                        pageSize = `${w} × ${h} pt`;
                                    }
                                }

                                const finalInfo: PDFDocumentInfo = {
                                    title: (metaInfo?.Title as string) || displayFilename,
                                    author: metaInfo?.Author as string | undefined, subject: metaInfo?.Subject as string | undefined,
                                    keywords: metaInfo?.Keywords as string | undefined, creator,
                                    producer,
                                    // PDF dates are `D:YYYYMMDDHHmmSS+hh'mm'`, which `new Date()` cannot parse.
                                    creationDate: parsePdfDate(metaInfo?.CreationDate),
                                    modificationDate: parsePdfDate(metaInfo?.ModDate),
                                    totalPages: totalPageCount, filename: displayFilename, sourceFilename: sourceFilenameStem, hasOutline, toc: tocItems,
                                    pageLabels: labels,
                                    pdfVersion,
                                    pageSize,
                                    attachments: listPdfAttachments(rawAttachments),
                                };
                                setCachedPdfDocumentInfo(infoCacheKey, finalInfo);
                                callbacksRef.current.onLoad?.(finalInfo);
                            } catch (metadataError) {  }
                        })();
                    } else if (!cancelled) {
                        const cached = getCachedPdfDocumentInfo(infoCacheKey, totalPageCount);
                        setPageLabels(cached?.pageLabels ?? null);
                    }
                } catch (err) {
                    if (!cancelled) {
                        const errorMsg = err instanceof Error ? err.message : "Failed to load PDF";
                        setError(errorMsg);
                        setIsInitialRenderStabilizing(false);
                        if (loadingGraceTimerRef.current) { clearTimeout(loadingGraceTimerRef.current); loadingGraceTimerRef.current = null; }
                        callbacksRef.current.onError?.(err instanceof Error ? err : new Error(errorMsg));
                        setIsLoading(false);
                    }
                }
            };

            loadPdf();
            return () => {
                cancelled = true;
                loadingPageNumbersRef.current.clear();
                lastEdgePrefetchAtRef.current = 0;
                lastScrollTopRef.current = 0;
                pendingScrollPageRef.current = null;
                if (pendingScrollRetryRafRef.current !== null) { cancelAnimationFrame(pendingScrollRetryRafRef.current); pendingScrollRetryRafRef.current = null; }
                if (loadingGraceTimerRef.current) { clearTimeout(loadingGraceTimerRef.current); loadingGraceTimerRef.current = null; }
                if (initialPageRestoreTimeoutRef.current) { clearTimeout(initialPageRestoreTimeoutRef.current); initialPageRestoreTimeoutRef.current = null; }
                if (interactionIdleTimeoutRef.current) { clearTimeout(interactionIdleTimeoutRef.current); interactionIdleTimeoutRef.current = null; }
                if (hoverTimerRef.current) { clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
                if (wheelGestureRef.current?.timer) { clearTimeout(wheelGestureRef.current.timer); wheelGestureRef.current = null; }
                if (revealRafRef.current !== null) { cancelAnimationFrame(revealRafRef.current); revealRafRef.current = null; }
                setIsInitialRenderStabilizing(false);
                setPages((existingPages) => { existingPages.forEach((p) => p.cleanup()); return []; });
                pageLayoutRef.current = [];
                activeRangeTransport?.abort();
                renderedPageCache.clear();
                loadedPdf?.cleanup();
                try { void (loadedPdf as any)?.destroy?.(); } catch {}
                try { void loadingTaskRef.current?.destroy(); } catch {}
                loadingTaskRef.current = null;
                setPdfDocument(null);
                clearPageTextContentCache();
                searchSessionRef.current += 1;
            };
            
        }, [initialPage, initialZoom, initialZoomMode, pdfPath, pdfData, originalFilename, sourceFilename, setZoomMode]);

        useEffect(() => {
            if (hasAppliedInitialViewStateRef.current) return;
            if (!containerRef.current || pages.length === 0) return;
            const rafId = window.requestAnimationFrame(() => {
                const container = containerRef.current;
                if (!container) return;
                const firstPage = pages[0];
                if (!firstPage) return;
                const normalizedMode = initialZoomMode;
                const isTwoPage = presentationModeRef.current === 'two-page';
                const nextScale = normalizedMode === "page-fit" ? getFitPageScale(container, firstPage, isTwoPage)
                    : normalizedMode === "width-fit" ? getFitWidthScale(container, firstPage, isTwoPage)
                    : Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, initialZoom));
                hasAppliedInitialViewStateRef.current = true;
                // Opening: no anchoring. Page 1 must start at its top, and later
                // pages are positioned by restoreInitialPageWithRetry below.
                // The opening scale was already derived from the page dimensions,
                // so re-applying an identical value only churns the layout.
                if (Math.abs(nextScale - scaleRef.current) > 0.0005) {
                    applyZoom(nextScale, { mode: normalizedMode, preserveMode: normalizedMode !== "custom", anchor: false });
                }
                const targetPage = Math.max(1, Math.min(initialPageToRestoreRef.current, totalPagesRef.current || 1));
                if (targetPage > 1) restoreInitialPageWithRetry(targetPage);
            });
            return () => { cancelAnimationFrame(rafId); };
        }, [pages, applyZoom, initialZoom, initialZoomMode, restoreInitialPageWithRetry]);

        useEffect(() => {
            if (!pdfDocument || totalPages <= 0) return;
            if (presentationModeRef.current === 'paged') {
                void loadSpecificPages([currentPage]);
                return;
            }
            const rangeStart = Math.max(1, currentPage - PAGE_LOAD_AHEAD_THRESHOLD);
            const rangeEnd = Math.min(totalPagesRef.current, Math.max(INITIAL_PAGE_LOAD_SIZE, currentPage + PAGE_LOAD_AHEAD_THRESHOLD));
            const targetRange = Array.from({ length: rangeEnd - rangeStart + 1 }, (_, i) => rangeStart + i);
            if (targetRange.length === 0) return;
            const sortedByDistance = [...targetRange].sort((l, r) => Math.abs(l - currentPage) - Math.abs(r - currentPage));
            void loadSpecificPages(sortedByDistance.slice(0, PAGE_LOAD_BATCH_SIZE));
        }, [currentPage, loadSpecificPages, pdfDocument, totalPages]);

        useEffect(() => {
            if (!pdfDocument || pages.length === 0) return;
            setPages((existingPages) => prunePageProxyCache(existingPages, currentPage, pdfDocument.numPages));
        }, [currentPage, pages.length, pdfDocument, prunePageProxyCache]);

        useEffect(() => {
            const container = containerRef.current;
            if (!container || pages.length === 0) return;
            if (pageLayoutRef.current.length === 0) rebuildPageLayout();
            let rafId: number | null = null;
            lastScrollTopRef.current = container.scrollTop;

            const handleScroll = () => {
                if (rafId !== null) return;
                rafId = window.requestAnimationFrame(() => {
                    rafId = null;
                    if (isInitialRenderStabilizing) return;

                    // If programmatic navigation is in flight, do not let intermediate scroll frames overwrite currentPage!
                    if (isNavigatingPageRef.current !== null) {
                        const target = isNavigatingPageRef.current;
                        const targetNode = container.querySelector<HTMLElement>(`.pdf-page-wrapper[data-page-number="${target}"]`);
                        if (targetNode && Math.abs(container.scrollTop - (targetNode.offsetTop - 8)) < 24) {
                            isNavigatingPageRef.current = null;
                        }
                        return;
                    }

                    const scrollTop = container.scrollTop;
                    const scrollDelta = scrollTop - lastScrollTopRef.current;
                    const scrollDirection = scrollDelta > 0 ? 1 : scrollDelta < 0 ? -1 : 0;
                    lastScrollTopRef.current = scrollTop;
                    const now = performance.now();
                    const elapsed = now - lastScrollTimeRef.current;
                    lastScrollTimeRef.current = now;
                    // A fling or scrollbar drag: pages entering now render at
                    // low resolution first instead of staying white.
                    if (elapsed < 250 && isFastScroll(scrollDelta, elapsed, container.clientHeight)) markViewportInteracting();
                    const centerY = scrollTop + (container.clientHeight / 2);
                    const newPage = findPageForScrollCenter(pageLayoutRef.current, centerY) ?? currentPageRef.current;
                    const totalPageCount = totalPagesRef.current;
                    if (newPage !== currentPageRef.current && newPage >= 1 && newPage <= totalPageCount) {
                        currentPageRef.current = newPage; setCurrentPage(newPage);
                        callbacksRef.current.onPageChange?.(newPage, totalPageCount, scaleRef.current);
                    }

                    const { min: minLoadedPage, max: maxLoadedPage } = loadedPageBoundsRef.current;
                    if (maxLoadedPage >= minLoadedPage && totalPageCount > 0) {
                        const edgeThreshold = Math.max(800, Math.round(container.clientHeight * 2.0));
                        const distanceToTop = scrollTop;
                        const distanceToBottom = container.scrollHeight - (scrollTop + container.clientHeight);
                        const shouldPrefetchPrevious = distanceToTop <= edgeThreshold && scrollDirection <= 0;
                        const shouldPrefetchNext = distanceToBottom <= edgeThreshold && scrollDirection >= 0;

                        if (shouldPrefetchPrevious || shouldPrefetchNext) {
                            const edgeTargets: number[] = [];
                            if (shouldPrefetchPrevious) {
                                for (let offset = 1; offset <= PAGE_EDGE_PREFETCH_COUNT; offset++) edgeTargets.push(minLoadedPage - offset);
                            }
                            if (shouldPrefetchNext) {
                                for (let offset = 1; offset <= PAGE_EDGE_PREFETCH_COUNT; offset++) edgeTargets.push(maxLoadedPage + offset);
                            }
                            if (edgeTargets.length > 0) {
                                const now = performance.now();
                                if (now - lastEdgePrefetchAtRef.current >= EDGE_PREFETCH_MIN_INTERVAL_MS) {
                                    lastEdgePrefetchAtRef.current = now;
                                    void loadSpecificPages(edgeTargets);
                                }
                            }
                        }
                    }
                });
            };

            // Ctrl/⌘+wheel and trackpad pinch: preview with a GPU transform while
            // the gesture is live (no layout, React or canvas work), then commit
            // one real zoom when it settles.
            const commitWheelZoom = () => {
                const gesture = wheelGestureRef.current;
                if (!gesture) return;
                wheelGestureRef.current = null;
                if (gesture.timer) clearTimeout(gesture.timer);
                applyZoom(gesture.targetScale, { anchor: gesture.focus });
            };

            const handleWheel = (e: WheelEvent) => {
                if (!(e.ctrlKey || e.metaKey)) {
                    // A plain scroll ends the zoom gesture before the view moves.
                    if (wheelGestureRef.current) commitWheelZoom();
                    return;
                }
                e.preventDefault();
                const zoomContainer = zoomContainerRef.current;
                if (!zoomContainer) return;
                markViewportInteracting();
                let gesture = wheelGestureRef.current;
                if (!gesture) {
                    const rect = container.getBoundingClientRect();
                    const focus = { x: e.clientX - rect.left, y: e.clientY - rect.top };
                    gesture = { targetScale: scaleRef.current, focus, timer: null };
                    wheelGestureRef.current = gesture;
                    zoomPreviewActiveRef.current = true;
                    zoomContainer.style.willChange = "transform";
                    zoomContainer.style.transformOrigin =
                        `${container.scrollLeft + focus.x - zoomContainer.offsetLeft}px ${container.scrollTop + focus.y - zoomContainer.offsetTop}px`;
                }
                gesture.targetScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, gesture.targetScale * wheelZoomFactor(e.deltaY, e.deltaMode)));
                zoomContainer.style.transform = `scale(${gesture.targetScale / scaleRef.current})`;
                if (gesture.timer) clearTimeout(gesture.timer);
                gesture.timer = setTimeout(commitWheelZoom, WHEEL_ZOOM_SETTLE_MS);
            };

            container.addEventListener("scroll", handleScroll, { passive: true });
            container.addEventListener("wheel", handleWheel, { passive: false });
            return () => {
                container.removeEventListener("scroll", handleScroll);
                container.removeEventListener("wheel", handleWheel);
                if (wheelGestureRef.current?.timer) {
                    clearTimeout(wheelGestureRef.current.timer);
                    wheelGestureRef.current = null;
                }
                if (rafId !== null) cancelAnimationFrame(rafId);
            };
        }, [pages.length, applyZoom, rebuildPageLayout, markViewportInteracting, isInitialRenderStabilizing, loadSpecificPages]);

        useEffect(() => {
            const container = containerRef.current;
            const zoomContainer = zoomContainerRef.current;
            if (!container || !zoomContainer || pages.length === 0) return;
            let isPinching = false, initialDistance = 0, initialScale = 1;
            let initialPinchCenterX = 0, initialPinchCenterY = 0, initialScrollLeft = 0, initialScrollTop = 0;

            const onTouchStart = (e: TouchEvent) => {
                if (e.touches.length === 2) {
                    markViewportInteracting();
                    e.preventDefault(); isPinching = true; initialScale = scaleRef.current;
                    const dx = e.touches[1].clientX - e.touches[0].clientX;
                    const dy = e.touches[1].clientY - e.touches[0].clientY;
                    initialDistance = Math.sqrt(dx * dx + dy * dy);
                    const rect = container.getBoundingClientRect();
                    initialPinchCenterX = ((e.touches[0].clientX + e.touches[1].clientX) / 2) - rect.left;
                    initialPinchCenterY = ((e.touches[0].clientY + e.touches[1].clientY) / 2) - rect.top;
                    initialScrollLeft = container.scrollLeft; initialScrollTop = container.scrollTop;
                    zoomContainer.style.transformOrigin = `${initialPinchCenterX + initialScrollLeft}px ${initialPinchCenterY + initialScrollTop}px`;
                }
            };
            const onTouchMove = (e: TouchEvent) => {
                if (isPinching && e.touches.length === 2) {
                    markViewportInteracting();
                    e.preventDefault();
                    const dx = e.touches[1].clientX - e.touches[0].clientX;
                    const dy = e.touches[1].clientY - e.touches[0].clientY;
                    const distance = Math.sqrt(dx * dx + dy * dy);
                    const targetScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, initialScale * (distance / initialDistance)));
                    zoomContainer.style.transform = `scale(${targetScale / initialScale})`;
                }
            };
            const onTouchEnd = (e: TouchEvent) => {
                if (isPinching && e.touches.length < 2) {
                    markViewportInteracting();
                    isPinching = false;
                    const transformValue = zoomContainer.style.transform;
                    // Leave the preview transform in place: the commit's layout
                    // pass clears it together with the new scale and scroll.
                    zoomPreviewActiveRef.current = true;
                    if (!transformValue) {
                        zoomContainer.style.transform = ''; zoomContainer.style.transformOrigin = '';
                        zoomPreviewActiveRef.current = false;
                    }
                    if (transformValue) {
                        const match = transformValue.match(/scale\(([^)]+)\)/);
                        if (match && match[1]) {
                            const visualScale = parseFloat(match[1]);
                            const finalScale = initialScale * visualScale;
                            // Scrolling is blocked while pinching, so the container is
                            // still at initialScroll*; anchor on the pinch centre.
                            applyZoom(finalScale, { anchor: { x: initialPinchCenterX, y: initialPinchCenterY } });
                        }
                    }
                }
            };
            container.addEventListener("touchstart", onTouchStart, { passive: false });
            container.addEventListener("touchmove", onTouchMove, { passive: false });
            container.addEventListener("touchend", onTouchEnd);
            container.addEventListener("touchcancel", onTouchEnd);
            return () => {
                container.removeEventListener("touchstart", onTouchStart);
                container.removeEventListener("touchmove", onTouchMove);
                container.removeEventListener("touchend", onTouchEnd);
                container.removeEventListener("touchcancel", onTouchEnd);
            };
        }, [pages.length, applyZoom, markViewportInteracting]);

        const navigateToPage = useCallback((targetPage: number, behavior: ScrollBehavior = "smooth") => {
            const totalPageCount = totalPagesRef.current;
            if (targetPage < 1 || targetPage > totalPageCount) return;

            // If jumping more than 2 pages (TOC, search result, direct jump), use "auto"
            // to instantly land on the exact page without smooth-scroll delay or intermediate drift.
            const pageDiff = Math.abs(targetPage - currentPageRef.current);
            const effectiveBehavior: ScrollBehavior = pageDiff > 2 ? "auto" : behavior;

            if (targetPage !== currentPageRef.current && totalPageCount > 0) {
                currentPageRef.current = targetPage; setCurrentPage(targetPage);
                callbacksRef.current.onPageChange?.(targetPage, totalPageCount, scaleRef.current);
            }

            // Lock navigation so handleScroll does NOT fight the jump
            isNavigatingPageRef.current = targetPage;
            if (navigationTimeoutRef.current) clearTimeout(navigationTimeoutRef.current);
            navigationTimeoutRef.current = setTimeout(() => {
                isNavigatingPageRef.current = null;
            }, effectiveBehavior === "smooth" ? 400 : 120);

            // ALWAYS immediately load the target page and surrounding pages!
            const nearTargets: number[] = [targetPage];
            for (let offset = 1; offset <= PAGE_LOAD_AHEAD_THRESHOLD; offset++) {
                if (targetPage + offset <= totalPageCount) nearTargets.push(targetPage + offset);
                if (targetPage - offset >= 1) nearTargets.push(targetPage - offset);
            }
            void loadSpecificPages(nearTargets).then(() => {
                if (pendingScrollPageRef.current === targetPage) {
                    retryPendingScroll(targetPage, effectiveBehavior);
                }
            });

            if (presentationModeRef.current === 'paged') {
                containerRef.current?.scrollTo({ top: 0, left: 0, behavior: "auto" });
                return;
            }

            if (scrollToPage(targetPage, effectiveBehavior)) {
                pendingScrollPageRef.current = null;
                return;
            }

            // The target is virtualized, so it may have no DOM node yet and no
            // measured position. Park the request and retry on a bounded rAF
            // loop: previously the only retry was a layout effect keyed on
            // `pages`, and `loadSpecificPages` early-returns *without* touching
            // `pages` when the pages are already loaded or in flight — so the
            // jump was dropped outright, which is why the first TOC click after
            // opening a PDF did nothing while later clicks worked.
            pendingScrollPageRef.current = targetPage;
            retryPendingScroll(targetPage, effectiveBehavior);
        }, [loadSpecificPages, scrollToPage, retryPendingScroll]);

        const handleViewportClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
            if (isLoading || !!error || annotationMode !== "none") return;
            if (event.defaultPrevented || event.button !== 0) return;
            const target = event.target as Element | null;
            if (target?.closest('a,button,input,textarea,select,label,[role="button"],[contenteditable="true"],[data-no-viewport-tap]')) return;
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) return;

            if (presentationModeRef.current === 'paged' || presentationModeRef.current === 'two-page') {
                const container = containerRef.current;
                if (container) {
                    const rect = container.getBoundingClientRect();
                    const clickX = event.clientX - rect.left;
                    const width = rect.width;
                    // Left 25% tap zone: Previous
                    if (clickX < width * 0.25) {
                        if (presentationModeRef.current === 'two-page') {
                            const currentSpreadStart = currentPageRef.current % 2 === 1 ? currentPageRef.current : currentPageRef.current - 1;
                            const prev = Math.max(1, currentSpreadStart - 2);
                            if (prev >= 1 && prev !== currentPageRef.current) {
                                navigateToPage(prev, "smooth");
                                return;
                            }
                        } else if (currentPageRef.current > 1) {
                            navigateToPage(currentPageRef.current - 1, "smooth");
                            return;
                        }
                    }
                    // Right 25% tap zone: Next
                    if (clickX > width * 0.75) {
                        if (presentationModeRef.current === 'two-page') {
                            const currentSpreadStart = currentPageRef.current % 2 === 1 ? currentPageRef.current : currentPageRef.current - 1;
                            const next = currentSpreadStart + 2;
                            if (next <= totalPagesRef.current) {
                                navigateToPage(next, "smooth");
                                return;
                            }
                        } else if (currentPageRef.current < totalPagesRef.current) {
                            navigateToPage(currentPageRef.current + 1, "smooth");
                            return;
                        }
                    }
                }
            }

            onViewportTap?.();
        }, [annotationMode, error, isLoading, navigateToPage, onViewportTap]);

        useEffect(() => {
            const container = containerRef.current;
            if (!container) return;

            let touchStartX = 0;
            let touchStartY = 0;
            let isSwiping = false;

            const onTouchStart = (e: TouchEvent) => {
                if (e.touches.length > 1) {
                    isSwiping = false;
                    return;
                }
                if (e.touches.length === 1 && (presentationModeRef.current === 'paged' || presentationModeRef.current === 'two-page')) {
                    touchStartX = e.touches[0].clientX;
                    touchStartY = e.touches[0].clientY;
                    isSwiping = true;
                }
            };

            const onTouchEnd = (e: TouchEvent) => {
                if (!isSwiping || (presentationModeRef.current !== 'paged' && presentationModeRef.current !== 'two-page') || e.changedTouches.length === 0) return;
                isSwiping = false;
                if (e.touches.length > 0) return;
                const activeSel = window.getSelection();
                if (activeSel && !activeSel.isCollapsed && activeSel.toString().trim().length > 0) return;
                const deltaX = e.changedTouches[0].clientX - touchStartX;
                const deltaY = e.changedTouches[0].clientY - touchStartY;
                if (Math.abs(deltaX) > 48 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
                    const container = containerRef.current;
                    const isHorizontallyScrollable = container ? (container.scrollWidth > container.clientWidth + 16) : false;

                    // If the container is horizontally scrollable (spread wider than viewport or zoomed in),
                    // allow smooth horizontal panning without accidentally flipping pages, unless swiping at the edges.
                    if (isHorizontallyScrollable && container) {
                        const atLeftEdge = container.scrollLeft <= 16;
                        const atRightEdge = container.scrollLeft + container.clientWidth >= container.scrollWidth - 16;
                        if (deltaX < 0 && !atRightEdge) return;
                        if (deltaX > 0 && !atLeftEdge) return;
                    }

                    const scrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
                    if (deltaX < 0) {
                        if (presentationModeRef.current === 'two-page') {
                            const currentSpreadStart = currentPageRef.current % 2 === 1 ? currentPageRef.current : currentPageRef.current - 1;
                            const next = currentSpreadStart + 2;
                            if (next <= totalPagesRef.current) navigateToPage(next, scrollBehavior);
                        } else if (currentPageRef.current < totalPagesRef.current) {
                            navigateToPage(currentPageRef.current + 1, scrollBehavior);
                        }
                    } else if (deltaX > 0) {
                        if (presentationModeRef.current === 'two-page') {
                            const currentSpreadStart = currentPageRef.current % 2 === 1 ? currentPageRef.current : currentPageRef.current - 1;
                            const prev = Math.max(1, currentSpreadStart - 2);
                            if (prev >= 1) navigateToPage(prev, scrollBehavior);
                        } else if (currentPageRef.current > 1) {
                            navigateToPage(currentPageRef.current - 1, scrollBehavior);
                        }
                    }
                }
            };

            container.addEventListener("touchstart", onTouchStart, { passive: true });
            container.addEventListener("touchend", onTouchEnd, { passive: true });
            return () => {
                container.removeEventListener("touchstart", onTouchStart);
                container.removeEventListener("touchend", onTouchEnd);
            };
        }, [navigateToPage]);

        const getRenderPriority = useCallback((pageNumber: number) => Math.abs(pageNumber - currentPageRef.current), []);

        useEffect(() => {
            const container = containerRef.current;
            if (!container || isLoading || !!error) return;

            const handleKeyDown = (event: KeyboardEvent) => {
                if (event.defaultPrevented) return;
                if (isEditableKeyboardTarget(event.target)) return;

                const targetElement = event.target instanceof Element ? event.target : null;
                if (targetElement
                    && !container.contains(targetElement)
                    && targetElement !== document.body
                    && targetElement !== document.documentElement) {
                    return;
                }

                const isCtrlOrCmd = event.ctrlKey || event.metaKey;

                // Zoom shortcuts with Ctrl/Cmd
                if (isCtrlOrCmd) {
                    if (event.key === "=" || event.key === "+") {
                        event.preventDefault();
                        applyZoom(scaleRef.current + ZOOM_STEP);
                        return;
                    }
                    if (event.key === "-" || event.key === "_") {
                        event.preventDefault();
                        applyZoom(scaleRef.current - ZOOM_STEP);
                        return;
                    }
                    if (event.key === "0") {
                        event.preventDefault();
                        if (container && firstLoadedPage) {
                            applyZoom(getFitPageScale(container, firstLoadedPage, presentationModeRef.current === 'two-page'), { mode: "page-fit", preserveMode: true });
                        }
                        return;
                    }
                    if (event.key === "1") {
                        event.preventDefault();
                        applyZoom(DEFAULT_SCALE, { mode: "custom" });
                        return;
                    }
                    if (event.key === "2") {
                        event.preventDefault();
                        if (container && firstLoadedPage) {
                            applyZoom(getFitWidthScale(container, firstLoadedPage, presentationModeRef.current === 'two-page'), { mode: "width-fit", preserveMode: true });
                        }
                        return;
                    }
                    return;
                }

                if (event.altKey) return;

                // Jump to start / end
                if (event.key === "Home") {
                    event.preventDefault();
                    if (currentPageRef.current !== 1) pushHistory();
                    navigateToPage(1, "auto");
                    return;
                }
                if (event.key === "End") {
                    event.preventDefault();
                    if (currentPageRef.current !== totalPagesRef.current) pushHistory();
                    navigateToPage(totalPagesRef.current, "auto");
                    return;
                }

                // Previous page
                if (event.key === "ArrowLeft" || event.key === "PageUp" || (event.key === " " && event.shiftKey) || event.key === "k") {
                    if (currentPageRef.current <= 1) return;
                    event.preventDefault();
                    if (presentationModeRef.current === 'two-page') {
                        const currentSpreadStart = currentPageRef.current % 2 === 1 ? currentPageRef.current : currentPageRef.current - 1;
                        const prev = Math.max(1, currentSpreadStart - 2);
                        if (prev >= 1) navigateToPage(prev, "smooth");
                    } else {
                        navigateToPage(currentPageRef.current - 1, "smooth");
                    }
                    return;
                }

                // Next page
                if (event.key === "ArrowRight" || event.key === "PageDown" || (event.key === " " && !event.shiftKey) || event.key === "j") {
                    if (currentPageRef.current >= totalPagesRef.current) return;
                    event.preventDefault();
                    if (presentationModeRef.current === 'two-page') {
                        const currentSpreadStart = currentPageRef.current % 2 === 1 ? currentPageRef.current : currentPageRef.current - 1;
                        const next = currentSpreadStart + 2;
                        if (next <= totalPagesRef.current) navigateToPage(next, "smooth");
                    } else {
                        navigateToPage(currentPageRef.current + 1, "smooth");
                    }
                    return;
                }

                if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    if (presentationModeRef.current === 'paged') {
                        if (event.key === "ArrowUp" && currentPageRef.current > 1) {
                            navigateToPage(currentPageRef.current - 1, "smooth");
                        } else if (event.key === "ArrowDown" && currentPageRef.current < totalPagesRef.current) {
                            navigateToPage(currentPageRef.current + 1, "smooth");
                        }
                        return;
                    }
                    markViewportInteracting();
                    const scrollStep = Math.max(
                        KEYBOARD_SCROLL_STEP_MIN_PX,
                        Math.round(container.clientHeight * KEYBOARD_SCROLL_STEP_RATIO),
                    );
                    const delta = event.key === "ArrowUp" ? -scrollStep : scrollStep;
                    container.scrollBy({ top: delta, behavior: "auto" });
                }
            };

            window.addEventListener("keydown", handleKeyDown);
            return () => { window.removeEventListener("keydown", handleKeyDown); };
        }, [applyZoom, error, firstLoadedPage, isLoading, markViewportInteracting, navigateToPage]);

        // ── Navigation history (link / TOC / page jumps) ─────────────────────
        const historyRef = useRef<{ back: PdfHistoryEntry[]; forward: PdfHistoryEntry[] }>({ back: [], forward: [] });
        const historyCallbackRef = useRef(onHistoryChange);
        historyCallbackRef.current = onHistoryChange;
        const linkPreviewCallbackRef = useRef(onLinkPreview);
        linkPreviewCallbackRef.current = onLinkPreview;

        const emitHistoryChange = useCallback(() => {
            const { back, forward } = historyRef.current;
            historyCallbackRef.current?.({ canGoBack: back.length > 0, canGoForward: forward.length > 0 });
        }, []);

        const captureLocation = useCallback((): PdfHistoryEntry => {
            const page = currentPageRef.current;
            const container = containerRef.current;
            const entry = pageLayoutRef.current.find((item) => item.pageNumber === page);
            if (!container || !entry || entry.bottom <= entry.top) return { page, ratio: 0 };
            // Unclamped: the viewport top may sit in the padding/gap above the page.
            return { page, ratio: (container.scrollTop - entry.top) / (entry.bottom - entry.top) };
        }, []);

        const pushHistory = useCallback(() => {
            historyRef.current = pushPdfHistory(historyRef.current, captureLocation());
            emitHistoryChange();
        }, [captureLocation, emitHistoryChange]);

        /** Scroll so that viewport-space y (CSS px within the page) sits near the top. */
        const scrollWithinPage = useCallback((pageNumber: number, yCss: number, xCss: number | null) => {
            const container = containerRef.current;
            if (!container) return;
            const wrapper = container.querySelector<HTMLElement>(`.pdf-page-wrapper[data-page-number="${pageNumber}"]`);
            if (!wrapper) return;
            const containerRect = container.getBoundingClientRect();
            const inner = wrapper.querySelector<HTMLElement>(".pdf-page-container") ?? wrapper;
            const innerRect = inner.getBoundingClientRect();
            const pageTop = innerRect.top - containerRect.top + container.scrollTop;
            const pageLeft = innerRect.left - containerRect.left + container.scrollLeft;
            const top = Math.max(0, pageTop + yCss - 16);
            const left = xCss !== null && container.scrollWidth > container.clientWidth
                ? Math.max(0, pageLeft + xCss - 16)
                : container.scrollLeft;
            container.scrollTo({ top, left, behavior: "auto" });
        }, []);

        const restoreLocation = useCallback((entry: PdfHistoryEntry) => {
            navigateToPage(entry.page, "auto");
            // Exact restore: the same offset relative to the page as when captured.
            const container = containerRef.current;
            const layout = pageLayoutRef.current.find((item) => item.pageNumber === entry.page);
            if (container && layout) {
                container.scrollTo({ top: Math.max(0, layout.top + entry.ratio * (layout.bottom - layout.top)), behavior: "auto" });
            }
        }, [navigateToPage]);

        const goBack = useCallback(() => {
            const result = stepPdfHistory(historyRef.current, captureLocation(), "back");
            if (!result) return;
            historyRef.current = result.history;
            restoreLocation(result.target);
            emitHistoryChange();
        }, [captureLocation, restoreLocation, emitHistoryChange]);

        const goForward = useCallback(() => {
            const result = stepPdfHistory(historyRef.current, captureLocation(), "forward");
            if (!result) return;
            historyRef.current = result.history;
            restoreLocation(result.target);
            emitHistoryChange();
        }, [captureLocation, restoreLocation, emitHistoryChange]);

        /**
         * A jump into a part of the document that has not loaded yet is first
         * positioned against placeholder geometry; as the real pages load, the
         * layout shifts. Keep the destination pending and re-apply it after each
         * layout change until it settles (or the reader takes over).
         */
        const pendingDestinationRef = useRef<{ target: PdfDestTarget; until: number } | null>(null);

        const applyDestinationScroll = useCallback((target: PdfDestTarget, page: PDFPageProxy) => {
            const viewport = page.getViewport({ scale: scaleRef.current * PDF_TO_CSS_UNITS, rotation: viewRotation(page, rotationRef.current) });
            const [x, y] = viewport.convertToViewportPoint(target.left ?? page.view[0], target.top ?? page.view[3]);
            scrollWithinPage(target.pageNumber, y, target.left !== null ? x : null);
        }, [scrollWithinPage]);

        const reapplyPendingDestination = useCallback(() => {
            const pending = pendingDestinationRef.current;
            if (!pending) return;
            if (performance.now() > pending.until) {
                pendingDestinationRef.current = null;
                return;
            }
            const page = pages.find((item) => item.pageNumber === pending.target.pageNumber);
            if (page) applyDestinationScroll(pending.target, page);
        }, [pages, applyDestinationScroll]);

        const goToDestination = useCallback((target: PdfDestTarget) => {
            if (target.pageNumber < 1 || target.pageNumber > totalPagesRef.current) return;
            pushHistory();
            navigateToPage(target.pageNumber, "auto");
            if (!pdfDocument || (target.top === null && target.left === null)) return;
            pendingDestinationRef.current = { target, until: performance.now() + DESTINATION_SETTLE_MS };
            void pdfDocument.getPage(target.pageNumber).then((page) => {
                if (pendingDestinationRef.current?.target === target) applyDestinationScroll(target, page);
            }).catch(() => undefined);
        }, [pdfDocument, pushHistory, navigateToPage, applyDestinationScroll]);

        // Re-apply after pages load / layout changes.
        useLayoutEffect(() => {
            if (!pendingDestinationRef.current) return;
            const rafId = window.requestAnimationFrame(reapplyPendingDestination);
            return () => window.cancelAnimationFrame(rafId);
        }, [pages, scale, reapplyPendingDestination]);

        // The reader taking over (scroll wheel, touch, keys) cancels the pending jump.
        useEffect(() => {
            const container = containerRef.current;
            if (!container) return;
            const cancel = () => { pendingDestinationRef.current = null; };
            container.addEventListener("wheel", cancel, { passive: true });
            container.addEventListener("touchstart", cancel, { passive: true });
            container.addEventListener("keydown", cancel);
            return () => {
                container.removeEventListener("wheel", cancel);
                container.removeEventListener("touchstart", cancel);
                container.removeEventListener("keydown", cancel);
            };
        }, []);

        // Reset history when a different document loads.
        useEffect(() => {
            historyRef.current = { back: [], forward: [] };
            emitHistoryChange();
        }, [pdfDocument, emitHistoryChange]);

        // Mouse back/forward buttons.
        useEffect(() => {
            const container = containerRef.current;
            if (!container) return;
            const onMouseUp = (event: MouseEvent) => {
                if (event.button === 3) { event.preventDefault(); goBack(); }
                else if (event.button === 4) { event.preventDefault(); goForward(); }
            };
            container.addEventListener("mouseup", onMouseUp);
            return () => container.removeEventListener("mouseup", onMouseUp);
        }, [goBack, goForward]);

        // ── Links + Theorem Lens ─────────────────────────────────────────────
        const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
        const linkRequestRef = useRef(0);

        const showLinkPreview = useCallback(async (link: PdfLink, anchor: HTMLElement, mode: "hover" | "tap") => {
            if (link.kind !== "internal" || !pdfDocument) return;
            const request = ++linkRequestRef.current;
            const target = await resolvePdfDestTarget(pdfDocument, link.dest);
            if (!target || request !== linkRequestRef.current) return;
            const pixelRatio = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
            let preview: PdfLensPreview;
            try {
                preview = await buildPdfLensPreview(pdfDocument, target, LENS_PREVIEW_CSS_WIDTH, pixelRatio);
            } catch {
                return;
            }
            if (request !== linkRequestRef.current || !anchor.isConnected) return;
            const rect = anchor.getBoundingClientRect();
            linkPreviewCallbackRef.current?.({
                preview,
                target,
                mode,
                anchorRect: { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
            });
        }, [pdfDocument]);

        const cancelLinkHover = useCallback(() => {
            if (hoverTimerRef.current) {
                clearTimeout(hoverTimerRef.current);
                hoverTimerRef.current = null;
            }
            linkRequestRef.current++;
        }, []);

        const runNamedAction = useCallback((action: string) => {
            switch (action) {
                case "NextPage": if (currentPageRef.current < totalPagesRef.current) navigateToPage(currentPageRef.current + 1, "auto"); break;
                case "PrevPage": if (currentPageRef.current > 1) navigateToPage(currentPageRef.current - 1, "auto"); break;
                case "FirstPage": pushHistory(); navigateToPage(1, "auto"); break;
                case "LastPage": pushHistory(); navigateToPage(totalPagesRef.current, "auto"); break;
                case "GoBack": goBack(); break;
                case "GoForward": goForward(); break;
            }
        }, [navigateToPage, pushHistory, goBack, goForward]);

        const linkHandlers = useMemo<PdfLinkHandlers>(() => ({
            enabled: annotationMode === "none",
            onActivate: (link, anchor, pointerType) => {
                cancelLinkHover();
                if (link.kind === "external") {
                    openExternalUrl(link.url);
                    return;
                }
                if (link.kind === "named") {
                    runNamedAction(link.action);
                    return;
                }
                if (pointerType === "touch" || pointerType === "pen") {
                    // No hover on touch: a tap opens the Lens, which offers Jump.
                    void showLinkPreview(link, anchor, "tap");
                    return;
                }
                linkPreviewCallbackRef.current?.(null);
                const request = ++linkRequestRef.current;
                void (async () => {
                    if (!pdfDocument) return;
                    const target = await resolvePdfDestTarget(pdfDocument, link.dest);
                    if (target && request === linkRequestRef.current) goToDestination(target);
                })();
            },
            onHoverStart: (link, anchor) => {
                cancelLinkHover();
                hoverTimerRef.current = setTimeout(() => {
                    hoverTimerRef.current = null;
                    void showLinkPreview(link, anchor, "hover");
                }, LENS_HOVER_DELAY_MS);
            },
            onHoverEnd: () => {
                cancelLinkHover();
                linkPreviewCallbackRef.current?.(null);
            },
        }), [annotationMode, cancelLinkHover, runNamedAction, showLinkPreview, pdfDocument, goToDestination]);

        useEffect(() => () => cancelLinkHover(), [cancelLinkHover]);

        useImperativeHandle(ref, () => ({
            goToPage: (page: number) => {
                if (page < 1 || page > totalPagesRef.current) return;
                if (page !== currentPageRef.current) pushHistory();
                navigateToPage(page, "auto");
            },
            goBack,
            goForward,
            canGoBack: () => historyRef.current.back.length > 0,
            canGoForward: () => historyRef.current.forward.length > 0,
            goToDestination,
            nextPage: () => {
                const page = currentPageRef.current;
                if (presentationModeRef.current === 'two-page') {
                    const currentSpreadStart = page % 2 === 1 ? page : page - 1;
                    const next = currentSpreadStart + 2;
                    if (next <= totalPagesRef.current) {
                        navigateToPage(next, "smooth");
                    } else if (page < totalPagesRef.current) {
                        navigateToPage(totalPagesRef.current, "smooth");
                    }
                } else if (page < totalPagesRef.current) {
                    navigateToPage(page + 1, "smooth");
                }
            },
            prevPage: () => {
                const page = currentPageRef.current;
                if (presentationModeRef.current === 'two-page') {
                    const currentSpreadStart = page % 2 === 1 ? page : page - 1;
                    const prev = Math.max(1, currentSpreadStart - 2);
                    if (prev >= 1 && prev !== page) {
                        navigateToPage(prev, "smooth");
                    }
                } else if (page > 1) {
                    navigateToPage(page - 1, "smooth");
                }
            },
            zoomIn: () => { applyZoom(scaleRef.current + ZOOM_STEP); },
            zoomOut: () => {
                const currentScale = scaleRef.current;
                if (currentScale <= MIN_ZOOM + 0.001) {
                    applyZoom(DEFAULT_SCALE, { mode: "custom" });
                    return;
                }
                applyZoom(currentScale - ZOOM_STEP);
            },
            zoomReset: () => { applyZoom(DEFAULT_SCALE, { mode: "custom" }); },
            setZoom: (newScale: number) => { applyZoom(newScale, { mode: "custom" }); },
            getZoom: () => scaleRef.current,
            getCurrentPage: () => currentPageRef.current,
            getTotalPages: () => totalPagesRef.current,
            rotateClockwise: () => { setRotation((prev) => (prev + 90) % 360); },
            rotateCounterClockwise: () => { setRotation((prev) => (prev - 90 + 360) % 360); },
            zoomFitPage: () => {
                if (!containerRef.current || !firstLoadedPage) return;
                applyZoom(getFitPageScale(containerRef.current, firstLoadedPage, presentationModeRef.current === 'two-page'), { mode: "page-fit", preserveMode: true });
            },
            zoomFitWidth: () => {
                if (!containerRef.current || !firstLoadedPage) return;
                applyZoom(getFitWidthScale(containerRef.current, firstLoadedPage, presentationModeRef.current === 'two-page'), { mode: "width-fit", preserveMode: true });
            },
            setPresentationMode: (mode: 'scroll' | 'paged' | 'two-page') => {
                if (presentationModeRef.current === mode) return;
                presentationModeRef.current = mode;
                setPresentationModeState(mode);
                if (mode === 'paged') {
                    setPages((existing) => {
                        const curr = currentPageRef.current;
                        const kept = existing.filter((p) => p.pageNumber === curr);
                        existing.filter((p) => p.pageNumber !== curr).forEach((p) => p.cleanup());
                        return kept;
                    });
                    if (containerRef.current && firstLoadedPage) {
                        applyZoom(getFitPageScale(containerRef.current, firstLoadedPage, false), { mode: "page-fit", preserveMode: true });
                    }
                } else if (mode === 'two-page') {
                    if (containerRef.current && firstLoadedPage) {
                        const nextScale = zoomModeRef.current === 'page-fit'
                            ? getFitPageScale(containerRef.current, firstLoadedPage, true)
                            : getFitWidthScale(containerRef.current, firstLoadedPage, true);
                        applyZoom(nextScale, { mode: zoomModeRef.current, preserveMode: true });
                    }
                } else {
                    if (containerRef.current && firstLoadedPage) {
                        const nextScale = zoomModeRef.current === 'page-fit'
                            ? getFitPageScale(containerRef.current, firstLoadedPage, false)
                            : getFitWidthScale(containerRef.current, firstLoadedPage, false);
                        applyZoom(nextScale, { mode: zoomModeRef.current, preserveMode: true });
                    }
                }
                onPresentationModeChange?.(mode);
            },
            getPresentationMode: () => presentationModeRef.current,
            search: (query: string, options?: { matchCase?: boolean; wholeWord?: boolean }) => search(query, options),
            clearSearch: () => clearSearch(),
            getPageLabel: (pageNumber: number) => pageLabelAt(pageLabels, pageNumber) ?? undefined,
            getPageNumberFromLabel: (label: string) => pageNumberForLabel(pageLabels, label),
            getAttachment: async (key: string) => {
                if (!pdfDocument) return null;
                const raw = await pdfDocument.getAttachments().catch(() => null);
                const info = listPdfAttachments(raw).find((a) => a.key === key);
                if (!info) return null;
                const bytes = attachmentBytes(raw, key) ?? await pdfDocument.getAttachmentContent(key).catch(() => null);
                return bytes ? { name: info.name, bytes } : null;
            },
            print: async (options?: PrintOptions) => {
                if (!pdfDocument) throw new Error("The document is still loading");
                await printPdfDocument(pdfDocument, options);
            },
            renderThumbnail: (pageNumber: number, cssWidth: number, signal?: AbortSignal) =>
                pdfDocument ? renderPdfThumbnail(pdfDocument, pageNumber, cssWidth, rotation, signal) : Promise.resolve(null),
            getVisiblePageTextForTts: async () => {
                if (!pdfDocument) return null;
                const pageNumbers = presentationModeRef.current === 'two-page'
                    ? [
                        currentPageRef.current % 2 === 1 ? currentPageRef.current : Math.max(1, currentPageRef.current - 1),
                        ...(currentPageRef.current % 2 === 1
                            ? (currentPageRef.current + 1 <= totalPagesRef.current ? [currentPageRef.current + 1] : [])
                            : [currentPageRef.current]),
                    ]
                    : [currentPageRef.current];
                const readLines = async (num: number): Promise<string[] | null> => {
                    if (num < 1 || num > totalPagesRef.current) return null;
                    try {
                        const page = await pdfDocument.getPage(num);
                        const content = await getPageTextContent(page);
                        return extractPdfPageLines((content.items ?? []) as PdfTextLayerItemLike[]);
                    } catch {
                        return null;
                    }
                };
                const firstPage = pageNumbers[0];
                const lastPage = pageNumbers[pageNumbers.length - 1];
                const [pageGroups, prevNeighbor, nextNeighbor] = await Promise.all([
                    Promise.all(pageNumbers.map(readLines)),
                    readLines(firstPage - 1),
                    readLines(lastPage + 1),
                ]);
                const neighbors = [prevNeighbor, nextNeighbor].filter((x): x is string[] => x !== null);
                const pageTexts: string[] = [];
                let anyScanned = false;
                for (const lines of pageGroups) {
                    if (!lines) continue;
                    const extracted = extractPdfPageTextForTts(lines, neighbors);
                    if (extracted.isScanned) {
                        anyScanned = true;
                    } else if (extracted.text) {
                        pageTexts.push(extracted.text);
                    }
                }
                const combined = pageTexts.join(" ").trim();
                return {
                    text: combined,
                    startWordId: `pdf-page-${firstPage}`,
                    isScanned: combined.length === 0 && anyScanned,
                };
            },
            getNextPageTextForTts: async () => {
                if (!pdfDocument) return null;
                const step = presentationModeRef.current === 'two-page' ? 2 : 1;
                const nextPage = Math.min(totalPagesRef.current, currentPageRef.current + step);
                if (nextPage === currentPageRef.current || nextPage > totalPagesRef.current) return null;
                try {
                    const [nextContent, prevContent, afterContent] = await Promise.all([
                        pdfDocument.getPage(nextPage).then(getPageTextContent),
                        nextPage > 1 ? pdfDocument.getPage(nextPage - 1).then(getPageTextContent) : Promise.resolve(null),
                        nextPage < totalPagesRef.current ? pdfDocument.getPage(nextPage + 1).then(getPageTextContent) : Promise.resolve(null),
                    ]);
                    const lines = extractPdfPageLines((nextContent.items ?? []) as PdfTextLayerItemLike[]);
                    const neighbors = [prevContent, afterContent]
                        .filter((c): c is NonNullable<typeof c> => c !== null)
                        .map((c) => extractPdfPageLines((c.items ?? []) as PdfTextLayerItemLike[]));
                    const extracted = extractPdfPageTextForTts(lines, neighbors);
                    if (!extracted.text) return null;
                    return { text: extracted.text, startWordId: `pdf-page-${nextPage}` };
                } catch {
                    return null;
                }
            },
        }), [applyZoom, clearSearch, firstLoadedPage, navigateToPage, onPresentationModeChange, pageLabels, pdfDocument, rotation, search]);

        const displayError = error?.replace(/\s+/g, " ").trim();

        // Build a fast lookup map from pageNumber → PDFPageProxy for the JSX render.
        // This avoids O(n²) Array.find() calls in the map loop.
        const pageProxyMap = useMemo(() => {
            const m = new Map<number, PDFPageProxy>();
            for (const p of pages) m.set(p.pageNumber, p);
            return m;
        }, [pages]);

        const spreads = useMemo(() => getSpreads(totalPages), [totalPages]);

        // In paged mode: only render the current page's proxy (or its placeholder).
        // In scroll/two-page mode: render page slots using pre-fetched structure or first loaded page for sizing.
        const prefetchedStruct = prefetchedStructureRef.current;
        const defaultWidthPt = prefetchedStruct?.default_width_pt ?? (firstLoadedPage ? firstLoadedPage.getViewport({ scale: 1 }).width / PDF_TO_CSS_UNITS : 612);
        const defaultHeightPt = prefetchedStruct?.default_height_pt ?? (firstLoadedPage ? firstLoadedPage.getViewport({ scale: 1 }).height / PDF_TO_CSS_UNITS : 792);
        const hasVirtualLayout = totalPages > 0 && presentationMode !== 'paged';

        // Compute placeholder dimensions from pre-fetched aspect ratio (CSS units)
        const placeholderCssWidth  = Math.max(1, getCssDimension(defaultWidthPt  * PDF_TO_CSS_UNITS * scale, isDesktopWebKit));
        const placeholderCssHeight = Math.max(1, getCssDimension(defaultHeightPt * PDF_TO_CSS_UNITS * scale, isDesktopWebKit));

        const renderPageSlot = (pageNumber: number) => {
            const page = pageProxyMap.get(pageNumber);
            const pageDistanceFromCurrent = Math.abs(pageNumber - currentPage);
            // At high zoom a page is several screens tall: pre-rendering ±N pages
            // repaints huge canvases nobody sees. Rely on the viewport observer.
            const effectiveRenderWindow = scale > HIGH_ZOOM_RENDER_WINDOW_SCALE ? 0 : canvasRenderWindow;
            const pageIsInCanvasRenderWindow = pageDistanceFromCurrent <= effectiveRenderWindow;
            const pageTextLayerEnabled = enableTextLayer && pageDistanceFromCurrent <= textLayerPageWindow;
            const pageUseStreamTextLayer = isDesktopWebKit ? pageNumber !== currentPage : useStreamTextLayer;

            if (page) {
                return (
                    <div
                        key={`page-${pageNumber}`}
                        className="pdf-page-wrapper"
                        data-page-number={pageNumber}
                    >
                        <PageCanvas
                            page={page} scale={scale} rotation={rotation}
                            isRenderActive={pageIsInCanvasRenderWindow}
                            forceRenderActive={isInitialRenderStabilizing}
                            getRenderPriority={getRenderPriority}
                            enableTextLayer={pageTextLayerEnabled} preferSharpCanvas={isDesktopWebKit}
                            reduceRenderQuality={isViewportInteracting}
                            snapCssToPixels={isDesktopWebKit} useStreamTextLayer={pageUseStreamTextLayer}
                            calibrateTextLayerWidths={isDesktopWebKit && pageNumber === currentPage}
                            annotations={annotationsByPage.get(pageNumber) ?? EMPTY_ANNOTATIONS}
                            annotationMode={annotationMode} highlightColor={highlightColor} penColor={penColor} penWidth={penWidth}
                            onAnnotationAdd={onAnnotationAdd} onAnnotationChange={onAnnotationChange} onAnnotationRemove={onAnnotationRemove}
                            searchQuery={activeSearchQuery}
                        />
                    </div>
                );
            }

            if (hasVirtualLayout) {
                const cssW = placeholderCssWidth;
                const cssH = placeholderCssHeight;

                return (
                    <div
                        key={`page-${pageNumber}`}
                        ref={registerPlaceholderRef}
                        className="pdf-page-wrapper"
                        data-page-number={pageNumber}
                        style={{ width: `${cssW}px`, height: `${cssH}px` }}
                    />
                );
            }

            return null;
        };

        return (
            <PdfLinkHandlersContext.Provider value={linkHandlers}>
            <div className={cn("relative w-full h-full", className)}>
                {isLoading && (
                    <PageLoader
                        message="Loading PDF..."
                        className="absolute inset-0 z-20"
                    />
                )}
                {displayError && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-[var(--color-surface)] p-6 sm:p-8 z-20 animate-fade-in">
                        <div className="mx-auto w-full max-w-[26rem] min-w-0 flex flex-col items-center text-center">
                            <div className="mb-4 flex h-14 w-14 items-center justify-center border border-[var(--color-border)] bg-[var(--color-surface-muted)] text-[color:var(--color-error)]">
                                <AlertCircle className="h-6 w-6" />
                            </div>
                            <h3 className="mb-2 text-base text-[color:var(--color-text-primary)]">
                                Failed to load PDF
                            </h3>
                            <p className="mx-auto w-full max-w-[22rem] break-words text-sm text-[color:var(--color-text-secondary)] text-center leading-relaxed">
                                {displayError}
                            </p>
                        </div>
                    </div>
                )}
                <div
                    ref={containerRef}
                    className={cn(
                        "absolute inset-0 overflow-auto bg-[var(--color-surface)] scrollbar-solid",
                        error && "invisible"
                    )}
                    onClick={handleViewportClick}
                >
                    <div
                        ref={zoomContainerRef}
                        className={cn(
                            "pdf-zoom-container flex flex-col items-center min-h-full py-2 sm:py-4 px-1 sm:px-0 mx-auto",
                            presentationMode === 'paged'
                                ? "justify-center min-h-full space-y-0"
                                : presentationMode === 'two-page'
                                    ? "justify-start space-y-3 sm:space-y-6"
                                    : "justify-start space-y-2 sm:space-y-4"
                        )}
                    >
                        {presentationMode === 'paged' ? (
                            // Paged mode: show only the current page proxy or placeholder
                            renderPageSlot(currentPage)
                        ) : presentationMode === 'two-page' ? (
                            // Two-page facing spread mode (windowed for huge PDFs to prevent DOM OOM)
                            (totalPages > 2000
                                ? spreads.filter((s) => Math.abs(s[0] - currentPage) <= 120)
                                : spreads
                            ).map((spread) => (
                                <div
                                    key={`spread-${spread[0]}`}
                                    className="pdf-spread-row flex flex-row flex-nowrap items-center gap-2 sm:gap-4 my-1 sm:my-2 mx-auto"
                                >
                                    {spread.map((pageNum) => renderPageSlot(pageNum))}
                                </div>
                            ))
                        ) : hasVirtualLayout ? (
                            totalPages > 2000 ? (() => {
                                const slotStart = Math.max(1, currentPage - 80);
                                const slotEnd = Math.min(totalPages, currentPage + 80);
                                const topCount = slotStart - 1;
                                const bottomCount = totalPages - slotEnd;
                                return (
                                    <>
                                        {topCount > 0 && (
                                            <div
                                                aria-hidden="true"
                                                style={{
                                                    width: `${placeholderCssWidth}px`,
                                                    height: `${topCount * placeholderCssHeight}px`,
                                                }}
                                            />
                                        )}
                                        {Array.from({ length: slotEnd - slotStart + 1 }, (_, i) =>
                                            renderPageSlot(slotStart + i)
                                        )}
                                        {bottomCount > 0 && (
                                            <div
                                                aria-hidden="true"
                                                style={{
                                                    width: `${placeholderCssWidth}px`,
                                                    height: `${bottomCount * placeholderCssHeight}px`,
                                                }}
                                            />
                                        )}
                                    </>
                                );
                            })() : (
                                // Scroll mode with Rust pre-fetch: render all N page slots immediately
                                Array.from({ length: totalPages }, (_, i) => renderPageSlot(i + 1))
                            )
                        ) : (
                            // Fallback (no Rust pre-fetch / browser env): render loaded proxies
                            pages.map((page) => renderPageSlot(page.pageNumber))
                        )}
                    </div>
                </div>
                {!isLoading && !error && totalPages > 0 && (
                    <div
                        data-no-viewport-tap
                        className={cn(
                            "absolute bottom-[calc(1.5rem+var(--safe-area-bottom))] left-1/2 -translate-x-1/2 z-[var(--z-sticky)] max-w-[calc(100vw-8.5rem)] sm:max-w-[calc(100vw-1.5rem)] px-2 sm:px-2.5 py-1 bg-[var(--color-surface)] border border-[var(--color-border)] text-xs text-[color:var(--color-text-primary)] flex items-center gap-1 sm:gap-1.5 transition-[transform,opacity] duration-150 ease-out select-none",
                            showControls ? "opacity-100 translate-y-0" : "opacity-0 translate-y-8 pointer-events-none"
                        )}
                    >
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                const scrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
                                if (presentationModeRef.current === 'two-page') {
                                    const currentSpreadStart = currentPage % 2 === 1 ? currentPage : currentPage - 1;
                                    const prev = Math.max(1, currentSpreadStart - 2);
                                    if (prev >= 1) navigateToPage(prev, scrollBehavior);
                                } else if (currentPage > 1) {
                                    navigateToPage(currentPage - 1, scrollBehavior);
                                }
                            }}
                            disabled={currentPage <= 1}
                            className="shrink-0 inline-flex min-h-9 min-w-9 sm:min-h-7 sm:min-w-7 items-center justify-center text-[color:var(--color-text-primary)] disabled:opacity-30 disabled:pointer-events-none transition-colors hover:text-[color:var(--color-accent)]"
                            title="Previous page"
                            aria-label="Previous page"
                        >
                            <ChevronLeft className="w-4 h-4" />
                        </button>
                        {/* Only this span may shrink: the arrows and the page
                            count must never be squeezed out of a narrow viewport. */}
                        <span className="min-w-0 shrink truncate text-[color:var(--color-text-primary)] tabular-nums px-0.5">
                            {presentationMode === 'two-page' ? (
                                (() => {
                                    const spreadStart = currentPage % 2 === 1 ? currentPage : currentPage - 1;
                                    const spreadEnd = Math.min(totalPages, spreadStart + 1);
                                    return spreadStart === spreadEnd ? `${spreadStart}` : `${spreadStart}–${spreadEnd}`;
                                })()
                            ) : formatPageIndicator(pageLabels, currentPage)}
                        </span>
                        <span className="shrink-0 text-[color:var(--color-text-muted)]">/</span>
                        <span className="shrink-0 tabular-nums px-0.5">{totalPages}</span>
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                const scrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
                                if (presentationModeRef.current === 'two-page') {
                                    const currentSpreadStart = currentPage % 2 === 1 ? currentPage : currentPage - 1;
                                    const next = currentSpreadStart + 2;
                                    if (next <= totalPages) navigateToPage(next, scrollBehavior);
                                } else if (currentPage < totalPages) {
                                    navigateToPage(currentPage + 1, scrollBehavior);
                                }
                            }}
                            disabled={currentPage >= totalPages}
                            className="shrink-0 inline-flex min-h-9 min-w-9 sm:min-h-7 sm:min-w-7 items-center justify-center text-[color:var(--color-text-primary)] disabled:opacity-30 disabled:pointer-events-none transition-colors hover:text-[color:var(--color-accent)]"
                            title="Next page"
                            aria-label="Next page"
                        >
                            <ChevronRight className="w-4 h-4" />
                        </button>
                        <span className="hidden min-[430px]:inline-flex items-center gap-1.5 shrink-0">
                            <span className="mx-0.5 w-px h-3.5 shrink-0 bg-[var(--color-border)]" />
                            <div className="shrink-0">
                        <Dropdown
                            options={[
                                { value: 'fitW', label: 'Fit Width' },
                                { value: 'fitP', label: 'Fit Page' },
                                { value: '100', label: '100%' },
                            ]}
                            value={String(Math.round(scale * 100))}
                            placeholder={`${Math.round(scale * 100)}%`}
                            onChange={(v) => {
                                const isTwoPage = presentationModeRef.current === 'two-page';
                                if (v === 'fitW' && containerRef.current && firstLoadedPage) {
                                    applyZoom(getFitWidthScale(containerRef.current, firstLoadedPage, isTwoPage), { mode: "width-fit", preserveMode: true });
                                } else if (v === 'fitP' && containerRef.current && firstLoadedPage) {
                                    applyZoom(getFitPageScale(containerRef.current, firstLoadedPage, isTwoPage), { mode: "page-fit", preserveMode: true });
                                } else if (v === '100') {
                                    applyZoom(DEFAULT_SCALE, { mode: "custom" });
                                }
                            }}
                            size="sm"
                            variant="default"
                            align="right"
                            openUp
                            showCheckmark={false}
                            className="min-w-[4.25rem]"
                        />
                        </div>
                        </span>
                    </div>
                )}
            </div>
            </PdfLinkHandlersContext.Provider>
        );
    }
));

export default PDFJsEngine;
