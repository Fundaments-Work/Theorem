import type { Book } from "../types";

export function isBookCompleted(book: Book): boolean {
    if (book.manualCompletionState === "read") return true;
    if (book.manualCompletionState === "unread") return false;
    return !!book.completedAt || book.progress >= 0.99;
}

export function countBooksReadThisYear(books: Book[], year = new Date().getFullYear()): number {
    return books.filter((book) => {
        if (!isBookCompleted(book)) return false;
        const dateVal = book.completedAt || book.lastReadAt;
        if (!dateVal) return false;
        const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
        if (Number.isNaN(d.getTime())) return false;
        return d.getFullYear() === year;
    }).length;
}
