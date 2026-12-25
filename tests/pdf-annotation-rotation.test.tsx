// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PDFAnnotationLayer } from "../src/features/reader/components/PDFAnnotationLayer";
import type { Annotation } from "../src/core/types";

// @ts-expect-error React 19 act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// An upright page of 100x200 units, shown at 2x.
const PAGE = { width: 100, height: 200 };
const SCALE = 2;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    HTMLElement.prototype.setPointerCapture = vi.fn();
    HTMLElement.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

type LayerProps = React.ComponentProps<typeof PDFAnnotationLayer>;

function renderLayer(rotation: number, props: Partial<LayerProps> = {}) {
    act(() => root.render(
        <PDFAnnotationLayer
            pageNumber={1} annotations={[]} mode="none" scale={SCALE} rotation={rotation} pageSize={PAGE}
            highlightColor="yellow" penColor="blue" penWidth={2}
            onAnnotationAdd={() => {}} onAnnotationRemove={() => {}} {...props}
        />,
    ));
    return container.firstElementChild as HTMLElement;
}

function pointer(target: Element, type: string, x: number, y: number) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1 });
    Object.defineProperty(event, "pointerId", { value: 1 });
    act(() => { target.dispatchEvent(event); });
}

const box = (element: HTMLElement) => ["left", "top", "width", "height"].map((side) => Math.round(parseFloat(element.style.getPropertyValue(side))));

const base = { bookId: "b", pageNumber: 1, location: "pdf:page:1", color: "yellow", createdAt: new Date(0) };
const highlight = { ...base, id: "h", type: "highlight", pdfAnnotationType: "highlight", selectedText: "x", rects: [{ x: 10, y: 20, width: 30, height: 40 }] } as Annotation;
const drawing = { ...base, id: "d", type: "note", pdfAnnotationType: "drawing", drawingData: JSON.stringify([{ x: 10, y: 20 }, { x: 40, y: 20 }]) } as Annotation;

describe("PDF marks on a rotated page", () => {
    // Clockwise, as pdf.js rotates: (x, y) -> (height - y, x), and so on.
    it.each([
        [0, "M 20 40 L 80 40"],
        [90, "M 360 20 L 360 80"],
        [180, "M 180 360 L 120 360"],
        [270, "M 40 180 L 40 120"],
        [-90, "M 40 180 L 40 120"],
    ])("draws a stroke where the page shows it at %i degrees", (rotation, path) => {
        renderLayer(rotation, { annotations: [drawing] });
        expect(container.querySelector("path")?.getAttribute("d")).toBe(path);
    });

    it("turns a highlight with the page", () => {
        renderLayer(0, { annotations: [highlight] });
        const upright = box(container.querySelector<HTMLElement>("[title=x]")!);
        renderLayer(90, { annotations: [highlight] });
        const turned = box(container.querySelector<HTMLElement>("[title=x]")!);
        expect(upright[0]).toBe(20);
        expect(upright[2]).toBe(60);
        // The 30x40 mark becomes 40x30, against the opposite edge.
        expect(turned[0]).toBeGreaterThanOrEqual((PAGE.height - 60) * SCALE);
        expect(turned[1]).toBeGreaterThanOrEqual(10 * SCALE);
        expect(turned[2]).toBeGreaterThan(turned[3]);
    });

    it.each([0, 90, 180, 270])("saves a stroke in upright page coordinates at %i degrees", (rotation) => {
        const onAnnotationAdd = vi.fn();
        const layer = renderLayer(rotation, { mode: "pen", onAnnotationAdd });
        pointer(layer, "pointerdown", 20, 40);
        pointer(layer, "pointermove", 80, 40);
        pointer(layer, "pointerup", 80, 40);
        const saved = onAnnotationAdd.mock.calls[0][0] as Annotation;
        // Whatever the rotation, the stroke is redrawn where it was made.
        renderLayer(rotation, { annotations: [{ ...drawing, drawingData: saved.drawingData }] });
        expect(container.querySelector("path")?.getAttribute("d")).toBe("M 20 40 L 80 40");
        if (rotation === 90) {
            expect(JSON.parse(saved.drawingData!)).toEqual([{ x: 20, y: 190 }, { x: 20, y: 160 }]);
        }
    });

    it("erases the mark that is under the pointer", () => {
        const onAnnotationRemove = vi.fn();
        const layer = renderLayer(90, { mode: "erase", annotations: [drawing], onAnnotationRemove });
        pointer(layer, "pointerdown", 50, 40); // where the stroke would be upright
        expect(onAnnotationRemove).not.toHaveBeenCalled();
        pointer(layer, "pointerdown", 360, 50);
        expect(onAnnotationRemove).toHaveBeenCalledWith("d");
    });
});
