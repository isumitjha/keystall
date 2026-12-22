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
    stripHtml,
    syncImportedLicence,
    syncImportedOrder,
    type Tally,
    tally,
    time,
} from "./http.ts";

// Imports a Lemon Squeezy store through its API (docs.lemonsqueezy.com/api): products,
// variants, customers, orders, licence keys and their activations. Keys keep their exact text,
// their activation limits and activations, and the Lemon Squeezy IDs the licence endpoints
// return, so apps already in customers' hands keep validating.

const ORIGIN = "https://api.lemonsqueezy.com";

export interface LsResource {
    type: string;
    id: string;
    attributes: Record<string, unknown>;
}

export interface LsExport {
    store: LsResource | null;
    products: LsResource[];
    variants: LsResource[];
    customers: LsResource[];
    orders: LsResource[];
    licenseKeys: LsResource[];
    instances: LsResource[];
}

export function lemonSqueezyKey(env: Record<string, string | undefined>): string {
    const key = secret(env, "LEMONSQUEEZY_API_KEY");
    if (!key)
        throw new ImportError(
            "set LEMONSQUEEZY_API_KEY (or LEMONSQUEEZY_API_KEY_FILE) to a Lemon Squeezy API key",
        );
    return key;
}

async function all(
    fetchFn: FetchLike,
    key: string,
    path: string,
    filter: Record<string, string>,
    log: (line: string) => void,
): Promise<LsResource[]> {
    const out: LsResource[] = [];
    for (let page = 1; page <= 5000; page++) {
        const body = (await getJson(
            fetchFn,
            ORIGIN,
            path,
            { ...filter, "page[number]": String(page), "page[size]": "100" },
            {
                accept: "application/vnd.api+json",
                "content-type": "application/vnd.api+json",
                authorization: `Bearer ${key}`,
            },
        )) as { data?: unknown; meta?: { page?: { lastPage?: unknown } } };
        const data = Array.isArray(body.data) ? (body.data as LsResource[]) : [];
        out.push(
            ...data.filter(
                (r) => r && typeof r.id === "string" && typeof r.attributes === "object",
            ),
        );
        const last = Number(body.meta?.page?.lastPage ?? page);
        if (data.length === 0 || page >= last) break;
    }
    log(`${path}: ${out.length}`);
    return out;
}

/** Reads everything the import needs. Read-only: every request is a GET to api.lemonsqueezy.com. */
export async function fetchLemonSqueezy(
    key: string,
    o: { fetch?: FetchLike; log?: (line: string) => void; store?: string } = {},
): Promise<LsExport> {
    const f = o.fetch ?? fetch;
    const log = o.log ?? (() => {});
    const stores = await all(f, key, "/v1/stores", {}, log);
    const store = o.store
        ? stores.find((s) => s.id === o.store)
        : stores.length === 1
          ? stores[0]
          : undefined;
    if (store === undefined) {
        throw new ImportError(
            stores.length === 0
                ? "this API key sees no store"
                : `choose a store with --store: ${stores.map((s) => `${s.id} (${String(s.attributes.name)})`).join(", ")}`,
        );
    }
    const byStore = { "filter[store_id]": store.id };
    const products = await all(f, key, "/v1/products", byStore, log);
    const productIds = new Set(products.map((p) => p.id));
    const variants = (await all(f, key, "/v1/variants", {}, log)).filter((v) =>
        productIds.has(String(v.attributes.product_id)),
    );
    const customers = await all(f, key, "/v1/customers", byStore, log);
    const orders = await all(f, key, "/v1/orders", byStore, log);
    const licenseKeys = await all(f, key, "/v1/license-keys", byStore, log);
    const keyIds = new Set(licenseKeys.map((k) => k.id));
    const instances = (await all(f, key, "/v1/license-key-instances", {}, log)).filter((i) =>
        keyIds.has(String(i.attributes.license_key_id)),
    );
    return { store, products, variants, customers, orders, licenseKeys, instances };
}

export interface LsReport {
    products: Tally;
    variants: Tally;
    customers: Tally;
    orders: Tally;
    licences: Tally;
    activations: Tally;
    /** What a repeated import changed in records it brought in before. */
    changes: string[];
    skipped: string[];
}

const LENGTH_DAYS: Record<string, number> = { days: 1, weeks: 7, months: 30, years: 365 };
const num = (v: unknown) =>
    typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : null;
const text = (v: unknown) => (typeof v === "string" ? v : "");

function existing(ctx: Ctx, table: string, id: string): number | null {
    return (
        ctx.db.get<{ id: number }>(
            `SELECT id FROM ${table} WHERE source = 'lemonsqueezy' AND external_id = $e`,
            { e: id },
        )?.id ?? null
    );
}

/** Applies an export. Run inside a transaction; running it again adds only what is new. */
export function importLemonSqueezy(ctx: Ctx, data: LsExport, who: string): LsReport {
    const r: LsReport = {
        products: tally(),
        variants: tally(),
        customers: tally(),
        orders: tally(),
        licences: tally(),
        activations: tally(),
        changes: [],
        skipped: [],
    };
    const touched = new Set<number>();
    if (data.store && ctx.db.meta("ls_store_id") === null)
        ctx.db.setMeta("ls_store_id", data.store.id);
    const currency = text(data.store?.attributes.currency).toLowerCase() || "usd";
    const withKeys = new Set(
        data.variants
            .filter((v) => v.attributes.has_license_keys === true)
            .map((v) => String(v.attributes.product_id)),
    );
    const products = new Map<string, ProductRow>();
    for (const p of data.products) {
        const found = existing(ctx, "products", p.id);
        if (found !== null) {
            r.products.existing++;
            products.set(
                p.id,
                ctx.db.get<ProductRow>("SELECT * FROM products WHERE id = $id", {
                    id: found,
                }) as ProductRow,
            );
            continue;
        }
        const name = text(p.attributes.name).slice(0, 120) || `Product ${p.id}`;
        let slug = slugify(text(p.attributes.slug) || name);
        for (let i = 2; ctx.db.get("SELECT 1 FROM products WHERE slug = $s", { s: slug }); i++)
            slug = `${slugify(name).slice(0, 36)}-${i}`;
        products.set(
            p.id,
            newProduct(ctx, {
                slug,
                name,
                description: stripHtml(text(p.attributes.description)).slice(0, 10_000),
                status: p.attributes.status === "published" ? "published" : "draft",
                licenceKeys: withKeys.has(p.id),
                // New keys look like the ones customers already have.
                keyFormat: "uuid",
                source: "lemonsqueezy",
                externalId: p.id,
                lsProductId: Number(p.id),
            }),
        );
        r.products.added++;
    }
    const variants = new Map<string, number>();
    for (const v of data.variants) {
        const found = existing(ctx, "variants", v.id);
        if (found !== null) {
            r.variants.existing++;
            variants.set(v.id, found);
            continue;
        }
        const product = products.get(String(v.attributes.product_id));
        if (product === undefined) {
            r.skipped.push(`variant ${v.id}: its product was not imported`);
            continue;
        }
        const a = v.attributes;
        const pwyw = a.pay_what_you_want === true;
        const min = num(a.min_price) ?? 0;
        const unlimitedLength = a.is_license_length_unlimited !== false;
        const name = text(a.name).slice(0, 80) || "Default";
        const row = newVariant(
            ctx,
            product,
            name,
            freeVariantSlug(ctx, product.id, slugify(name)),
            {
                priceType: pwyw ? "pwyw" : "fixed",
                currency,
                amount: pwyw
                    ? Math.max(min, num(a.suggested_price) ?? 0, num(a.price) ?? 0)
                    : (num(a.price) ?? 0),
                minAmount: pwyw ? min : 0,
                interval: a.is_subscription === true ? text(a.interval) || "month" : null,
                intervalCount: num(a.interval_count) ?? 1,
                activationLimit:
                    a.is_license_limit_unlimited === true
                        ? null
                        : num(a.license_activation_limit) || null,
                licenceDays: unlimitedLength
                    ? null
                    : (num(a.license_length_value) ?? 1) *
                      (LENGTH_DAYS[text(a.license_length_unit)] ?? 365),
                downloadLimit: null,
            },
            {
                source: "lemonsqueezy",
                externalId: v.id,
                lsVariantId: Number(v.id),
                archived: !["published", "pending"].includes(text(a.status)),
            },
        );
        variants.set(v.id, row.id);
        r.variants.added++;
    }
    for (const c of data.customers) {
        const address = normalizeEmail(text(c.attributes.email));
        if (address === null) continue;
        const before = ctx.db.get("SELECT 1 FROM customers WHERE email = $e", { e: address });
        const id = customerId(ctx, address, text(c.attributes.name) || null);
        ctx.db.run(
            "UPDATE customers SET ls_customer_id = COALESCE(ls_customer_id, $l) WHERE id = $id",
            {
                l: Number(c.id),
                id,
            },
        );
        if (before) r.customers.existing++;
        else r.customers.added++;
    }
    const orders = new Map<
        string,
        { id: number; product: number | null; variant: number | null; customer: number | null }
    >();
    for (const o of data.orders) {
        const a = o.attributes;
        const item = (a.first_order_item ?? {}) as Record<string, unknown>;
        const product = products.get(String(item.product_id ?? "")) ?? null;
        const variant = variants.get(String(item.variant_id ?? "")) ?? null;
        const address = normalizeEmail(text(a.user_email));
        const customer = address ? customerId(ctx, address, text(a.user_name) || null) : null;
        const found = existing(ctx, "orders", o.id);
        const status = text(a.status);
        const total = num(a.total) ?? 0;
        const refunded = status === "refunded" || a.refunded === true;
        const refundedAmount = num(a.refunded_amount) ?? (refunded ? total : 0);
        if (found !== null) {
            r.orders.existing++;
            orders.set(o.id, { id: found, product: product?.id ?? null, variant, customer });
            const changed = syncImportedOrder(ctx, found, {
                amountRefunded: refundedAmount,
                fullyRefunded: refunded,
            });
            if (changed.length > 0) {
                r.orders.updated++;
                r.changes.push(`order ${o.id}: ${changed.join(", ")}`);
                touched.add(found);
            }
            continue;
        }
        const created = time(a.created_at) ?? ctx.now();
        const id = ctx.db.run(
            `INSERT INTO orders (ref, customer_id, product_id, variant_id, status, currency, amount_subtotal,
                 amount_discount, amount_tax, amount_total, amount_refunded, fully_refunded, livemode, source,
                 external_id, ls_order_id, ls_order_item_id, created_at, paid_at, fulfilled_at)
             VALUES ($ref, $c, $p, $v, $status, $cur, $sub, $disc, $tax, $total, $refunded, $full, $live,
                 'lemonsqueezy', $ext, $lso, $lsi, $at, $at, $at)`,
            {
                ref: newRef(),
                c: customer,
                p: product?.id ?? null,
                v: variant,
                status: ["paid", "refunded", "partial_refund"].includes(status) ? "paid" : "failed",
                cur: text(a.currency).toLowerCase() || currency,
                sub: num(a.subtotal) ?? total,
                disc: num(a.discount_total) ?? 0,
                tax: num(a.tax) ?? 0,
                total,
                refunded: refundedAmount,
                full: refunded ? 1 : 0,
                live: a.test_mode === true ? 0 : 1,
                ext: o.id,
                lso: Number(o.id),
                lsi: num(item.id),
                at: created,
            },
        ).id;
        orders.set(o.id, { id, product: product?.id ?? null, variant, customer });
        touched.add(id);
        r.orders.added++;
    }
    const keys = new Map<string, number>();
    for (const k of data.licenseKeys) {
        const a = k.attributes;
        const found = existing(ctx, "licences", k.id);
        const disabled = a.disabled === true || a.disabled === 1 || a.status === "disabled";
        let expires = time(a.expires_at);
        if (a.status === "expired" && expires === null) expires = time(a.updated_at) ?? ctx.now();
        if (found !== null) {
            r.licences.existing++;
            keys.set(k.id, found);
            const changed = syncImportedLicence(ctx, found, { disabled, expiresAt: expires });
            if (changed.length > 0) {
                r.licences.updated++;
                r.changes.push(`licence key ${k.id}: ${changed.join(", ")}`);
                // Enabled at the source, but a refund or chargeback here still applies.
                const order = orders.get(String(a.order_id ?? ""));
                if (order) touched.add(order.id);
            }
            continue;
        }
        const key = text(a.key);
        if (key === "" || ctx.db.get("SELECT 1 FROM licences WHERE key = $k", { k: key })) {
            r.skipped.push(
                `licence key ${k.id}: ${key === "" ? "no key" : "the same key exists already"}`,
            );
            continue;
        }
        const order = orders.get(String(a.order_id ?? ""));
        const address = normalizeEmail(text(a.user_email));
        const customer =
            order?.customer ??
            (address ? customerId(ctx, address, text(a.user_name) || null) : null);
        const id = ctx.db.run(
            `INSERT INTO licences (key, order_id, product_id, variant_id, customer_id, activation_limit, disabled,
                 disabled_reason, expires_at, source, external_id, ls_key_id, created_at)
             VALUES ($key, $o, $p, $v, $c, $limit, $d, $reason, $exp, 'lemonsqueezy', $ext, $ls, $at)`,
            {
                key,
                o: order?.id ?? null,
                p: order?.product ?? products.get(String(a.product_id ?? ""))?.id ?? null,
                v: order?.variant ?? null,
                c: customer,
                limit: num(a.activation_limit) || null,
                d: disabled ? 1 : 0,
                reason: disabled ? "seller" : null,
                exp: expires,
                ext: k.id,
                ls: Number(k.id),
                at: time(a.created_at) ?? ctx.now(),
            },
        ).id;
        keys.set(k.id, id);
        r.licences.added++;
    }
    for (const i of data.instances) {
        const licence = keys.get(String(i.attributes.license_key_id));
        const instanceId = text(i.attributes.identifier);
        if (licence === undefined || instanceId === "") {
            r.skipped.push(`activation ${i.id}: its key was not imported`);
            continue;
        }
        const added = ctx.db.run(
            "INSERT OR IGNORE INTO activations (licence_id, instance_id, name, created_at) VALUES ($l, $i, $n, $at)",
            {
                l: licence,
                i: instanceId,
                n: text(i.attributes.name).slice(0, 255),
                at: time(i.attributes.created_at) ?? ctx.now(),
            },
        );
        if (added.changes === 1) r.activations.added++;
        else r.activations.existing++;
    }
    // A full refund at the source revokes keys here, as a refund through Stripe would.
    for (const id of touched) reconcileLicences(ctx, id, who);
    audit(ctx, who, "import.lemonsqueezy", data.store?.id ?? "", {
        changes: r.changes.length,
        products: r.products.added,
        orders: r.orders.added,
        licences: r.licences.added,
        activations: r.activations.added,
    });
    return r;
}
