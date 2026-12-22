import type { Ctx } from "../core/context.ts";

// Reading another service's API for an import. Requests go only to the fixed origin of that
// service, to paths this code builds; links found in the data are never followed (no SSRF), and
// redirects are refused. API keys travel in a header and are never stored or printed.

export class ImportError extends Error {}

export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

const MAX_BYTES = 20 * 1024 * 1024;

export async function getJson(
    fetchFn: FetchLike,
    origin: string,
    path: string,
    query: Record<string, string>,
    headers: Record<string, string>,
): Promise<unknown> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new ImportError(`bad path ${path}`);
    const url = new URL(origin + path);
    if (url.origin !== origin) throw new ImportError(`refusing to leave ${origin}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    let res: Response;
    try {
        res = await fetchFn(url, {
            method: "GET",
            headers,
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
        });
    } catch (err) {
        throw new ImportError(`${origin} could not be reached: ${(err as Error).message}`);
    }
    if (res.status === 401 || res.status === 403)
        throw new ImportError(
            `${origin} refused the API key (${res.status}); check it and its permissions`,
        );
    if (!res.ok) throw new ImportError(`${origin} answered ${res.status} for ${path}`);
    const length = Number(res.headers.get("content-length") ?? 0);
    if (length > MAX_BYTES) throw new ImportError(`${origin} sent more than ${MAX_BYTES} bytes`);
    const text = await res.text();
    if (text.length > MAX_BYTES)
        throw new ImportError(`${origin} sent more than ${MAX_BYTES} bytes`);
    try {
        return JSON.parse(text);
    } catch {
        throw new ImportError(`${origin} did not answer with JSON for ${path}`);
    }
}

export const stripHtml = (html: string) =>
    html
        .replace(/<br\s*\/?>|<\/p>/gi, "\n")
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim();

export interface Tally {
    added: number;
    existing: number;
    /** Existing records whose refund, dispute, disabled or expiry state changed at the source. */
    updated: number;
}

export const tally = (): Tally => ({ added: 0, existing: 0, updated: 0 });

// Running an import again brings earlier imports up to date: a refund, a chargeback, a disabled
// key or a new expiry at the source applies here too. Until you stop importing, the source wins.

/** Mirrors an imported order's refund and dispute state; returns what changed. */
export function syncImportedOrder(
    ctx: Ctx,
    id: number,
    want: { amountRefunded: number; fullyRefunded: boolean; disputeStatus?: string | null },
): string[] {
    const o = ctx.db.get<{
        amount_refunded: number;
        fully_refunded: number;
        dispute_status: string | null;
    }>("SELECT amount_refunded, fully_refunded, dispute_status FROM orders WHERE id = $id", { id });
    if (o === undefined) return [];
    const changes: string[] = [];
    if (
        o.amount_refunded !== want.amountRefunded ||
        o.fully_refunded !== (want.fullyRefunded ? 1 : 0)
    ) {
        ctx.db.run("UPDATE orders SET amount_refunded = $r, fully_refunded = $f WHERE id = $id", {
            r: want.amountRefunded,
            f: want.fullyRefunded ? 1 : 0,
            id,
        });
        changes.push(
            want.fullyRefunded
                ? "refunded"
                : want.amountRefunded > 0
                  ? "partly refunded"
                  : "refund undone",
        );
    }
    if (want.disputeStatus !== undefined && o.dispute_status !== want.disputeStatus) {
        ctx.db.run("UPDATE orders SET dispute_status = $s WHERE id = $id", {
            s: want.disputeStatus,
            id,
        });
        changes.push(`dispute ${want.disputeStatus ?? "cleared"}`);
    }
    return changes;
}

/**
 * Mirrors an imported key's disabled state and expiry. A key disabled at the source is disabled
 * here; one enabled again there is enabled here unless a refund or chargeback revoked it.
 */
export function syncImportedLicence(
    ctx: Ctx,
    id: number,
    want: { disabled: boolean; expiresAt?: number | null },
): string[] {
    const l = ctx.db.get<{
        disabled: number;
        disabled_reason: string | null;
        expires_at: number | null;
    }>("SELECT disabled, disabled_reason, expires_at FROM licences WHERE id = $id", { id });
    if (l === undefined) return [];
    const changes: string[] = [];
    if (want.disabled && l.disabled === 0) {
        ctx.db.run("UPDATE licences SET disabled = 1, disabled_reason = 'seller' WHERE id = $id", {
            id,
        });
        changes.push("disabled");
    } else if (!want.disabled && l.disabled_reason === "seller") {
        ctx.db.run("UPDATE licences SET disabled = 0, disabled_reason = NULL WHERE id = $id", {
            id,
        });
        changes.push("enabled");
    }
    if (want.expiresAt !== undefined && l.expires_at !== want.expiresAt) {
        ctx.db.run("UPDATE licences SET expires_at = $e WHERE id = $id", { e: want.expiresAt, id });
        changes.push(
            want.expiresAt === null
                ? "no longer expires"
                : `expires ${new Date(want.expiresAt).toISOString()}`,
        );
    }
    return changes;
}

export const time = (value: unknown): number | null => {
    if (typeof value !== "string" || value === "") return null;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
};
