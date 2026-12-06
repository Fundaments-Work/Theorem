/**
 * Compile-time distribution channel gating (`direct` vs `play`).
 *
 * Play Store builds suppress external web purchase / upgrade links so policy
 * restrictions stay isolated at build time while preserving full free local
 * reading and free LAN P2P device sync.
 */
export type DistributionChannel = "direct" | "play";

export const CLOUD_PORTAL_ACCOUNT_URL = "https://cloud.fundaments.work/";
export const CLOUD_SYNC_API_ORIGIN = "https://sync.fundaments.work";

export function getDistributionChannel(): DistributionChannel {
    if (typeof __DISTRIBUTION_CHANNEL__ !== "undefined" && __DISTRIBUTION_CHANNEL__ === "play") {
        return "play";
    }
    return "direct";
}

export function canShowExternalUpgradeLinks(
    channel: DistributionChannel = getDistributionChannel(),
): boolean {
    return channel !== "play";
}
