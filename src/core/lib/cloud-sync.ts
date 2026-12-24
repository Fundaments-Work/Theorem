/**
 * Tauri command bindings for optional end-to-end encrypted Theorem Cloud Sync.
 *
 * Imported exclusively by lazy-loaded Settings UI so zero extra code enters
 * the startup JS bundle.
 */
import { invoke } from "@tauri-apps/api/core";

export interface CloudStatus {
    signedIn: boolean;
    uid: string | null;
    email: string | null;
    keyEpoch: number;
    keyUnlocked: boolean;
    lastCloudSeq: number;
    lastCloudSyncAt: string | null;
    apiOrigin: string;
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

export interface CloudSyncReport {
    pulledDeltas: number;
    mergedEntries: number;
    pushedSeq: number | null;
    lastCloudSeq: number;
    pulledEntries?: Record<string, string>;
}

export function cloudAuthStatus(): Promise<CloudStatus> {
    return invoke<CloudStatus>("cloud_auth_status");
}

export function cloudAuthStartDeviceLogin(
    deviceName: string,
    platform: string,
): Promise<DeviceLoginStart> {
    return invoke<DeviceLoginStart>("cloud_auth_start_device_login", {
        deviceName,
        platform,
    });
}

export function cloudAuthPollDeviceLogin(deviceCode: string): Promise<boolean> {
    return invoke<boolean>("cloud_auth_poll_device_login", { deviceCode });
}

export function cloudAuthLogout(): Promise<void> {
    return invoke<void>("cloud_auth_logout");
}

export function cloudRedeemCoupon(code: string): Promise<Record<string, unknown>> {
    return invoke<Record<string, unknown>>("cloud_redeem_coupon", { code });
}

export function cloudKeySetup(
    passphrase: string,
    resetExisting = false,
): Promise<KeySetupResult> {
    return invoke<KeySetupResult>("cloud_key_setup", {
        passphrase,
        resetExisting,
    });
}

export function cloudKeyUnlock(
    passphrase?: string,
    recoveryWords?: string,
): Promise<number> {
    return invoke<number>("cloud_key_unlock", {
        passphrase: passphrase ?? null,
        recoveryWords: recoveryWords ?? null,
    });
}

export function cloudSyncNow(): Promise<CloudSyncReport> {
    return invoke<CloudSyncReport>("cloud_sync_now");
}

export function cloudDownloadBook(bookId: string): Promise<string> {
    return invoke<string>("cloud_download_book", { bookId });
}

export function cloudStartEventStream(): Promise<void> {
    return invoke<void>("cloud_start_event_stream");
}

export function cloudStopEventStream(): Promise<void> {
    return invoke<void>("cloud_stop_event_stream");
}
