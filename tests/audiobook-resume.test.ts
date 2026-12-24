import { beforeEach, describe, expect, it } from "vitest";
import {
    AUDIOBOOK_RESUME_STORAGE_KEY,
    rememberAudiobookResume,
    shouldResumeAudiobook,
} from "../src/features/reader/lib/audiobook-resume";

describe("audiobook resume preference", () => {
    beforeEach(() => localStorage.clear());

    it("remembers per book and clears when immersion is turned off", () => {
        expect(shouldResumeAudiobook("book-1")).toBe(false);
        rememberAudiobookResume("book-1", true);
        expect(shouldResumeAudiobook("book-1")).toBe(true);
        expect(shouldResumeAudiobook("book-2")).toBe(false);
        rememberAudiobookResume("book-1", false);
        expect(shouldResumeAudiobook("book-1")).toBe(false);
        expect(localStorage.getItem(AUDIOBOOK_RESUME_STORAGE_KEY)).toBeNull();
    });

    it("survives corrupt or unavailable state without throwing", () => {
        localStorage.setItem(AUDIOBOOK_RESUME_STORAGE_KEY, "{broken");
        expect(shouldResumeAudiobook("book-1")).toBe(false);
        rememberAudiobookResume("book-1", true);
        expect(shouldResumeAudiobook("book-1")).toBe(true);
        expect(shouldResumeAudiobook(undefined)).toBe(false);
        expect(() => rememberAudiobookResume(null, true)).not.toThrow();
    });
});
