// Helpers for text that other people control: titles, comments, names, imported data.

const HTML_ESCAPES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

/** Safe in HTML text and in quoted attributes; also valid XML. */
export function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// No g flag: a global regex keeps its position between .test() calls.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Bidirectional overrides can make a title read differently from what it says.
const BIDI = /[‪-‮⁦-⁩]/g;

/** Text for a multi-line field: no control characters except newlines and tabs, LF endings. */
export function cleanText(text: string): string {
    return text.replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(BIDI, "").trim();
}

/** Text for a one-line field: whitespace runs (including newlines) become one space. */
export function cleanLine(text: string): string {
    return cleanText(text).replace(/\s+/g, " ");
}

/** Strips control characters, so text from a post can't move the cursor or retitle a terminal. */
export function printable(text: string): string {
    return text
        .replace(/[\n\t]/g, " ")
        .replace(CONTROL, "")
        .replace(BIDI, "");
}

/** Cuts text to `max` characters, marking the cut. */
export function clip(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/** A lower-cased email address, or null if it doesn't look like one. */
export function normalizeEmail(value: string): string | null {
    const email = value.trim().toLowerCase();
    return email.length <= 254 && EMAIL.test(email) && !HAS_CONTROL.test(email) ? email : null;
}

export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** A URL-safe slug from a name: "Feature Requests!" becomes "feature-requests". */
export function slugify(name: string): string {
    const slug = name
        .normalize("NFKD")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40)
        .replace(/-+$/, "");
    return slug === "" ? "product" : slug;
}
