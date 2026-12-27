/**
 * Loads from SQLite that go on after a store reports itself hydrated: on
 * desktop and mobile `persist` only restores a small copy, and books,
 * annotations, words and articles follow. Sync waits for them, or it would
 * take a library that is still loading for an empty one.
 */
const loads = new Map<string, Promise<boolean>>();

/** Registers a store's load. The latest one per `name` counts. */
export function trackNativeLoad(name: string, load: Promise<unknown>): void {
    loads.set(name, load.then(() => true, (error) => {
        console.error(`[hydration] Loading ${name} from SQLite failed:`, error);
        return false;
    }));
}

/** Resolves once every registered load ended, with whether all succeeded. */
export async function nativeLoadsSettled(): Promise<boolean> {
    return (await Promise.all(loads.values())).every(Boolean);
}
