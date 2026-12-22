import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { badRequest, conflict, notFound } from "../errors.ts";
import { formatMoney, MAX_AMOUNT, validCurrency } from "../money.ts";
import { SLUG, slugify } from "../text.ts";
import { type Ctx, iso, isSeller, line, type P, text, type Viewer } from "./context.ts";

export interface ProductRow {
    id: number;
    slug: string;
    name: string;
    description: string;
    status: "draft" | "published" | "archived";
    licence_keys: number;
    key_format: string;
    source: string;
    external_id: string | null;
    ls_product_id: number | null;
    gumroad_id: string | null;
    gumroad_permalink: string | null;
    created_at: number;
}

export interface VariantRow {
    id: number;
    product_id: number;
    slug: string;
    name: string;
    price_type: "fixed" | "pwyw";
    amount: number;
    min_amount: number;
    currency: string;
    interval: "day" | "week" | "month" | "year" | null;
    interval_count: number;
    activation_limit: number | null;
    licence_days: number | null;
    download_limit: number | null;
    archived: number;
    ls_variant_id: number | null;
}

export interface FileRow {
    id: number;
    product_id: number;
    name: string;
    storage: "disk" | "s3";
    location: string;
    size: number | null;
    created_at: number;
}

export const DEFAULT_KEY_FORMAT = "XXXXX-XXXXX-XXXXX-XXXXX-XXXXX";

/**
 * "uuid", or a pattern where each X becomes one of 32 letters and digits (5 bits). At least 20
 * Xs, so a key has 100 or more random bits and can't be guessed.
 */
export function checkKeyFormat(format: string): string {
    if (format === "uuid") return format;
    if (!/^[A-Z0-9X-]{1,64}$/.test(format) || (format.match(/X/g) ?? []).length < 20) {
        throw badRequest(
            "keyFormat must be uuid, or capital letters, digits and hyphens with at least 20 X placeholders",
        );
    }
    return format;
}

export function productBySlug(ctx: Ctx, slug: unknown): ProductRow | null {
    return (
        ctx.db.get<ProductRow>("SELECT * FROM products WHERE slug = $s", { s: String(slug) }) ??
        null
    );
}

/** A product the viewer may see: published ones for everyone, all of them for sellers. */
export function visibleProduct(ctx: Ctx, v: Viewer, slug: unknown): ProductRow {
    const p = productBySlug(ctx, slug);
    if (p === null || (p.status !== "published" && !isSeller(v))) throw notFound("no such product");
    return p;
}

export function variantsOf(ctx: Ctx, productId: number, all: boolean): VariantRow[] {
    return ctx.db.all<VariantRow>(
        `SELECT * FROM variants WHERE product_id = $p ${all ? "" : "AND archived = 0"}
         ORDER BY sort, id`,
        { p: productId },
    );
}

export function variantOf(ctx: Ctx, product: ProductRow, slug: unknown): VariantRow {
    const v = ctx.db.get<VariantRow>("SELECT * FROM variants WHERE product_id = $p AND slug = $s", {
        p: product.id,
        s: String(slug),
    });
    if (v === undefined) throw notFound("no such variant");
    return v;
}

export function priceLabel(v: VariantRow): string {
    const every =
        v.interval === null
            ? ""
            : v.interval_count === 1
              ? ` a ${v.interval}`
              : ` every ${v.interval_count} ${v.interval}s`;
    if (v.price_type === "pwyw") return `${formatMoney(v.min_amount, v.currency)} or more${every}`;
    return `${formatMoney(v.amount, v.currency)}${every}`;
}

export function variantJson(v: VariantRow) {
    return {
        slug: v.slug,
        name: v.name,
        priceType: v.price_type,
        amount: v.amount,
        minAmount: v.min_amount,
        currency: v.currency,
        interval: v.interval,
        intervalCount: v.interval_count,
        priceLabel: priceLabel(v),
        activationLimit: v.activation_limit,
        licenceDays: v.licence_days,
        downloadLimit: v.download_limit,
        archived: v.archived === 1,
    };
}

export function productJson(ctx: Ctx, p: ProductRow, seller: boolean) {
    const files = ctx.db.all<{ name: string }>(
        "SELECT name FROM files WHERE product_id = $p ORDER BY id",
        { p: p.id },
    );
    return {
        slug: p.slug,
        name: p.name,
        description: p.description,
        status: p.status,
        url: `${ctx.baseUrl}/p/${p.slug}`,
        licenceKeys: p.licence_keys === 1,
        files: files.map((f) => f.name),
        variants: variantsOf(ctx, p.id, seller).map(variantJson),
        ...(seller
            ? {
                  keyFormat: p.key_format,
                  source: p.source,
                  importedIds: {
                      lemonSqueezy: p.ls_product_id,
                      gumroad: p.gumroad_id,
                      gumroadPermalink: p.gumroad_permalink,
                  },
                  createdAt: iso(p.created_at),
              }
            : {}),
    };
}

export function listProducts(ctx: Ctx, v: Viewer, p: P) {
    const seller = isSeller(v);
    const status = seller ? ((p.status as string | undefined) ?? null) : "published";
    const rows = ctx.db.all<ProductRow>(
        `SELECT * FROM products WHERE ($s IS NULL OR status = $s) ORDER BY created_at, id`,
        { s: status },
    );
    return { products: rows.map((r) => productJson(ctx, r, seller)) };
}

export function getProduct(ctx: Ctx, v: Viewer, p: P) {
    return { product: productJson(ctx, visibleProduct(ctx, v, p.product), isSeller(v)) };
}

function freeSlug(ctx: Ctx, wanted: string, table: "products", taken?: (s: string) => boolean) {
    const exists =
        taken ??
        ((s: string) => ctx.db.get(`SELECT 1 FROM ${table} WHERE slug = $s`, { s }) !== undefined);
    let slug = wanted;
    for (let i = 2; exists(slug); i++) slug = `${wanted.slice(0, 36)}-${i}`;
    return slug;
}

export function newProduct(
    ctx: Ctx,
    o: {
        slug?: string;
        name: string;
        description?: string;
        status?: string;
        licenceKeys?: boolean;
        keyFormat?: string;
        source?: string;
        externalId?: string;
        lsProductId?: number;
        gumroadId?: string;
        gumroadPermalink?: string;
    },
): ProductRow {
    const now = ctx.now();
    const slug = o.slug ?? freeSlug(ctx, slugify(o.name), "products");
    const { id } = ctx.db.run(
        `INSERT INTO products (slug, name, description, status, licence_keys, key_format, source,
             external_id, ls_product_id, gumroad_id, gumroad_permalink, created_at, updated_at)
         VALUES ($slug, $name, $d, $status, $lk, $kf, $src, $ext, $ls, $gid, $gperm, $now, $now)`,
        {
            slug,
            name: o.name,
            d: o.description ?? "",
            status: o.status ?? "draft",
            lk: o.licenceKeys ? 1 : 0,
            kf: o.keyFormat ?? DEFAULT_KEY_FORMAT,
            src: o.source ?? "keystall",
            ext: o.externalId ?? null,
            ls: o.lsProductId ?? null,
            gid: o.gumroadId ?? null,
            gperm: o.gumroadPermalink ?? null,
            now,
        },
    );
    return ctx.db.get<ProductRow>("SELECT * FROM products WHERE id = $id", { id }) as ProductRow;
}

export function createProduct(ctx: Ctx, _v: Viewer, p: P) {
    const name = line(p.name, "name", 1, 120);
    let slug: string | undefined;
    if (p.slug !== undefined) {
        slug = String(p.slug);
        if (!SLUG.test(slug))
            throw badRequest("slug must be lower-case letters, digits and hyphens");
        if (productBySlug(ctx, slug)) throw conflict(`a product called ${slug} exists already`);
    }
    const row = newProduct(ctx, {
        ...(slug ? { slug } : {}),
        name,
        description: text(p.description, "description", 10_000),
        status: (p.status as string | undefined) ?? "draft",
        licenceKeys: p.licenceKeys === true,
        keyFormat: checkKeyFormat((p.keyFormat as string | undefined) ?? DEFAULT_KEY_FORMAT),
    });
    return { product: productJson(ctx, row, true) };
}

export function updateProduct(ctx: Ctx, v: Viewer, p: P) {
    const row = visibleProduct(ctx, v, p.product);
    const set = {
        name: p.name === undefined ? row.name : line(p.name, "name", 1, 120),
        description:
            p.description === undefined
                ? row.description
                : text(p.description, "description", 10_000),
        status: (p.status as string | undefined) ?? row.status,
        lk: p.licenceKeys === undefined ? row.licence_keys : p.licenceKeys ? 1 : 0,
        kf: p.keyFormat === undefined ? row.key_format : checkKeyFormat(String(p.keyFormat)),
    };
    ctx.db.run(
        `UPDATE products SET name = $name, description = $description, status = $status,
             licence_keys = $lk, key_format = $kf, updated_at = $now WHERE id = $id`,
        { ...set, now: ctx.now(), id: row.id },
    );
    return getProduct(ctx, v, { product: row.slug });
}

const INTERVAL_MAX = { day: 1095, week: 156, month: 36, year: 3 } as const;

function variantFields(p: P, current: VariantRow | null) {
    const priceType = (p.priceType as string | undefined) ?? current?.price_type ?? "fixed";
    const currency = String(p.currency ?? current?.currency ?? "usd").toLowerCase();
    if (!validCurrency(currency))
        throw badRequest("currency must be a three-letter code Stripe supports");
    const amount = (p.amount as number | undefined) ?? current?.amount ?? 0;
    const minAmount = (p.minAmount as number | undefined) ?? current?.min_amount ?? 0;
    if (amount > MAX_AMOUNT || minAmount > MAX_AMOUNT) throw badRequest("amount is too large");
    if (priceType === "pwyw" && amount < minAmount)
        throw badRequest("the suggested amount must be at least minAmount");
    const interval =
        p.interval === undefined ? (current?.interval ?? null) : (p.interval as string) || null;
    const intervalCount = (p.intervalCount as number | undefined) ?? current?.interval_count ?? 1;
    if (interval !== null && intervalCount > INTERVAL_MAX[interval as keyof typeof INTERVAL_MAX]) {
        throw badRequest("a subscription can bill at most every three years");
    }
    const nullable = (key: string, col: keyof VariantRow) => {
        const value = p[key];
        if (value === undefined) return (current?.[col] as number | null | undefined) ?? null;
        return value === 0 ? null : (value as number);
    };
    return {
        priceType,
        currency,
        amount,
        minAmount: priceType === "pwyw" ? minAmount : 0,
        interval,
        intervalCount,
        activationLimit: nullable("activationLimit", "activation_limit"),
        licenceDays: nullable("licenceDays", "licence_days"),
        downloadLimit: nullable("downloadLimit", "download_limit"),
    };
}

export function newVariant(
    ctx: Ctx,
    product: ProductRow,
    name: string,
    slug: string,
    f: ReturnType<typeof variantFields>,
    extra: { source?: string; externalId?: string; lsVariantId?: number; archived?: boolean } = {},
): VariantRow {
    const sort =
        ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM variants WHERE product_id = $p", {
            p: product.id,
        })?.n ?? 0;
    const { id } = ctx.db.run(
        `INSERT INTO variants (product_id, slug, name, price_type, amount, min_amount, currency,
             interval, interval_count, activation_limit, licence_days, download_limit, archived,
             sort, source, external_id, ls_variant_id, created_at)
         VALUES ($p, $slug, $name, $pt, $amount, $min, $cur, $int, $ic, $al, $ld, $dl, $arch,
             $sort, $src, $ext, $ls, $now)`,
        {
            p: product.id,
            slug,
            name,
            pt: f.priceType,
            amount: f.amount,
            min: f.minAmount,
            cur: f.currency,
            int: f.interval,
            ic: f.intervalCount,
            al: f.activationLimit,
            ld: f.licenceDays,
            dl: f.downloadLimit,
            arch: extra.archived ? 1 : 0,
            sort,
            src: extra.source ?? "keystall",
            ext: extra.externalId ?? null,
            ls: extra.lsVariantId ?? null,
            now: ctx.now(),
        },
    );
    return ctx.db.get<VariantRow>("SELECT * FROM variants WHERE id = $id", { id }) as VariantRow;
}

export function freeVariantSlug(ctx: Ctx, productId: number, wanted: string): string {
    let slug = wanted;
    for (let i = 2; ; i++) {
        const taken = ctx.db.get("SELECT 1 FROM variants WHERE product_id = $p AND slug = $s", {
            p: productId,
            s: slug,
        });
        if (taken === undefined) return slug;
        slug = `${wanted.slice(0, 36)}-${i}`;
    }
}

export { variantFields };

export function createVariant(ctx: Ctx, v: Viewer, p: P) {
    const product = visibleProduct(ctx, v, p.product);
    const name = line(p.name, "name", 1, 80);
    let slug: string;
    if (p.slug !== undefined) {
        slug = String(p.slug);
        if (!SLUG.test(slug))
            throw badRequest("slug must be lower-case letters, digits and hyphens");
        if (
            ctx.db.get("SELECT 1 FROM variants WHERE product_id = $p AND slug = $s", {
                p: product.id,
                s: slug,
            })
        )
            throw conflict(`${product.slug} already has a variant called ${slug}`);
    } else slug = freeVariantSlug(ctx, product.id, slugify(name));
    const row = newVariant(ctx, product, name, slug, variantFields(p, null));
    return { variant: variantJson(row) };
}

export function updateVariant(ctx: Ctx, v: Viewer, p: P) {
    const product = visibleProduct(ctx, v, p.product);
    const row = variantOf(ctx, product, p.variant);
    const f = variantFields(p, row);
    ctx.db.run(
        `UPDATE variants SET name = $name, price_type = $pt, amount = $amount, min_amount = $min,
             currency = $cur, interval = $int, interval_count = $ic, activation_limit = $al,
             licence_days = $ld, download_limit = $dl, archived = $arch WHERE id = $id`,
        {
            name: p.name === undefined ? row.name : line(p.name, "name", 1, 80),
            pt: f.priceType,
            amount: f.amount,
            min: f.minAmount,
            cur: f.currency,
            int: f.interval,
            ic: f.intervalCount,
            al: f.activationLimit,
            ld: f.licenceDays,
            dl: f.downloadLimit,
            arch: p.archived === undefined ? row.archived : p.archived ? 1 : 0,
            id: row.id,
        },
    );
    return { variant: variantJson(variantOf(ctx, product, row.slug)) };
}

// --- files ---------------------------------------------------------------------------------

/**
 * The real path of a file inside the files directory. Refuses anything outside it, symbolic
 * links anywhere below it, and anything that isn't a regular file.
 */
export function diskPath(filesDir: string, location: string): string {
    const root = realpathSync(filesDir);
    const wanted = resolve(root, location);
    if (!wanted.startsWith(root + sep))
        throw badRequest("the file must be inside the files directory");
    let real: string;
    try {
        real = realpathSync(wanted);
    } catch {
        throw badRequest("no such file in the files directory");
    }
    if (real !== join(root, relative(root, wanted)) || lstatSync(real).isSymbolicLink())
        throw badRequest("symbolic links are not served");
    if (!lstatSync(real).isFile()) throw badRequest("not a regular file");
    return real;
}

function fileJson(f: FileRow) {
    return {
        id: f.id,
        name: f.name,
        storage: f.storage,
        location: f.location,
        size: f.size,
        createdAt: iso(f.created_at),
    };
}

export function listFiles(ctx: Ctx, v: Viewer, p: P) {
    const product = visibleProduct(ctx, v, p.product);
    const rows = ctx.db.all<FileRow>("SELECT * FROM files WHERE product_id = $p ORDER BY id", {
        p: product.id,
    });
    return { files: rows.map(fileJson) };
}

export function addFile(ctx: Ctx, v: Viewer, p: P) {
    const product = visibleProduct(ctx, v, p.product);
    const storage = String(p.storage ?? "disk");
    const location = String(p.location ?? "");
    let size: number | null = null;
    if (storage === "disk") {
        size = lstatSync(diskPath(ctx.shop.filesDir, location)).size;
    } else {
        if (ctx.shop.s3 === null)
            throw badRequest("S3 storage is not configured (KEYSTALL_S3_BUCKET)");
        // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
        if (!/^[^/\u0000-\u001f][^\u0000-\u001f]{0,1023}$/.test(location))
            throw badRequest("location must be an object key in the bucket");
    }
    const name = line(p.name ?? location.split("/").pop(), "name", 1, 200);
    const { id } = ctx.db.run(
        "INSERT INTO files (product_id, name, storage, location, size, created_at) VALUES ($p, $n, $s, $l, $size, $now)",
        { p: product.id, n: name, s: storage, l: location, size, now: ctx.now() },
    );
    return {
        file: fileJson(
            ctx.db.get<FileRow>("SELECT * FROM files WHERE id = $id", { id }) as FileRow,
        ),
    };
}

export function removeFile(ctx: Ctx, v: Viewer, p: P) {
    const product = visibleProduct(ctx, v, p.product);
    const r = ctx.db.run("DELETE FROM files WHERE id = $id AND product_id = $p", {
        id: Number(p.file),
        p: product.id,
    });
    if (r.changes === 0) throw notFound("no such file");
    return { removed: Number(p.file) };
}

// --- discount codes ------------------------------------------------------------------------

export interface DiscountRow {
    id: number;
    code: string;
    kind: "percent" | "amount";
    value: number;
    currency: string | null;
    product_id: number | null;
    max_redemptions: number | null;
    expires_at: number | null;
    active: number;
}

/** How long a Checkout Session stays open; its order holds a discount code until then. */
export const CHECKOUT_OPEN_MS = 3_600_000;

/**
 * Orders that used a code: paid ones, and checkouts still open (they may yet be paid). An
 * unpaid checkout stops counting when its session expires, even if Stripe's event is lost.
 */
export function redemptions(ctx: Ctx, discountId: number): number {
    return (
        ctx.db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM orders WHERE discount_id = $d
             AND (status = 'paid' OR (status = 'pending' AND created_at > $open))`,
            { d: discountId, open: ctx.now() - CHECKOUT_OPEN_MS },
        )?.n ?? 0
    );
}

function discountJson(ctx: Ctx, d: DiscountRow) {
    const product =
        d.product_id === null
            ? null
            : (ctx.db.get<{ slug: string }>("SELECT slug FROM products WHERE id = $id", {
                  id: d.product_id,
              })?.slug ?? null);
    return {
        code: d.code,
        kind: d.kind,
        value: d.value,
        currency: d.currency,
        product,
        maxRedemptions: d.max_redemptions,
        redemptions: redemptions(ctx, d.id),
        expiresAt: iso(d.expires_at),
        active: d.active === 1,
    };
}

export function listDiscounts(ctx: Ctx, _v: Viewer, _p: P) {
    const rows = ctx.db.all<DiscountRow>("SELECT * FROM discounts ORDER BY id DESC");
    return { discounts: rows.map((d) => discountJson(ctx, d)) };
}

export function createDiscount(ctx: Ctx, v: Viewer, p: P) {
    const code = String(p.code ?? "");
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(code))
        throw badRequest("code must be 3 to 40 letters, digits, hyphens or underscores");
    if (ctx.db.get("SELECT 1 FROM discounts WHERE code = $c", { c: code }))
        throw conflict(`the code ${code} exists already`);
    const kind = String(p.kind ?? "percent");
    const value = Number(p.value);
    if (kind === "percent" && !(value >= 1 && value <= 100))
        throw badRequest("a percent discount must be from 1 to 100");
    const currency = kind === "amount" ? String(p.currency ?? "usd").toLowerCase() : null;
    if (currency !== null && !validCurrency(currency)) throw badRequest("currency is not valid");
    const product = p.product === undefined ? null : visibleProduct(ctx, v, p.product);
    let expires: number | null = null;
    if (p.expiresAt !== undefined) {
        expires = Date.parse(String(p.expiresAt));
        if (Number.isNaN(expires)) throw badRequest("expiresAt must be a date such as 2027-03-31");
    }
    ctx.db.run(
        `INSERT INTO discounts (code, kind, value, currency, product_id, max_redemptions,
             expires_at, created_at)
         VALUES ($c, $k, $v, $cur, $p, $max, $exp, $now)`,
        {
            c: code,
            k: kind,
            v: value,
            cur: currency,
            p: product?.id ?? null,
            max: (p.maxRedemptions as number | undefined) ?? null,
            exp: expires,
            now: ctx.now(),
        },
    );
    const row = ctx.db.get<DiscountRow>("SELECT * FROM discounts WHERE code = $c", { c: code });
    return { discount: discountJson(ctx, row as DiscountRow) };
}

export function updateDiscount(ctx: Ctx, _v: Viewer, p: P) {
    const row = ctx.db.get<DiscountRow>("SELECT * FROM discounts WHERE code = $c", {
        c: String(p.code),
    });
    if (row === undefined) throw notFound("no such discount code");
    if (p.active !== undefined)
        ctx.db.run("UPDATE discounts SET active = $a WHERE id = $id", {
            a: p.active ? 1 : 0,
            id: row.id,
        });
    return {
        discount: discountJson(
            ctx,
            ctx.db.get<DiscountRow>("SELECT * FROM discounts WHERE id = $id", {
                id: row.id,
            }) as DiscountRow,
        ),
    };
}
