import { ApiError, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import { presignGet } from "../s3.ts";
import { diskPath, type FileRow } from "./catalog.ts";
import { audit, type Ctx } from "./context.ts";
import { orderRevoked, type OrderAccess as Revocable } from "./licences.ts";

// Downloads: links signed with the server's key, valid until a time, for one file of one
// order. The order must still be paid (not refunded or under a chargeback) and within its
// download limit when the link is used, so a refund also ends every link already sent.

export function downloadLink(ctx: Ctx, ref: string, fileId: number, expiresMs: number): string {
    const e = Math.floor(expiresMs / 1000);
    const s = ctx.auth.sign("download", `${ref}\u0000${fileId}\u0000${e}`);
    return `${ctx.baseUrl}/d/${ref}/${fileId}?e=${e}&s=${s}`;
}

export function downloadLinks(
    ctx: Ctx,
    order: { ref: string; product_id: number | null },
    hours: number,
) {
    const files = ctx.db.all<FileRow>("SELECT * FROM files WHERE product_id = $p ORDER BY id", {
        p: order.product_id ?? -1,
    });
    const until = ctx.now() + hours * 3_600_000;
    return files.map((f) => ({
        name: f.name,
        size: f.size,
        url: downloadLink(ctx, order.ref, f.id, until),
    }));
}

export type Download =
    | { kind: "disk"; path: string; name: string; size: number | null }
    | { kind: "redirect"; url: string };

interface OrderAccess extends Revocable {
    id: number;
    ref: string;
    status: string;
    product_id: number | null;
    downloads: number;
    download_limit: number | null;
}

export function authorizeDownload(
    ctx: Ctx,
    ip: string,
    ref: string,
    fileId: string,
    e: string | null,
    s: string | null,
): Download {
    ctx.limiter.take("downloadIp", ipKey(ip));
    if (!/^\d{1,15}$/.test(fileId) || !/^\d{1,12}$/.test(e ?? "") || ref.length > 100)
        throw new ApiError(403, "this download link is not valid");
    if (!ctx.auth.checkSigned("download", `${ref}\u0000${fileId}\u0000${e}`, s))
        throw new ApiError(403, "this download link is not valid");
    if (Number(e) * 1000 <= ctx.now())
        throw new ApiError(
            410,
            "this download link has expired; get a new one from your account page",
        );
    const order = ctx.db.get<OrderAccess>(
        `SELECT o.id, o.ref, o.status, o.product_id, o.fully_refunded, o.dispute_status, o.source,
                o.livemode, o.downloads, v.download_limit
         FROM orders o LEFT JOIN variants v ON v.id = o.variant_id WHERE o.ref = $ref`,
        { ref },
    );
    if (order === undefined || order.status !== "paid" || orderRevoked(ctx, order))
        throw new ApiError(403, "this order no longer gives access to downloads");
    const file = ctx.db.get<FileRow>("SELECT * FROM files WHERE id = $id AND product_id = $p", {
        id: Number(fileId),
        p: order.product_id ?? -1,
    });
    if (file === undefined) throw notFound("no such file");
    let target: Download;
    if (file.storage === "disk") {
        const path = diskPath(ctx.shop.filesDir, file.location);
        target = { kind: "disk", path, name: file.name, size: file.size };
    } else {
        if (ctx.shop.s3 === null) throw new ApiError(503, "S3 storage is not configured");
        const url = presignGet(ctx.shop.s3, file.location, {
            now: ctx.now(),
            expiresSeconds: 300,
            filename: file.name,
        });
        target = { kind: "redirect", url };
    }
    // Counted last, in one statement, so a failed request never uses up a download.
    const counted = ctx.db.run(
        `UPDATE orders SET downloads = downloads + 1
         WHERE id = $id AND ($limit IS NULL OR downloads < $limit)`,
        { id: order.id, limit: order.download_limit },
    );
    if (counted.changes === 0)
        throw new ApiError(403, `this order has used all ${order.download_limit} of its downloads`);
    audit(ctx, `ip:${ip}`, "download", order.ref, { file: file.name });
    return target;
}
