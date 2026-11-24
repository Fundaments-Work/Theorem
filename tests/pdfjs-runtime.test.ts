import { describe, expect, it } from "vitest";
import { configurePdfJsWorker, getSharedPdfJsWorker } from "../src/core/lib/pdfjs-runtime";

describe("pdfjs-runtime", () => {
    it("sets the shared worker source", () => {
        const module = {
            GlobalWorkerOptions: {
                workerSrc: "",
            },
        };

        configurePdfJsWorker(module);

        expect(module.GlobalWorkerOptions.workerSrc).toContain("pdf.worker.mjs");
    });

    it("creates and reuses a shared worker instance", () => {
        class MockWorker {
            destroyed = false;
        }

        const mockModule = {
            GlobalWorkerOptions: {
                workerSrc: "",
            },
            PDFWorker: MockWorker,
        } as any;

        const worker1 = getSharedPdfJsWorker(mockModule);
        expect(worker1).toBeInstanceOf(MockWorker);

        const worker2 = getSharedPdfJsWorker(mockModule);
        expect(worker2).toBe(worker1);

        // Recreates if destroyed
        (worker1 as any).destroyed = true;
        const worker3 = getSharedPdfJsWorker(mockModule);
        expect(worker3).not.toBe(worker1);
        expect(worker3).toBeInstanceOf(MockWorker);
    });
});
