import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { downloadLink } from "../src/core/delivery.ts";
import { presignGet } from "../src/s3.ts";
import { BASE, buy, OPERATOR, world } from "./helpers.ts";

const get = (
    w: Awaited<ReturnType<typeof world>>,
    url: string,
    ip = "192.0.2.40",
    method = "GET",
) => w.app.web.handle(new Request(url.startsWith("http") ? url : `${BASE}${url}`, { method }), ip);

function receiptLink(w: Awaited<ReturnType<typeof world>>): string {
    const m = /(https:\/\/shop\.example\.com\/d\/\S+)/.exec(w.outbox()[0]?.body ?? "");
    if (!m) throw new Error("no download link in the receipt");
    return m[1] as string;
}

describe("downloads", () => {
    it("a signed link serves the file as an attachment", async () => {
        const w = await world();
        await buy(w);
        const res = await get(w, receiptLink(w));
        expect(res.status).toBe(200);
        expect(res.headers.get("content-disposition")).toContain('attachment; filename="app.zip"');
        expect(res.headers.get("content-type")).toBe("application/octet-stream");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.text()).toBe("ZIPDATA-app");
    });

    it("refuses tampered links: another file, another order, another expiry or no signature", async () => {
        const w = await world();
        const { ref } = await buy(w);
        const good = new URL(receiptLink(w));
        const e = good.searchParams.get("e") as string;
        const s = good.searchParams.get("s") as string;
        const ebook = w.app.db.get<{ id: number }>(
            "SELECT id FROM files WHERE name = 'book.pdf'",
        )?.id;
        const other = await buy(w, "personal", "other@example.org");
        for (const bad of [
            `/d/${ref}/${ebook}?e=${e}&s=${s}`,
            `/d/${other.ref}/1?e=${e}&s=${s}`,
            `/d/${ref}/1?e=${Number(e) + 3600}&s=${s}`,
            `/d/${ref}/1?e=${e}`,
            `/d/${ref}/1?e=${e}&s=${s.slice(0, -1)}${s.endsWith("A") ? "E" : "A"}`,
            `/d/${ref}/1?e=abc&s=${s}`,
        ]) {
            const res = await get(w, bad);
            expect(res.status, bad).toBe(403);
        }
        // A correctly signed link to a file of another product is still refused.
        const forged = downloadLink(w.app.ctx, ref, ebook as number, w.now.ms + 3_600_000);
        expect((await get(w, forged)).status).toBe(404);
        expect((await get(w, good.toString())).status).toBe(200);
    });

    it("links expire", async () => {
        const w = await world();
        await buy(w);
        const link = receiptLink(w);
        w.now.ms += 72 * 3_600_000 + 1000;
        const res = await get(w, link);
        expect(res.status).toBe(410);
        expect(await res.text()).toContain("expired");
    });

    it("an order can download only up to its limit, and HEAD requests don't count", async () => {
        const w = await world();
        const { ref } = await buy(w);
        const link = receiptLink(w);
        expect((await get(w, link, "192.0.2.40", "HEAD")).status).toBe(405);
        for (let i = 0; i < 3; i++) expect((await get(w, link, `192.0.2.${i}`)).status).toBe(200);
        // Sharing the link doesn't help: the limit belongs to the order.
        const res = await get(w, link, "198.51.100.99");
        expect(res.status).toBe(403);
        expect(await res.text()).toContain("used all 3");
        expect((await w.call(OPERATOR, "getOrder", { order: ref })).data.order.downloads).toBe(3);
    });

    it("downloads are rate limited per address", async () => {
        const w = await world();
        await w.call(OPERATOR, "updateVariant", {
            product: "app",
            variant: "personal",
            downloadLimit: 0,
        });
        await buy(w);
        const link = receiptLink(w);
        for (let i = 0; i < 60; i++) await get(w, link, "192.0.2.41");
        expect((await get(w, link, "192.0.2.41")).status).toBe(429);
        expect((await get(w, link, "192.0.2.42")).status).toBe(200);
    });

    it("only serves regular files inside the files directory", async () => {
        const w = await world();
        writeFileSync(join(w.files, "..", "outside.txt"), "secret");
        mkdirSync(join(w.files, "links"));
        symlinkSync(join(w.files, "..", "outside.txt"), join(w.files, "links", "evil.zip"));
        for (const location of [
            "../outside.txt",
            "/etc/passwd",
            "links/evil.zip",
            "links",
            "missing.zip",
        ]) {
            const r = await w.call(OPERATOR, "addFile", { product: "app", location });
            expect(r.status, location).toBe(400);
        }
        // A file swapped for a link after it was added is refused at download time.
        writeFileSync(join(w.files, "later.zip"), "fine");
        expect(
            (await w.call(OPERATOR, "addFile", { product: "app", location: "later.zip" })).status,
        ).toBe(201);
        await buy(w);
        const { rmSync } = await import("node:fs");
        rmSync(join(w.files, "later.zip"));
        symlinkSync(join(w.files, "..", "outside.txt"), join(w.files, "later.zip"));
        const link = /(https:\/\/shop\.example\.com\/d\/\S+\/3\?\S+)/.exec(
            w.outbox()[0]?.body ?? "",
        )?.[1] as string;
        const res = await get(w, link);
        expect(res.status).toBe(400);
        expect(await res.text()).not.toContain("secret");
    });

    it("S3 files redirect to a short-lived presigned URL", async () => {
        const s3 = {
            endpoint: "https://minio.example.net:9000",
            region: "us-east-1",
            bucket: "downloads",
            accessKeyId: "test-access",
            secretAccessKey: "test-secret",
            pathStyle: true,
        };
        const w = await world({ s3 });
        await w.call(OPERATOR, "addFile", {
            product: "ebook",
            storage: "s3",
            location: "books/Guide v2.pdf",
            name: "Guide.pdf",
        });
        const r = await w.call(OPERATOR, "createManualOrder", {
            product: "ebook",
            email: "reader@example.org",
        });
        expect(r.status).toBe(201);
        const link = /(https:\/\/shop\.example\.com\/d\/\S+\/3\?\S+)/.exec(
            w.outbox()[0]?.body ?? "",
        )?.[1] as string;
        const res = await get(w, link);
        expect(res.status).toBe(302);
        const to = new URL(res.headers.get("location") as string);
        expect(to.origin).toBe("https://minio.example.net:9000");
        expect(to.pathname).toBe("/downloads/books/Guide%20v2.pdf");
        expect(to.searchParams.get("X-Amz-Expires")).toBe("300");
        expect(to.searchParams.get("response-content-disposition")).toBe(
            'attachment; filename="Guide.pdf"',
        );
    });

    it("presigns exactly as AWS's documented example", () => {
        // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html (public example key)
        const url = presignGet(
            {
                endpoint: "https://s3.amazonaws.com",
                region: "us-east-1",
                bucket: "examplebucket",
                accessKeyId: `AKIA${"IOSFODNN7EXAMPLE"}`,
                secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                pathStyle: false,
            },
            "test.txt",
            { now: Date.UTC(2013, 4, 24), expiresSeconds: 86400 },
        );
        expect(
            url.startsWith(
                "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&",
            ),
        ).toBe(true);
        expect(
            url.endsWith(
                "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
            ),
        ).toBe(true);
    });
});
