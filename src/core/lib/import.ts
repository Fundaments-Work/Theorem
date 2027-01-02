
import type { Book, BookFormat } from '../types';
import { normalizeFolderScan, type FolderScanResult, type ScanIssue, type ScannedBookFile } from './source-folders';
import { v4 as uuidv4 } from 'uuid';
import { isTauri, isMobile } from './env';
import { saveBookData, getBookData, saveCoverDataUrl } from './storage';
import { normalizeFilePath, safeDecodeURIComponent } from './utils';
import { invoke, Channel } from '@tauri-apps/api/core';
import { readCbrAsCbz } from './cbr';
import { importNativeBookFile, type ImportedBinary } from './native-book-import';
import { buildFallbackCoverSvg } from './cover-extractor';

let tauriDialog: typeof import('@tauri-apps/plugin-dialog') | null = null;
let tauriFs: typeof import('@tauri-apps/plugin-fs') | null = null;

const DEFAULT_IMPORT_CONCURRENCY = 4;
const MAX_IMPORT_CONCURRENCY = 8;
const INSTANT_IMPORT_MODE = true;
const IMPORT_ENTRY_TIMEOUT_MS = 90000;
const SUPPORTED_IMPORT_EXTENSIONS = ['epub', 'mobi', 'azw', 'azw3', 'fb2', 'fbz', 'fb2.zip', 'cbz', 'cbr', 'pdf'];
const SUPPORTED_IMPORT_SUFFIXES = SUPPORTED_IMPORT_EXTENSIONS.map((extension) => `.${extension}`);
const BROWSER_IMPORT_ACCEPT = SUPPORTED_IMPORT_SUFFIXES.join(',');
/** Larger files are not read into memory by the JavaScript importer. */
export const MAX_IN_MEMORY_IMPORT_BYTES = 1024 * 1024 * 1024;
type ImportFailureHandler = (source: string, error: unknown) => void;

export interface ImportOptions {
    durable?: boolean;
    sourceNames?: Record<string, string>;
    sourceFolders?: Record<string, { root: string; rootName: string; relativePath: string }>;
    /** Stops the import: files not yet started are left alone. */
    signal?: AbortSignal;
    /** Books already in the library; a file with the same bytes is skipped before copying. */
    known?: Array<{ size: number; hash: string }>;
    /** A file whose bytes are already in the library (or earlier in this batch). */
    onDuplicate?: (source: string, contentHash: string) => void;
    /** Files handled so far, out of `total`. */
    onProgress?: (completed: number, total: number) => void;
    /** Native work stopped with pending requests retained for explicit recovery. */
    onCancelled?: () => void;
}

type NativeIngestItem =
    | { status: 'imported'; path: string; book: Record<string, any> }
    | { status: 'failed'; path: string; reason: string }
    | { status: 'duplicate'; path: string; contentHash: string };

interface NativeIngestSummary {
    total: number;
    imported: number;
    failed: number;
    duplicates: number;
    cancelled: boolean;
}

type NativeIngestMessage =
    | { kind: 'progress'; completed: number; total: number; items: NativeIngestItem[] }
    | { kind: 'done'; summary: NativeIngestSummary };

function newJobId(): string {
    return uuidv4();
}

/** Ask the native side to stop a scan or import; harmless if it already ended. */
function cancelNativeJob(jobId: string): void {
    invoke('cancel_import_job', { jobId }).catch(() => undefined);
}

function getImportConcurrency(): number {
    if (isMobile()) {
        return 1;
    }

    const hardwareConcurrency = globalThis.navigator?.hardwareConcurrency;
    if (typeof hardwareConcurrency === 'number' && hardwareConcurrency > 0) {
        return Math.max(
            DEFAULT_IMPORT_CONCURRENCY,
            Math.min(MAX_IMPORT_CONCURRENCY, Math.floor(hardwareConcurrency / 2)),
        );
    }

    return DEFAULT_IMPORT_CONCURRENCY;
}

function arrayBufferToHex(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let hex = '';
    for (let index = 0; index < bytes.length; index += 1) {
        hex += bytes[index].toString(16).padStart(2, '0');
    }
    return hex;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            reject(new Error(`[Import] Timeout while ${label} (${timeoutMs}ms)`));
        }, timeoutMs);

        promise
            .then((value) => {
                clearTimeout(timeoutId);
                resolve(value);
            })
            .catch((error) => {
                clearTimeout(timeoutId);
                reject(error);
            });
    });
}

async function computeContentHash(buffer: ArrayBuffer): Promise<string | undefined> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
        return undefined;
    }

    try {
        const digest = await subtle.digest('SHA-256', buffer);
        return arrayBufferToHex(digest);
    } catch (error) {
        return undefined;
    }
}

async function runWithConcurrency<TInput, TOutput>(
    items: TInput[],
    concurrency: number,
    worker: (item: TInput, index: number) => Promise<TOutput>,
    signal?: AbortSignal,
): Promise<TOutput[]> {
    if (items.length === 0) {
        return [];
    }

    const results: TOutput[] = new Array(items.length);
    let nextIndex = 0;

    const runWorker = async () => {
        while (nextIndex < items.length && !signal?.aborted) {
            const currentIndex = nextIndex;
            nextIndex += 1;
            results[currentIndex] = await worker(items[currentIndex], currentIndex);
        }
    };

    const workerCount = Math.max(1, Math.min(concurrency, items.length));
    const workers = Array.from({ length: workerCount }, () => runWorker());
    await Promise.all(workers);
    return results;
}

/**
 * Clean up a path handed to the importer. Plain filesystem paths are used as
 * they are: decoding them would turn a real name such as `50%25 off.epub`
 * into a different, missing file. Only `file://` URLs are decoded.
 */
export function normalizeImportPath(filePath: string): string {
    const trimmed = filePath.trim();
    return /^file:\/\//i.test(trimmed) ? normalizeFilePath(trimmed) : trimmed;
}

function normalizeFilenameCandidate(candidate: string): string | null {
    const decodedCandidate = safeDecodeURIComponent(candidate).trim();
    if (!decodedCandidate) {
        return null;
    }

    const withoutStoragePrefix = decodedCandidate.includes(':')
        ? decodedCandidate.slice(decodedCandidate.indexOf(':') + 1)
        : decodedCandidate;
    const basename = withoutStoragePrefix
        .replace(/\\/g, '/')
        .split('/')
        .filter(Boolean)
        .pop()
        ?.trim();

    if (!basename || basename === '.' || basename === '..') {
        return null;
    }

    return basename;
}

function hasKnownBookExtension(candidate: string): boolean {
    const lowerName = candidate.toLowerCase();
    return SUPPORTED_IMPORT_SUFFIXES.some((suffix) => lowerName.endsWith(suffix));
}

function defaultFilenameForFormat(format: BookFormat): string {
    switch (format) {
        case 'epub':
            return 'book.epub';
        case 'mobi':
            return 'book.mobi';
        case 'azw':
            return 'book.azw';
        case 'azw3':
            return 'book.azw3';
        case 'fb2':
            return 'book.fb2';
        case 'cbz':
            return 'book.cbz';
        case 'cbr':
            return 'book.cbr';
        case 'pdf':
            return 'book.pdf';
        case 'audiobook':
            return 'audiobook.m4b';
    }
}

export function ensureFilenameForFormat(filename: string | undefined, format: BookFormat): string {
    const normalizedCandidate = normalizeFilenameCandidate(filename || '');
    if (!normalizedCandidate) {
        return defaultFilenameForFormat(format);
    }

    if (hasKnownBookExtension(normalizedCandidate)) {
        return normalizedCandidate;
    }

    const hasGenericExtension = /\.[A-Za-z0-9]{1,10}$/.test(normalizedCandidate);
    if (hasGenericExtension) {
        return normalizedCandidate;
    }

    const fallbackName = defaultFilenameForFormat(format);
    const fallbackExtension = fallbackName.slice(fallbackName.lastIndexOf('.'));
    return `${normalizedCandidate}${fallbackExtension}`;
}

export function extractFilenameFromPath(filePath: string): string {
    const normalizedPath = normalizeImportPath(filePath);

    if (normalizedPath.startsWith('content://')) {
        try {
            const uri = new URL(normalizedPath);
            const directCandidates = [
                uri.searchParams.get('displayName'),
                uri.searchParams.get('_display_name'),
                uri.searchParams.get('name'),
                uri.searchParams.get('filename'),
            ];
            for (const value of directCandidates) {
                if (!value) {
                    continue;
                }
                const normalizedCandidate = normalizeFilenameCandidate(value);
                if (normalizedCandidate && hasKnownBookExtension(normalizedCandidate)) {
                    return normalizedCandidate;
                }
            }

            const encodedDocumentMatch = uri.pathname.match(/\/document\/(.+)$/);
            if (encodedDocumentMatch && encodedDocumentMatch[1]) {
                const documentId = safeDecodeURIComponent(encodedDocumentMatch[1]);
                const normalizedCandidate = normalizeFilenameCandidate(documentId);
                if (normalizedCandidate) {
                    return normalizedCandidate;
                }
            }

            const decodedPathname = safeDecodeURIComponent(uri.pathname);
            const decodedDocumentMatch = decodedPathname.match(/\/document\/(.+)$/);
            if (decodedDocumentMatch && decodedDocumentMatch[1]) {
                const normalizedCandidate = normalizeFilenameCandidate(decodedDocumentMatch[1]);
                if (normalizedCandidate) {
                    return normalizedCandidate;
                }
            }
        } catch {
            
        }
    }

    const fallbackFilename = normalizedPath.split(/[/\\]/).pop() || 'Unknown';
    const normalizedFallback = normalizeFilenameCandidate(fallbackFilename);
    if (normalizedFallback) {
        return normalizedFallback;
    }
    return safeDecodeURIComponent(fallbackFilename);
}

export function isSupportedImportFilename(filename: string): boolean {
    const lower = filename.toLowerCase();
    return SUPPORTED_IMPORT_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function normalizePathForFormatLookup(filePath: string): string {
    
    if (filePath.startsWith('content://')) {
        try {
            const uri = new URL(filePath);
            const nameParam = uri.searchParams.get('name') || 
                             uri.searchParams.get('displayName') ||
                             uri.searchParams.get('filename');
            if (nameParam) {
                return nameParam.toLowerCase();
            }
        } catch {
            
        }
    }
    
    const normalizedPath = normalizeImportPath(filePath);
    return normalizedPath.split(/[?#]/, 1)[0].toLowerCase();
}

function isZipSignature(bytes: Uint8Array): boolean {
    if (bytes.length < 4) {
        return false;
    }

    return bytes[0] === 0x50
        && bytes[1] === 0x4b
        && (
            (bytes[2] === 0x03 && bytes[3] === 0x04)
            || (bytes[2] === 0x05 && bytes[3] === 0x06)
            || (bytes[2] === 0x07 && bytes[3] === 0x08)
        );
}

export function detectFormatFromBuffer(buffer: ArrayBuffer): BookFormat | null {
    const bytes = new Uint8Array(buffer);
    if (bytes.length === 0) {
        return null;
    }

    if (
        bytes.length >= 5
        && bytes[0] === 0x25
        && bytes[1] === 0x50
        && bytes[2] === 0x44
        && bytes[3] === 0x46
        && bytes[4] === 0x2d
    ) {
        return 'pdf';
    }

    if (bytes.length >= 68) {
        const mobiMagic = String.fromCharCode(...bytes.slice(60, 68));
        if (mobiMagic === 'BOOKMOBI') {
            return 'mobi';
        }
    }

    const textProbe = new TextDecoder().decode(bytes.slice(0, Math.min(bytes.length, 4096))).toLowerCase();
    if (textProbe.includes('<fictionbook')) {
        return 'fb2';
    }

    if (bytes.length >= 7 && bytes[0] === 0x52 && bytes[1] === 0x61
        && bytes[2] === 0x72 && bytes[3] === 0x21 && bytes[4] === 0x1A
        && bytes[5] === 0x07) {
        return 'cbr';
    }

    if (isZipSignature(bytes)) {
        
        const probeSize = Math.min(bytes.length, 524288); 
        const zipProbe = new TextDecoder().decode(bytes.slice(0, probeSize)).toLowerCase();
        
        const hasEpubMimetype = zipProbe.includes('application/epub+zip') || 
            zipProbe.includes('mimetypeapplication/epub+zip') || 
            zipProbe.includes(' mimetype'); 
        
        const hasEpubStructure = zipProbe.includes('meta-inf/container.xml') || 
            zipProbe.includes('.opf') ||
            zipProbe.includes('container.xml') ||
            zipProbe.includes('meta-inf/');
        
        if (hasEpubMimetype || hasEpubStructure) {
            return 'epub';
        }
        
        if (zipProbe.includes('.fb2') || zipProbe.includes('fictionbook')) {
            return 'fb2';
        }
        
        if (/\.(png|jpe?g|webp|gif|bmp|avif)/.test(zipProbe) && 
            !zipProbe.includes('.opf') && 
            !zipProbe.includes('container.xml') &&
            !zipProbe.includes('mimetype')) {
            return 'cbz';
        }
        
        return 'epub';
    }

    return null;
}

async function initTauriPlugins() {
    if (!isTauri()) {
        return null; 
    }

    if (!tauriDialog) {
        tauriDialog = await import('@tauri-apps/plugin-dialog');
    }
    if (!tauriFs) {
        tauriFs = await import('@tauri-apps/plugin-fs');
    }
    return { dialog: tauriDialog, fs: tauriFs };
}

export function getBookFormat(filePath: string): BookFormat | null {
    const lowerPath = normalizePathForFormatLookup(filePath);

    const filename = lowerPath.split(/[\\/]/).pop() || '';
    
    if (filename.endsWith('.fb2.zip') || lowerPath.endsWith('.fb2.zip')) return 'fb2';

    const extensions: [string, BookFormat][] = [
        ['.epub', 'epub'],
        ['.mobi', 'mobi'],
        ['.azw3', 'azw3'],
        ['.azw', 'azw'],
        ['.fb2', 'fb2'],
        ['.fbz', 'fb2'],
        ['.cbz', 'cbz'],
        ['.cbr', 'cbr'],
        ['.pdf', 'pdf'],
    ];

    for (const [ext, format] of extensions) {
        if (filename.endsWith(ext) || lowerPath.endsWith(ext)) {
            return format;
        }
    }

    let lastMatch: { ext: string; format: BookFormat; position: number } | null = null;
    
    for (const [ext, format] of extensions) {
        const position = filename.lastIndexOf(ext);
        if (position !== -1) {
            
            const afterExt = filename.substring(position + ext.length);
            if (afterExt === '' || afterExt.startsWith('.')) {
                if (!lastMatch || position > lastMatch.position) {
                    lastMatch = { ext, format, position };
                }
            }
        }
    }
    
    if (lastMatch) {
        return lastMatch.format;
    }

    return null;
}

export function isImportFormatSupported(_format: BookFormat): boolean {
    return true;
}

export async function pickBookFiles(): Promise<string[]> {
    const plugins = await initTauriPlugins();
    if (!plugins?.dialog) throw new Error('Dialog plugin not available');

    try {
        const selected = await plugins.dialog.open({
            multiple: true,
            pickerMode: 'document',
            
            fileAccessMode: 'scoped',
            filters: [
                {
                    name: 'All eBooks',
                    extensions: [
                        ...SUPPORTED_IMPORT_EXTENSIONS,
                        'application/epub+zip',
                        'application/x-mobipocket-ebook',
                        'application/x-fictionbook+xml',
                        'application/vnd.comicbook+zip',
                        'application/pdf',
                    ],
                },
                { name: 'EPUB', extensions: ['epub'] },
                { name: 'Kindle (MOBI/AZW)', extensions: ['mobi', 'azw', 'azw3'] },
                { name: 'FictionBook (FB2)', extensions: ['fb2', 'fbz', 'fb2.zip'] },
                { name: 'Comics (CBZ, CBR)', extensions: ['cbz', 'cbr'] },
                { name: 'PDF', extensions: ['pdf'] },
            ],
        });

        if (isMobile()) {
        }

        if (!selected) return [];
        const entries = (Array.isArray(selected) ? selected : [selected]) as unknown[];
        const paths: string[] = [];

        for (const entry of entries) {
            if (typeof entry === 'string') {
                
                if (entry.startsWith('content://')) {
                    paths.push(entry);
                } else {
                    paths.push(normalizeImportPath(entry));
                }
                continue;
            }

            if (entry && typeof entry === 'object') {
                
                if ('path' in entry && typeof (entry as { path?: unknown }).path === 'string') {
                    paths.push(normalizeImportPath((entry as { path: string }).path));
                    continue;
                }
                
                if ('uri' in entry && typeof (entry as { uri?: unknown }).uri === 'string') {
                    const uri = (entry as { uri: string }).uri;
                    paths.push(uri.startsWith('content://') ? uri : normalizeImportPath(uri));
                }
            }
        }

        return paths;
    } catch (error) {
        throw error;
    }
}

export function pickBookFilesBrowser(): Promise<File[]> {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.accept = BROWSER_IMPORT_ACCEPT;
        
        input.onchange = () => {
            const files = input.files ? Array.from(input.files) : [];
            resolve(files);
        };
        
        input.oncancel = () => resolve([]);
        
        input.click();
    });
}

async function nativeComicMetadata(result: ImportedBinary, title: string, author: string, id: string): Promise<Partial<Book>> {
    if (!result.metadata) return {};
    const metadata = result.metadata;
    const finalTitle = metadata.title || title;
    const finalAuthor = metadata.author || author;
    return {
        title: finalTitle, author: finalAuthor,
        series: metadata.series ?? undefined, seriesIndex: metadata.seriesIndex ?? undefined,
        coverPath: await saveCoverDataUrl(id, metadata.coverDataUrl || `data:image/svg+xml,${encodeURIComponent(buildFallbackCoverSvg(finalTitle, finalAuthor))}`),
        coverExtractionDone: true,
    };
}

export async function createBookEntryFromFile(file: File): Promise<Book | null> {
    const format = getBookFormat(file.name);
    if (!format) {
        return null;
    }
    if (!isImportFormatSupported(format)) {
        return null;
    }

    if (!file.size) return null;
    const id = uuidv4();
    const fileSize = file.size;
    let storagePath: string;
    let contentHash: string | undefined;
    let blobHash: string | undefined;
    let finalFormat = format;
    let nativeResult: ImportedBinary | undefined;
    if (isTauri()) {
        const result = await importNativeBookFile(id, file, format);
        nativeResult = result;
        storagePath = result.storagePath;
        contentHash = result.contentHash;
        blobHash = result.blobHash ?? undefined;
        finalFormat = result.format;
    } else {
        const buffer = await file.arrayBuffer();
        contentHash = await computeContentHash(buffer);
        blobHash = contentHash;
        storagePath = await saveBookData(id, buffer);
    }

    const filename = file.name;
    const filenameMetadata = extractFilenameMetadata(filename);

    const book: Book = {
        id,
        title: filenameMetadata.title,
        author: filenameMetadata.author || "",
        filePath: `browser://${filename}`, 
        storagePath,
        format: finalFormat,
        contentHash,
        ...(blobHash ? { blobHash } : {}),
        fileSize,
        addedAt: new Date(),
        progress: 0,
        isFavorite: false,
        tags: [],
        readingTime: 0,
        coverExtractionDone: !INSTANT_IMPORT_MODE,
        ...(nativeResult ? await nativeComicMetadata(nativeResult, filenameMetadata.title, filenameMetadata.author || "", id) : {}),
    };

    return book;
}

export async function importBooksFromFiles(files: File[]): Promise<Book[]> {
    return importBooksFromFilesIncremental(files);
}

export async function importBooksFromFilesIncremental(
    files: File[],
    onBookImported?: (book: Book) => void,
    onBookFailed?: ImportFailureHandler,
): Promise<Book[]> {
    const imported = await runWithConcurrency(
        files,
        getImportConcurrency(),
        async (file): Promise<Book | null> => {
            try {
                const book = await createBookEntryFromFile(file);
                if (book) {
                    onBookImported?.(book);
                } else {
                    onBookFailed?.(file.name, new Error('[Import] Failed to import file'));
                }
                return book;
            } catch (error) {
                onBookFailed?.(file.name, error);
                return null;
            }
        },
    );

    return imported.filter((book): book is Book => book !== null);
}

export async function readBookFile(filePath: string, bookId?: string): Promise<ArrayBuffer> {
    const normalizedFilePath = normalizeImportPath(filePath);
    try {
        
        const data = await getBookData(bookId || '', normalizedFilePath);
        if (!data) {
            throw new Error('Could not read book file from storage - data not found');
        }
        return data;
    } catch (error) {
        throw new Error(`Failed to read book file: ${error}`);
    }
}

export function extractFilenameMetadata(filePath: string): { title: string; author: string } {
    const filename = extractFilenameFromPath(filePath);
    const nameWithoutExt = filename.replace(/\.[^/.]+$/, '');
    
    const parts = nameWithoutExt.split(/\s*[-–—]\s*/);
    if (parts.length >= 2) {
        return {
            author: parts[0].trim(),
            title: parts.slice(1).join(' - ').trim(),
        };
    }
    
    return {
        title: nameWithoutExt,
        author: 'Unknown Author',
    };
}

export async function createBookEntry(filePath: string): Promise<Book | null> {
    const normalizedFilePath = normalizeImportPath(filePath);
    const isContentUri = normalizedFilePath.startsWith('content://');
    let format = getBookFormat(normalizedFilePath);

    const plugins = await initTauriPlugins();
    if (!plugins?.fs) throw new Error('FS plugin not available - this function requires Tauri');
    const fs = plugins.fs;

    let readPath = normalizedFilePath;
    if (isContentUri) {
        const { invoke } = await import('@tauri-apps/api/core');
        const resolvedFilename = ensureFilenameForFormat(
            extractFilenameFromPath(normalizedFilePath),
            format || 'epub',
        );
        readPath = await invoke<string>('materialize_android_content_uri', {
            uri: normalizedFilePath,
            fileName: resolvedFilename,
        });
    }

    try {
        return await createBookEntryAt(normalizedFilePath, readPath, format, fs);
    } finally {
        // The temporary copy of an Android document is never needed afterwards
        // (a successful native import has already moved it into the library).
        if (readPath !== normalizedFilePath) {
            await fs.remove(readPath).catch(() => undefined);
        }
    }
}

async function createBookEntryAt(
    normalizedFilePath: string,
    readPath: string,
    format: BookFormat | null,
    fs: NonNullable<Awaited<ReturnType<typeof initTauriPlugins>>>['fs'],
): Promise<Book | null> {
    let fileSize = 0;
    let sizeKnown = false;
    try {
        const stats = await fs.stat(readPath);
        fileSize = Number(stats.size);
        sizeKnown = Number.isFinite(fileSize);
    } catch {
        // The read below reports a missing or unreadable file.
    }

    if (sizeKnown && fileSize === 0) {
        throw new Error('The file is empty');
    }

    if (isTauri() && isMobile() && format && isImportFormatSupported(format)) {
        const id = uuidv4();
        const result = await invoke<ImportedBinary>(
            'import_book_path', { id, path: readPath, format },
        );
        const metadata = extractFilenameMetadata(extractFilenameFromPath(normalizedFilePath));
        return {
            id, title: metadata.title, author: metadata.author || '',
            filePath: normalizedFilePath, storagePath: result.storagePath,
            format: result.format, contentHash: result.contentHash,
            ...(result.blobHash ? { blobHash: result.blobHash } : {}), fileSize,
            addedAt: new Date(), progress: 0, isFavorite: false, tags: [],
            readingTime: 0, coverExtractionDone: !INSTANT_IMPORT_MODE,
            ...(await nativeComicMetadata(result, metadata.title, metadata.author || "", id)),
        };
    }

    if (fileSize > MAX_IN_MEMORY_IMPORT_BYTES) {
        throw new Error(`The file is too large to import here (${Math.round(fileSize / (1024 * 1024))} MB)`);
    }
    const buffer = await readBookFile(readPath);
    if (!buffer || buffer.byteLength === 0) {
        throw new Error('The file is empty');
    }
    if (fileSize <= 0) {
        fileSize = buffer.byteLength;
    }

    if (!format) {
        format = detectFormatFromBuffer(buffer);
    }
    if (!format) {
        return null;
    }
    if (!isImportFormatSupported(format)) {
        return null;
    }
    const contentHash = await computeContentHash(buffer);

    const id = uuidv4();

    let storagePath = await saveBookData(id, buffer);
    let finalFormat = format;
    let blobHash: string | undefined = contentHash;

    if (format === 'cbr' && isTauri()) {
        try {
            const cbzData = await readCbrAsCbz(storagePath);
            storagePath = await saveBookData(id, cbzData);
            finalFormat = 'cbz';
            blobHash = await computeContentHash(cbzData);
        } catch (err) {
            throw new Error(`CBR conversion failed: ${err}`);
        }
    }

    const resolvedFilename = ensureFilenameForFormat(extractFilenameFromPath(normalizedFilePath), format);
    const filenameMetadata = extractFilenameMetadata(resolvedFilename);

    const book: Book = {
        id,
        title: filenameMetadata.title,
        author: filenameMetadata.author || "",
        filePath: normalizedFilePath,
        storagePath,
        format: finalFormat,
        contentHash,
        ...(blobHash ? { blobHash } : {}),
        fileSize,
        addedAt: new Date(),
        progress: 0,
        isFavorite: false,
        tags: [],
        readingTime: 0,
        coverExtractionDone: !INSTANT_IMPORT_MODE,
    };

    return book;
}

export async function importBooks(filePaths: string[]): Promise<Book[]> {
    return importBooksIncremental(filePaths);
}

function nativeRecordToBook(raw: Record<string, any>): Book {
    return {
        id: raw.id,
        title: raw.title,
        author: raw.author,
        filePath: raw.file_path || raw.filePath,
        storagePath: raw.storagePath,
        format: raw.format as BookFormat,
        contentHash: raw.contentHash,
        ...(raw.blobHash ? { blobHash: raw.blobHash } : {}),
        coverPath: raw.coverPath,
        coverExtractionDone: raw.coverExtractionDone ?? true,
        description: raw.description,
        publisher: raw.publisher,
        publishedDate: raw.publishedDate,
        language: raw.language,
        isbn: raw.isbn,
        series: raw.series,
        seriesIndex: raw.seriesIndex ?? raw.series_index,
        fileSize: raw.fileSize || 0,
        readingTime: raw.readingTime || 0,
        addedAt: raw.addedAt ? new Date(raw.addedAt) : new Date(),
        progress: raw.progress || 0,
        isFavorite: raw.isFavorite || false,
        tags: raw.tags || [],
    };
}

/** How long to wait for the final progress message after the command returned. */
const NATIVE_DONE_GRACE_MS = 10000;

/**
 * Desktop: import through the native parallel ingester. Returns the paths it
 * handled; throws only when the native importer could not run at all.
 */
async function importNative(
    filePaths: string[],
    books: Book[],
    handled: Set<string>,
    onBookImported: ((book: Book) => void) | undefined,
    onBookFailed: ImportFailureHandler | undefined,
    options: ImportOptions,
): Promise<void> {
    let finish: (() => void) | null = null;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const channel = new Channel<NativeIngestMessage>((message) => {
        if (message.kind === 'done') {
            finish?.();
            return;
        }
        for (const item of message.items) {
            handled.add(item.path);
            if (item.status === 'imported') {
                const book = nativeRecordToBook(item.book);
                books.push(book);
                onBookImported?.(book);
            } else if (item.status === 'failed') {
                onBookFailed?.(item.path, new Error(item.reason));
            } else {
                options.onDuplicate?.(item.path, item.contentHash);
            }
        }
        options.onProgress?.(message.completed, message.total);
    });

    const jobId = newJobId();
    const onAbort = () => cancelNativeJob(jobId);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    try {
        await invoke<NativeIngestSummary>('ingest_books_native', {
            filePaths,
            jobId,
            known: options.known ?? [],
            onProgress: channel,
        });
        // Channel messages are ordered; `done` is the last one.
        await withTimeout(done, NATIVE_DONE_GRACE_MS, 'waiting for import results').catch(() => undefined);
    } finally {
        options.signal?.removeEventListener('abort', onAbort);
    }

    if (!options.signal?.aborted) {
        for (const path of filePaths) {
            if (!handled.has(path)) {
                handled.add(path);
                onBookFailed?.(path, new Error('The importer did not report this file'));
            }
        }
    }
}

export async function importBooksIncremental(
    filePaths: string[],
    onBookImported?: (book: Book) => void,
    onBookFailed?: ImportFailureHandler,
    options: ImportOptions = {},
): Promise<Book[]> {
    if (options.durable && isTauri()) {
        const { importPathsAsNativeJob } = await import("./native-import-jobs");
        return importPathsAsNativeJob(filePaths, onBookImported, onBookFailed, options);
    }
    const books: Book[] = [];
    let remaining = filePaths;

    if (isTauri() && !isMobile() && filePaths.length > 0) {
        const handled = new Set<string>();
        try {
            await importNative(filePaths, books, handled, onBookImported, onBookFailed, options);
            return books;
        } catch (error) {
            if (import.meta.env.DEV) {
                console.warn('[Import] Native batch ingestion failed, falling back to JS worker:', error);
            }
            // Only what the native importer did not get to: never import a file twice.
            remaining = filePaths.filter((path) => !handled.has(path));
        }
    }

    let completed = filePaths.length - remaining.length;
    await runWithConcurrency(
        remaining,
        getImportConcurrency(),
        async (filePath): Promise<void> => {
            try {
                const entry = createBookEntry(filePath);
                // A timeout cannot cancel native Android work. Wait for its real
                // result so a slow import cannot be reported as failed while it
                // continues copying or saving in the background.
                const book = await (isMobile() ? entry : withTimeout(
                    entry, IMPORT_ENTRY_TIMEOUT_MS, `importing file: ${filePath}`,
                ));
                if (book) {
                    books.push(book);
                    onBookImported?.(book);
                } else {
                    onBookFailed?.(filePath, new Error('This kind of file is not supported'));
                }
            } catch (error) {
                onBookFailed?.(filePath, error);
            }
            completed += 1;
            options.onProgress?.(completed, filePaths.length);
        },
        options.signal,
    );

    return books;
}

export async function pickAndImportBooks(): Promise<Book[]> {
    return pickAndImportBooksIncremental();
}

export async function pickAndImportBooksIncremental(
    onBookImported?: (book: Book) => void,
    onBookFailed?: ImportFailureHandler,
): Promise<Book[]> {
    if (isTauri() && !isMobile()) {
        
        const filePaths = await pickBookFiles();
        if (filePaths.length === 0) {
            return [];
        }
        return importBooksIncremental(filePaths, onBookImported, onBookFailed);
    } else if (isTauri() && isMobile()) {
        
        const files = await pickBookFilesBrowser();
        if (files.length === 0) {
            return [];
        }
        return importBooksFromFilesIncremental(files, onBookImported, onBookFailed);
    } else {
        
        const files = await pickBookFilesBrowser();
        if (files.length === 0) {
            return [];
        }
        return importBooksFromFilesIncremental(files, onBookImported, onBookFailed);
    }
}

export async function scanFolderForBooks(folderPath: string): Promise<ScannedBookFile[]> {
    return (await scanBookFolder(folderPath)).files;
}

/**
 * List the supported books under a folder, with the folders and files that
 * could not be read. Aborting `signal` stops the native walk.
 */
export async function scanBookFolder(folderPath: string, signal?: AbortSignal): Promise<FolderScanResult> {
    const rootFolderPath = normalizeImportPath(folderPath);
    if (!rootFolderPath) {
        return normalizeFolderScan(null);
    }

    if (isTauri() && !isMobile()) {
        const jobId = signal ? newJobId() : undefined;
        const onAbort = () => jobId && cancelNativeJob(jobId);
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const result = await invoke<unknown>(
                'scan_library_folder_desktop',
                jobId ? { folderPath: rootFolderPath, jobId } : { folderPath: rootFolderPath },
            );
            return normalizeFolderScan(result);
        } catch (error) {
            // A folder that cannot be opened is reported, not walked again in JS.
            const message = error instanceof Error ? error.message : String(error);
            if (/^(Cannot open|Not a folder)/.test(message)) {
                throw new Error(message);
            }
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    }

    const issues: ScanIssue[] = [];
    const files = await scanFolderWithFs(rootFolderPath, issues, signal);
    return { files, issues, cancelled: signal?.aborted === true };
}

async function scanFolderWithFs(rootFolderPath: string, issues: ScanIssue[], signal?: AbortSignal): Promise<ScannedBookFile[]> {
    const plugins = await initTauriPlugins();
    if (!plugins?.fs) throw new Error('FS plugin not available - folder scanning requires Tauri');
    const fs = plugins.fs;

    const bookFiles: ScannedBookFile[] = [];
    const rootName = rootFolderPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || rootFolderPath;
    const visitedDirectories = new Set<string>();

    type ScanEntryLike = {
        name?: unknown;
        path?: unknown;
        isDirectory?: unknown;
        isFile?: unknown;
        isSymlink?: unknown;
    };

    type ScanEntryKind = 'directory' | 'file' | 'skip';

    function joinScanPath(parentDir: string, childName: string): string {
        const safeChildName = childName.replace(/^[/\\]+/, '');
        if (!parentDir) {
            return safeChildName;
        }

        if (parentDir.endsWith('/') || parentDir.endsWith('\\')) {
            return `${parentDir}${safeChildName}`;
        }

        const separator = parentDir.includes('\\') && !parentDir.includes('/') ? '\\' : '/';
        return `${parentDir}${separator}${safeChildName}`;
    }

    function getEntryName(entry: ScanEntryLike): string | null {
        if (typeof entry.name === 'string') {
            const trimmedName = entry.name.trim();
            if (trimmedName) {
                return trimmedName;
            }
        }

        if (typeof entry.path === 'string') {
            const trimmedPath = entry.path.trim();
            if (!trimmedPath) {
                return null;
            }
            const pathName = trimmedPath.replace(/\\/g, '/').split('/').filter(Boolean).pop();
            return pathName?.trim() || null;
        }

        return null;
    }

    function getBooleanFlag(value: unknown): boolean | null {
        return typeof value === 'boolean' ? value : null;
    }

    async function resolveEntryKind(entry: ScanEntryLike, fullPath: string): Promise<ScanEntryKind> {
        if (getBooleanFlag(entry.isSymlink) === true) {
            return 'skip';
        }

        if (getBooleanFlag(entry.isDirectory) === true) {
            return 'directory';
        }

        if (getBooleanFlag(entry.isFile) === true) {
            return 'file';
        }

        try {
            const stats = await fs.stat(fullPath);
            if (stats.isSymlink) {
                return 'skip';
            }
            if (stats.isDirectory) {
                return 'directory';
            }
            if (stats.isFile) {
                return 'file';
            }
        } catch {
            
        }

        return 'skip';
    }

    async function scanDir(dir: string, relativeDirectory = '') {
        const normalizedDir = normalizeImportPath(dir);
        if (visitedDirectories.has(normalizedDir) || signal?.aborted) {
            return;
        }
        visitedDirectories.add(normalizedDir);

        try {
            const entries = await fs.readDir(normalizedDir);
            
            for (const entry of entries) {
                const entryLike = entry as ScanEntryLike;
                const entryName = getEntryName(entryLike);
                if (!entryName) {
                    continue;
                }

                const fullPath = normalizeImportPath(joinScanPath(normalizedDir, entryName));
                const kind = await resolveEntryKind(entryLike, fullPath);

                if (kind === 'directory') {
                    if (entryName.startsWith('.')) continue;
                    await scanDir(fullPath, `${relativeDirectory}${entryName}/`);
                } else if (kind === 'file') {
                    const lowerName = entryName.toLowerCase();
                    const isSupportedBook = isSupportedImportFilename(lowerName);

                    if (isSupportedBook && !entryName.startsWith('.')) {
                        bookFiles.push({ path: fullPath, relativePath: `${relativeDirectory}${entryName}`, rootName });
                    }
                }
            }
        } catch (error) {
            issues.push({ path: normalizedDir, reason: error instanceof Error ? error.message : String(error) });
        }
    }

    await scanDir(rootFolderPath);
    return [...new Map(bookFiles.map((file) => [file.path, file])).values()];
}
