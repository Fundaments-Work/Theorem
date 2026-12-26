import type { Annotation } from "../../../core/types";
import type { ShareSourceMeta } from "../../../core/lib/share";
import { ShareCardModal } from "../../share/ShareCardModal";

interface ShareMenuProps {
    annotation: Annotation;
    book: ShareSourceMeta | undefined;
    onClose: () => void;
}

export function ShareMenu({ annotation, book, onClose }: ShareMenuProps) {
    return (
        <ShareCardModal
            kind="annotation"
            annotation={annotation}
            book={book}
            onClose={onClose}
        />
    );
}