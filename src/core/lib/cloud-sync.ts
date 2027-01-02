/**
 * Tauri command bindings for optional end-to-end encrypted Theorem Cloud Sync.
 *
 * Imported exclusively by lazy-loaded Settings UI so zero extra code enters
 * the startup JS bundle.
 */
import { invoke } from "@tauri-apps/api/core";
import { errorKind, type ErrorKind } from "./error-kind";

export interface CloudStatus {
    signedIn: boolean;
    uid: string | null;
    email: string | null;
    keyEpoch: number;
    keyUnlocked: boolean;
    lastCloudSeq: number;
    lastCloudSyncAt: string | null;
    apiOrigin: string;
    /** Whether the plan includes automatic sync, as the server last said; null when unknown. */
    autoSync?: boolean | null;
}

export interface DeviceLoginStart {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    expiresIn: number;
    interval: number;
}

export interface KeySetupResult {
    keyEpoch: number;
    recoveryWords: string;
}

/**
 * How a round ended. `pulledEntries` are already in SQLite and are not pulled
 * again: apply them to the stores even when the round was cancelled or failed.
 */
export interface CloudSyncOutcome {
    pulledDeltas: number;
    mergedEntries: number;
    pushedSeq: number | null;
    lastCloudSeq: number;
    pulledEntries?: Record<string, string>;
    cancelled?: boolean;
    failure?: CloudCommandFailure | null;
    /** The file hash of each book the round uploaded, by book ID. */
    uploadedBlobHashes?: Record<string, string>;
}

/** Payload of `cloud-sync-progress`; `total` is 0 when a phase has no count. */
export interface CloudSyncProgress {
    phase: "connecting" | "pulling" | "uploadingBooks" | "pushing";
    done: number;
    total: number;
}

/** What the Cloud Sync commands reject with (`StructuredAppError` in Rust). */
export interface CloudCommandFailure {
    kind: ErrorKind;
    message: string;
}

export class CloudSyncError extends Error {
    readonly kind: ErrorKind | undefined;

    constructor(cause: unknown) {
        super(
            cause && typeof cause === "object" && "message" in cause
                ? String(cause.message)
                : String(cause),
        );
        this.name = "CloudSyncError";
        this.kind = errorKind(cause);
    }
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    try {
        return await (args ? invoke<T>(command, args) : invoke<T>(command));
    } catch (error) {
        throw new CloudSyncError(error);
    }
}

/** What to tell the user about a failed Cloud Sync command. */
export function cloudErrorMessage(error: unknown): string {
    switch (errorKind(error)) {
        case "quota_exceeded":
            return "Cloud storage limit reached. Your books on this device are unaffected.";
        case "rate_limited":
            return "Too many sync updates today. Sync will resume automatically later.";
        case "unauthorized":
            return "Your session expired. Please sign in again.";
        case "network":
            return "Theorem Cloud could not be reached. Check your connection and try again.";
        default:
            return error instanceof Error ? error.message : String(error);
    }
}

export function describeCloudSyncProgress({ phase, done, total }: CloudSyncProgress): string {
    const count = total > 0 ? ` ${done} of ${total}` : "";
    switch (phase) {
        case "connecting":
            return "Connecting to Theorem Cloud...";
        case "pulling":
            return `Downloading changes${count}...`;
        case "uploadingBooks":
            return `Uploading books${count}...`;
        case "pushing":
            return `Uploading changes${count}...`;
    }
}

/**
 * The account's status as this device recorded it. With `refresh` the key
 * state is checked with the server first, which tells an account set up on
 * another device from a new one; offline it is the recorded status.
 */
export function cloudAuthStatus(refresh = false): Promise<CloudStatus> {
    return refresh
        ? call<CloudStatus>("cloud_auth_status", { refresh })
        : call<CloudStatus>("cloud_auth_status");
}

export function cloudAuthStartDeviceLogin(
    deviceName: string,
    platform: string,
): Promise<DeviceLoginStart> {
    return call<DeviceLoginStart>("cloud_auth_start_device_login", {
        deviceName,
        platform,
    });
}

export function cloudAuthPollDeviceLogin(deviceCode: string): Promise<boolean> {
    return call<boolean>("cloud_auth_poll_device_login", { deviceCode });
}

export function cloudAuthLogout(): Promise<void> {
    return call<void>("cloud_auth_logout");
}

export function cloudRedeemCoupon(code: string): Promise<Record<string, unknown>> {
    return call<Record<string, unknown>>("cloud_redeem_coupon", { code });
}

export function cloudKeySetup(
    passphrase: string,
    resetExisting = false,
): Promise<KeySetupResult> {
    return call<KeySetupResult>("cloud_key_setup", {
        passphrase,
        resetExisting,
    });
}

export function cloudKeyUnlock(
    passphrase?: string,
    recoveryWords?: string,
): Promise<number> {
    return call<number>("cloud_key_unlock", {
        passphrase: passphrase ?? null,
        recoveryWords: recoveryWords ?? null,
    });
}

/**
 * Runs a native round. Go through `runCloudSync` (sync-orchestrator) instead,
 * which applies the pulled entries to the stores. The round id lets a cancel
 * that arrives before the native side starts waiting still target this round.
 */
export function cloudSyncNow(roundId?: string): Promise<CloudSyncOutcome> {
    return call<CloudSyncOutcome>("cloud_sync_now", roundId ? { roundId } : undefined);
}

/** Stops the running native round, which then resolves with `cancelled`. */
export function cloudSyncCancel(roundId?: string): Promise<void> {
    return call<void>("cloud_sync_cancel", roundId ? { roundId } : undefined);
}

export function cloudBookBlobStatus(bookId: string): Promise<string | null> {
    return call<string | null>("cloud_book_blob_status", { bookId });
}

export function cloudDownloadBook(bookId: string): Promise<string> {
    return call<string>("cloud_download_book", { bookId });
}

export function cloudStartEventStream(): Promise<void> {
    return call<void>("cloud_start_event_stream");
}

export function cloudStopEventStream(): Promise<void> {
    return call<void>("cloud_stop_event_stream");
}
