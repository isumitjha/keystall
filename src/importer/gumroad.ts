import { secret } from "../config.ts";
import { freeVariantSlug, newProduct, newVariant, type ProductRow } from "../core/catalog.ts";
import { audit, type Ctx, customerId } from "../core/context.ts";
import { reconcileLicences } from "../core/licences.ts";
import { newRef } from "../core/orders.ts";
import { normalizeEmail, slugify } from "../text.ts";
import {
    type FetchLike,
    getJson,
    ImportError,
    syncImportedLicence,
    syncImportedOrder,
    type Tally,
    tally,
    time,
} from "./http.ts";

// Imports from Gumroad: products and sales (with their licence keys and use counts) from its
// API (gumroad.com/api), or sales from the CSV export in Gumroad's dashboard. Keys keep their
// exact text, so apps that verify them keep working through /v2/licenses/verify.

const ORIGIN = "https://api.gumroad.com";
type Obj = Record<string, unknown>;

export interface GumroadExport {
    products: Obj[];
    sales: Obj[];
}

export function gumroadToken(env: Record<string, string | undefined>): string {
    const token = secret(env, "GUMROAD_ACCESS_TOKEN");
    if (!token)
        throw new ImportError(
            "set GUMROAD_ACCESS_TOKEN (or GUMROAD_ACCESS_TOKEN_FILE) to a Gumroad access token",
        );
    return token;
}

/** Reads products and every sale. Read-only: GET requests to api.gumroad.com only. */
export async function fetchGumroad(
    token: string,
    o: { fetch?: FetchLike; log?: (line: string) => void } = {},
): Promise<GumroadExport> {
    const f = o.fetch ?? fetch;
    const log = o.log ?? (() => {});
    // Gumroad uses Doorkeeper, which accepts the token as a Bearer header.
    const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
    const products =
        ((await getJson(f, ORIGIN, "/v2/products", {}, headers)) as { products?: Obj[] })
            .products ?? [];
    log(`products: ${products.length}`);
    const sales: Obj[] = [];
    let pageKey: string | null = null;
    for (let page = 0; page < 20_000; page++) {
        const body = (await getJson(
            f,
            ORIGIN,
            "/v2/sales",
            pageKey ? { page_key: pageKey } : {},
            headers,
        )) as {
            sales?: Obj[];
            next_page_key?: unknown;
        };
        sales.push(...(body.sales ?? []));
        // Only the key is used: next_page_url from the answer is never fetched.
        pageKey =
            typeof body.next_page_key === "string" && body.next_page_key !== ""
                ? body.next_page_key
                : null;
        if (pageKey === null) break;
    }
    log(`sales: ${sales.length}`);
    return { products, sales };
}

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF line ends. */
export function parseCsv(input: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    const text = input.replace(/^﻿/, "");
    for (let i = 0; i < text.length; i++) {
        const c = text[i] as string;
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') {
                field += '"';
                i++;
            } else if (c === '"') quoted = false;
            else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ",") {
            row.push(field);
            field = "";
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = "";
        } else field += c;
    }
    if (field !== "" || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows.filter((r) => r.some((x) => x !== ""));
}

const cents = (dollars: string) => Math.round(Number(dollars || 0) * 100);

/**
 * Gumroad's sales CSV (its column names come from Gumroad's export code). Prices in it are in
 * US dollars; the "Product ID" column is the product's permalink, not its API ID.
 */
export function parseGumroadCsv(text: string): GumroadExport {
    const [header, ...rows] = parseCsv(text);
    if (!header?.includes("Purchase ID") || !header.includes("Purchase Email"))
        throw new ImportError(
            "this is not Gumroad's sales export (no Purchase ID and Purchase Email columns)",
        );
    const col = (row: string[], name: string) => row[header.indexOf(name)] ?? "";
    const sales: Obj[] = [];
    const products = new Map<string, Obj>();
    for (const row of rows) {
        if (row[0] === "Totals" || col(row, "Purchase ID") === "") continue;
        const permalink = col(row, "Product ID");
        const name = col(row, "Item Name");
        if (!products.has(permalink))
            products.set(permalink, {
                id: null,
                name,
                permalink,
                price: cents(col(row, "Item Price ($)") || col(row, "Sale Price ($)")),
                published: true,
            });
        const full = col(row, "Fully Refunded?") === "1";
        sales.push({
            id: col(row, "Purchase ID"),
            email: col(row, "Purchase Email"),
            full_name: col(row, "Buyer Name"),
            product_name: name,
            product_permalink: permalink,
            created_at: col(row, "Purchase Time (UTC timezone)") || col(row, "Purchase Date"),
            price: cents(col(row, "Sale Price ($)")),
            currency: "usd",
            refunded: full,
            partially_refunded: !full && col(row, "Refunded?") === "1",
            disputed: col(row, "Disputed?") === "1",
            dispute_won: col(row, "Dispute Won?") === "1",
            variants: col(row, "Variants"),
            license_key: col(row, "License Key"),
            license_uses: Number(col(row, "License Key Activation Count") || 0),
            license_disabled: col(row, "License Key Enabled?") === "0",
            subscription_ended_at: col(row, "Subscription End Date") || null,
        });
    }
    return { products: [...products.values()], sales };
}

export interface GumroadReport {
    products: Tally;
    variants: Tally;
    orders: Tally;
    licences: Tally;
    /** What a repeated import changed in records it brought in before. */
    changes: string[];
    skipped: string[];
}

const RECURRENCE: Record<string, [string, number]> = {
    monthly: ["month", 1],
    quarterly: ["month", 3],
    biannually: ["month", 6],
    yearly: ["year", 1],
    every_two_years: ["year", 2],
};
const str = (v: unknown) => (typeof v === "string" ? v : "");
const permalinkOf = (p: Obj) =>
    str(p.custom_permalink) ||
    str(p.permalink) ||
    str(p.short_url).split("/").filter(Boolean).pop() ||
    "";

function existing(ctx: Ctx, table: string, id: string): number | null {
    return (
        ctx.db.get<{ id: number }>(
            `SELECT id FROM ${table} WHERE source = 'gumroad' AND external_id = $e`,
            { e: id },
        )?.id ?? null
    );
}

function addProduct(ctx: Ctx, p: Obj, licenced: boolean): ProductRow {
    const permalink = permalinkOf(p);
    const name = str(p.name).slice(0, 120) || permalink || "Product";
    let slug = slugify(permalink || name);
    for (let i = 2; ctx.db.get("SELECT 1 FROM products WHERE slug = $s", { s: slug }); i++)
        slug = `${slugify(name).slice(0, 36)}-${i}`;
    const product = newProduct(ctx, {
        slug,
        name,
        description: str(p.description)
            .replace(/<[^>]*>/g, "")
            .slice(0, 10_000),
        status: p.published === false ? "draft" : "published",
        licenceKeys: licenced,
        // Gumroad keys are four groups of eight; new keys look alike.
        keyFormat: "XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX",
        source: "gumroad",
        externalId: str(p.id) || `permalink:${permalink}`,
        ...(str(p.id) ? { gumroadId: str(p.id) } : {}),
        ...(permalink ? { gumroadPermalink: permalink } : {}),
    });
    const currency = str(p.currency).toLowerCase() || "usd";
    const base = typeof p.price === "number" ? p.price : 0;
    const options = (((p.variants as Obj[] | undefined)?.[0]?.options ?? []) as Obj[]).filter(
        (o) => str(o.name) !== "",
    );
    const recurrence =
        RECURRENCE[
            str((p.recurrences as string[] | undefined)?.[0]) || str(p.subscription_duration)
        ];
    const fields = (amount: number, pwyw: boolean) => ({
        priceType: pwyw ? "pwyw" : "fixed",
        currency,
        amount,
        minAmount: pwyw ? amount : 0,
        interval: recurrence?.[0] ?? null,
        intervalCount: recurrence?.[1] ?? 1,
        activationLimit: null,
        licenceDays: null,
        downloadLimit: null,
    });
    if (options.length === 0) {
        newVariant(
            ctx,
            product,
            "Default",
            "default",
            fields(base, p.customizable_price === true),
            { source: "gumroad" },
        );
    } else {
        for (const o of options) {
            const recurring = ((o.recurrence_prices ?? {}) as Record<string, Obj>)[
                str((p.recurrences as string[] | undefined)?.[0])
            ];
            const amount =
                typeof recurring?.price_cents === "number"
                    ? recurring.price_cents
                    : base + (typeof o.price_difference === "number" ? o.price_difference : 0);
            const name = str(o.name).slice(0, 80);
            newVariant(
                ctx,
                product,
                name,
                freeVariantSlug(ctx, product.id, slugify(name)),
                fields(amount, o.is_pay_what_you_want === true),
                {
                    source: "gumroad",
                },
            );
        }
    }
    return product;
}

/** Applies an export. Run inside a transaction; running it again adds only what is new. */
export function importGumroad(ctx: Ctx, data: GumroadExport, who: string): GumroadReport {
    const r: GumroadReport = {
        products: tally(),
        variants: tally(),
        orders: tally(),
        licences: tally(),
        changes: [],
        skipped: [],
    };
    const touched = new Set<number>();
    const licenced = new Set(
        data.sales
            .filter((s) => str(s.license_key) !== "")
            .flatMap((s) => [str(s.product_id), str(s.product_permalink)]),
    );
    const byId = new Map<string, ProductRow>();
    for (const p of data.products) {
        const external = str(p.id) || `permalink:${permalinkOf(p)}`;
        const found = existing(ctx, "products", external);
        let product: ProductRow;
        if (found !== null) {
            r.products.existing++;
            product = ctx.db.get<ProductRow>("SELECT * FROM products WHERE id = $id", {
                id: found,
            }) as ProductRow;
        } else {
            product = addProduct(ctx, p, licenced.has(str(p.id)) || licenced.has(permalinkOf(p)));
            r.products.added++;
            r.variants.added +=
                ctx.db.get<{ n: number }>(
                    "SELECT COUNT(*) AS n FROM variants WHERE product_id = $p",
                    { p: product.id },
                )?.n ?? 0;
        }
        if (str(p.id)) byId.set(str(p.id), product);
        if (permalinkOf(p)) byId.set(permalinkOf(p), product);
    }
    for (const s of data.sales) {
        const id = str(s.id);
        if (id === "") continue;
        const price = typeof s.price === "number" ? s.price : 0;
        const chargeback =
            s.chargedback === true || (s.disputed === true && s.dispute_won !== true);
        const dispute =
            s.disputed === true || s.chargedback === true ? (chargeback ? "lost" : "won") : null;
        const key = str(s.license_key);
        const found = existing(ctx, "orders", id);
        if (found !== null) {
            r.orders.existing++;
            const changed = syncImportedOrder(ctx, found, {
                amountRefunded: s.refunded === true ? price : 0,
                fullyRefunded: s.refunded === true,
                disputeStatus: dispute,
            });
            if (changed.length > 0) {
                r.orders.updated++;
                r.changes.push(`sale ${id}: ${changed.join(", ")}`);
                touched.add(found);
            }
            const licence = ctx.db.get<{ id: number }>(
                "SELECT id FROM licences WHERE order_id = $o AND key = $k",
                { o: found, k: key },
            );
            if (licence) {
                const keyChanges = syncImportedLicence(ctx, licence.id, {
                    disabled: s.license_disabled === true,
                });
                if (keyChanges.length > 0) {
                    r.licences.updated++;
                    r.changes.push(`licence key of sale ${id}: ${keyChanges.join(", ")}`);
                    // Enabled at the source, but a refund or chargeback here still applies.
                    touched.add(found);
                }
            }
            continue;
        }
        const permalink = str(s.product_permalink).split("/").filter(Boolean).pop() ?? "";
        const product = byId.get(str(s.product_id)) ?? byId.get(permalink);
        if (product === undefined) {
            r.skipped.push(
                `sale ${id}: its product ${str(s.product_name) || "?"} was not imported`,
            );
            continue;
        }
        const wanted =
            typeof s.variants === "object" && s.variants !== null
                ? Object.values(s.variants as Obj).map(String)
                : str(s.variants)
                      .replace(/^\(|\)$/g, "")
                      .split(/,\s*/);
        const variant =
            ctx.db.get<{ id: number }>(
                "SELECT id FROM variants WHERE product_id = $p AND name IN (SELECT value FROM json_each($names)) ORDER BY id",
                {
                    p: product.id,
                    names: JSON.stringify(wanted),
                },
            ) ??
            ctx.db.get<{ id: number }>(
                "SELECT id FROM variants WHERE product_id = $p ORDER BY id",
                { p: product.id },
            );
        const address = normalizeEmail(str(s.email || s.purchase_email));
        const customer = address ? customerId(ctx, address, str(s.full_name) || null) : null;
        const created = time(s.created_at) ?? ctx.now();
        const order = ctx.db.run(
            `INSERT INTO orders (ref, customer_id, product_id, variant_id, status, currency, amount_subtotal, amount_total,
                 fully_refunded, amount_refunded, dispute_status, livemode, source, external_id, created_at, paid_at, fulfilled_at)
             VALUES ($ref, $c, $p, $v, 'paid', $cur, $price, $price, $full, $refunded, $dispute, 1, 'gumroad', $ext, $at, $at, $at)`,
            {
                ref: newRef(),
                c: customer,
                p: product.id,
                v: variant?.id ?? null,
                cur: str(s.currency).toLowerCase() || "usd",
                price,
                full: s.refunded === true ? 1 : 0,
                refunded: s.refunded === true ? price : 0,
                dispute,
                ext: id,
                at: created,
            },
        ).id;
        r.orders.added++;
        touched.add(order);
        if (key === "") continue;
        if (ctx.db.get("SELECT 1 FROM licences WHERE key = $k", { k: key })) {
            r.licences.existing++;
            continue;
        }
        const disabled = s.license_disabled === true;
        ctx.db.run(
            `INSERT INTO licences (key, order_id, product_id, variant_id, customer_id, disabled, disabled_reason, uses,
                 source, external_id, created_at)
             VALUES ($key, $o, $p, $v, $c, $d, $reason, $uses, 'gumroad', $ext, $at)`,
            {
                key,
                o: order,
                p: product.id,
                v: variant?.id ?? null,
                c: customer,
                d: disabled ? 1 : 0,
                reason: disabled ? "seller" : null,
                uses: typeof s.license_uses === "number" ? s.license_uses : 0,
                ext: str(s.license_id) || id,
                at: created,
            },
        );
        r.licences.added++;
    }
    // A refund or lost chargeback at the source revokes keys here, as one through Stripe would.
    for (const order of touched) reconcileLicences(ctx, order, who);
    audit(ctx, who, "import.gumroad", "", {
        changes: r.changes.length,
        products: r.products.added,
        orders: r.orders.added,
        licences: r.licences.added,
    });
    return r;
}
