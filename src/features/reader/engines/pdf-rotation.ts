/**
 * Rotation to pass to `page.getViewport()`. pdf.js uses the value as the
 * page's *total* rotation (it defaults to the page's own /Rotate), so the
 * viewer's rotation must be added to /Rotate, not passed instead of it;
 * otherwise pages the PDF marks as rotated (common in scans) show sideways.
 */
export function viewRotation(page: { rotate: number }, userRotation: number): number {
    return (((page.rotate + userRotation) % 360) + 360) % 360;
}

interface PagePoint {
    x: number;
    y: number;
}

interface PageSize {
    width: number;
    height: number;
}

interface PageRect extends PagePoint, PageSize {}

/**
 * Where a point of the upright page appears once the viewer turns the page
 * clockwise by `rotation`. `page` is the upright size, in the same units.
 */
export function toRotatedPoint({ x, y }: PagePoint, rotation: number, page: PageSize): PagePoint {
    switch (((rotation % 360) + 360) % 360) {
        case 90: return { x: page.height - y, y: x };
        case 180: return { x: page.width - x, y: page.height - y };
        case 270: return { x: y, y: page.width - x };
        default: return { x, y };
    }
}

/** The inverse of `toRotatedPoint`: turning the turned page back. */
export function toUprightPoint(point: PagePoint, rotation: number, page: PageSize): PagePoint {
    const turned = rotation % 180 === 0 ? page : { width: page.height, height: page.width };
    return toRotatedPoint(point, -rotation, turned);
}

function mapRect(rect: PageRect, map: (point: PagePoint) => PagePoint): PageRect {
    const a = map(rect);
    const b = map({ x: rect.x + rect.width, y: rect.y + rect.height });
    return {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        width: Math.abs(a.x - b.x),
        height: Math.abs(a.y - b.y),
    };
}

export function toRotatedRect(rect: PageRect, rotation: number, page: PageSize): PageRect {
    return mapRect(rect, (point) => toRotatedPoint(point, rotation, page));
}

export function toUprightRect(rect: PageRect, rotation: number, page: PageSize): PageRect {
    return mapRect(rect, (point) => toUprightPoint(point, rotation, page));
}
