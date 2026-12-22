import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { fetchGumroad, importGumroad, parseCsv, parseGumroadCsv } from "../src/importer/gumroad.ts";
import { ImportError } from "../src/importer/http.ts";
import { fetchLemonSqueezy, importLemonSqueezy } from "../src/importer/lemonsqueezy.ts";
import { licenceCall, OPERATOR, world } from "./helpers.ts";

const fixture = (path: string) =>
    JSON.parse(readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8"));

/** Answers from recorded response shapes; remembers every request it was asked for. */
function recorded(origin: string, file: string, token: string) {
    const pages = fixture(file) as Record<string, unknown>;
    const seen: { url: URL; init: RequestInit }[] = [];
    const fetchFn = async (url: URL, init: RequestInit) => {
        seen.push({ url, init });
        if (url.origin !== origin) throw new Error(`left the API: ${url}`);
        if (new Headers(init.headers).get("authorization") !== `Bearer ${token}`)
            return new Response("{}", { status: 401 });
        const entry = pages[url.pathname];
        if (entry === undefined) return new Response("{}", { status: 404 });
        const list = Array.isArray(entry) ? entry : [entry];
        const n = Number(
            url.searchParams.get("page[number]") ?? (url.searchParams.get("page_key") ? 2 : 1),
        );
        return new Response(JSON.stringify(list[n - 1] ?? list[0]), {
            headers: { "content-type": "application/json" },
        });
    };
    return { fetchFn, seen };
}

describe("Lemon Squeezy import", () => {
    it("reads only fixed API paths on api.lemonsqueezy.com, never links from the data", async () => {
        const { fetchFn, seen } = recorded(
            "https://api.lemonsqueezy.com",
            "lemonsqueezy/api.json",
            "ls-key",
        );
        const data = await fetchLemonSqueezy("ls-key", { fetch: fetchFn });
        expect(new Set(seen.map((s) => s.url.origin))).toEqual(
            new Set(["https://api.lemonsqueezy.com"]),
        );
        expect(new Set(seen.map((s) => s.url.pathname))).toEqual(
            new Set([
                "/v1/stores",
                "/v1/products",
                "/v1/variants",
                "/v1/customers",
                "/v1/orders",
                "/v1/license-keys",
                "/v1/license-key-instances",
            ]),
        );
        expect(seen.every((s) => s.init.redirect === "error" && s.init.method === "GET")).toBe(
            true,
        );
        // Both variant pages were read, by page number; the other store's rows are dropped.
        expect(data.variants.map((v) => v.id)).toEqual(["201", "202", "203"]);
        expect(data.instances.map((i) => i.id)).toEqual(["701", "702"]);
    });

    it("refuses a wrong key and asks which store when there are several", async () => {
        const { fetchFn } = recorded(
            "https://api.lemonsqueezy.com",
            "lemonsqueezy/api.json",
            "ls-key",
        );
        await expect(fetchLemonSqueezy("wrong", { fetch: fetchFn })).rejects.toThrow(
            /refused the API key/,
        );
        const two = async (url: URL, init: RequestInit) => {
            if (url.pathname === "/v1/stores") {
                const body = fixture("lemonsqueezy/api.json")["/v1/stores"][0];
                body.data.push({ ...body.data[0], id: "777" });
                return new Response(JSON.stringify(body));
            }
            return fetchFn(url, init);
        };
        await expect(fetchLemonSqueezy("ls-key", { fetch: two })).rejects.toThrow(ImportError);
        expect(
            (await fetchLemonSqueezy("ls-key", { fetch: two, store: "4242" })).products,
        ).toHaveLength(2);
    });

    it("a dry run changes nothing; the import keeps keys, limits, activations and Lemon Squeezy's IDs", async () => {
        const w = await world();
        const { fetchFn } = recorded(
            "https://api.lemonsqueezy.com",
            "lemonsqueezy/api.json",
            "ls-key",
        );
        const data = await fetchLemonSqueezy("ls-key", { fetch: fetchFn });
        const dry = w.app.db.rollback(() => importLemonSqueezy(w.app.ctx, data, "test"));
        expect(dry).toMatchObject({
            products: { added: 2 },
            variants: { added: 3 },
            orders: { added: 3 },
            licences: { added: 3 },
            activations: { added: 2 },
        });
        expect(w.app.db.get("SELECT COUNT(*) AS n FROM licences")).toEqual({ n: 0 });
        const report = w.app.db.tx(() => importLemonSqueezy(w.app.ctx, data, "test"));
        expect(report).toEqual(dry);

        // An app that shipped with Lemon Squeezy's URL only changes the base URL.
        const v = await licenceCall(w, "/v1/licenses/validate", {
            license_key: "38b1460a-5104-4067-a91d-77b872934d51",
            instance_id: "f90ec370-fd83-46a5-8bbd-44a241e78665",
        });
        expect(v.status).toBe(200);
        expect(v.body).toMatchObject({
            valid: true,
            license_key: { id: 601, status: "active", activation_limit: 3, activation_usage: 2 },
            instance: { id: "f90ec370-fd83-46a5-8bbd-44a241e78665", name: "ana-laptop" },
            meta: {
                store_id: 4242,
                order_id: 401,
                order_item_id: 501,
                product_id: 101,
                variant_id: 201,
                customer_id: 301,
                customer_email: "ana@example.com",
                product_name: "Pixel Tool",
                variant_name: "Personal",
            },
        });
        const third = await licenceCall(w, "/v1/licenses/activate", {
            license_key: "38b1460a-5104-4067-a91d-77b872934d51",
            instance_name: "third",
        });
        expect(third.body.activated).toBe(true);
        expect(
            (
                await licenceCall(w, "/v1/licenses/activate", {
                    license_key: "38b1460a-5104-4067-a91d-77b872934d51",
                    instance_name: "fourth",
                })
            ).body.error,
        ).toBe("This license key has reached the activation limit.");
        const unlimited = await licenceCall(w, "/v1/licenses/activate", {
            license_key: "80e15db5-c796-436b-850c-8f9c98a48abe",
            instance_name: "x",
        });
        expect(unlimited.body.license_key.activation_limit).toBeNull();
        expect(
            (
                await licenceCall(w, "/v1/licenses/validate", {
                    license_key: "f6b2a1e0-0000-4c5d-9e8f-123456789abc",
                })
            ).body.error,
        ).toBe("This license key is disabled.");

        const product = (await w.call(OPERATOR, "getProduct", { product: "pixel-tool" })).data
            .product;
        expect(product).toMatchObject({
            name: "Pixel Tool",
            description: "Edit pixels fast.",
            keyFormat: "uuid",
            importedIds: { lemonSqueezy: 101 },
        });
        expect(
            product.variants.map(
                (x: { name: string; amount: number; activationLimit: number | null }) => [
                    x.name,
                    x.amount,
                    x.activationLimit,
                ],
            ),
        ).toEqual([
            ["Personal", 2900, 3],
            ["Studio", 7900, null],
        ]);
        const refunded = (await w.call(OPERATOR, "listOrders", { email: "bo@example.org" })).data
            .orders;
        expect(refunded.map((o: { status: string }) => o.status).sort()).toEqual([
            "paid",
            "refunded",
        ]);

        // Running it again adds nothing.
        const again = w.app.db.tx(() => importLemonSqueezy(w.app.ctx, data, "test"));
        expect(again).toMatchObject({
            products: { added: 0, existing: 2 },
            licences: { added: 0, existing: 3 },
            activations: { added: 0 },
        });
    });

    it("running it again applies refunds, disabled keys and new expiry dates from Lemon Squeezy", async () => {
        const w = await world();
        const { fetchFn } = recorded(
            "https://api.lemonsqueezy.com",
            "lemonsqueezy/api.json",
            "ls-key",
        );
        const data = await fetchLemonSqueezy("ls-key", { fetch: fetchFn });
        w.app.db.tx(() => importLemonSqueezy(w.app.ctx, data, "test"));
        const ana = "38b1460a-5104-4067-a91d-77b872934d51";
        const bo = "80e15db5-c796-436b-850c-8f9c98a48abe";
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: ana })).body.valid,
        ).toBe(true);
        // Later in Lemon Squeezy: Ana's order is refunded, Bo's key is disabled and given an expiry.
        const later = structuredClone(data);
        Object.assign((later.orders[0] as { attributes: Record<string, unknown> }).attributes, {
            status: "refunded",
            refunded: true,
            refunded_amount: 2900,
        });
        Object.assign(
            (later.licenseKeys[1] as { attributes: Record<string, unknown> }).attributes,
            {
                disabled: 1,
                status: "disabled",
                expires_at: "2027-06-30T00:00:00.000000Z",
            },
        );
        const dry = w.app.db.rollback(() => importLemonSqueezy(w.app.ctx, later, "test"));
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: bo })).body.valid,
        ).toBe(true);
        const report = w.app.db.tx(() => importLemonSqueezy(w.app.ctx, later, "test"));
        expect(report).toEqual(dry);
        expect(report).toMatchObject({
            orders: { added: 0, updated: 1 },
            licences: { added: 0, updated: 1 },
        });
        expect(report.changes).toEqual([
            "order 401: refunded",
            "licence key 602: disabled, expires 2027-06-30T00:00:00.000Z",
        ]);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: ana })).body.error,
        ).toBe("This license key is disabled.");
        const boNow = await licenceCall(w, "/v1/licenses/validate", { license_key: bo });
        expect(boNow.body).toMatchObject({
            valid: false,
            license_key: { status: "disabled", expires_at: "2027-06-30T00:00:00.000000Z" },
        });
        // Enabled again at the source: enabled again here.
        Object.assign(
            (later.licenseKeys[1] as { attributes: Record<string, unknown> }).attributes,
            { disabled: 0, status: "inactive" },
        );
        expect(w.app.db.tx(() => importLemonSqueezy(w.app.ctx, later, "test")).changes).toEqual([
            "licence key 602: enabled",
        ]);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: bo })).body.valid,
        ).toBe(true);
    });

    it("new keys sold after the move report the same Lemon Squeezy product ID", async () => {
        const w = await world();
        const { fetchFn } = recorded(
            "https://api.lemonsqueezy.com",
            "lemonsqueezy/api.json",
            "ls-key",
        );
        const data = await fetchLemonSqueezy("ls-key", { fetch: fetchFn });
        w.app.db.tx(() => importLemonSqueezy(w.app.ctx, data, "test"));
        const order = await w.call(OPERATOR, "createManualOrder", {
            product: "pixel-tool",
            variant: "personal",
            email: "new@example.org",
        });
        const key = order.data.order.licences[0].key;
        expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
        const v = await licenceCall(w, "/v1/licenses/validate", { license_key: key });
        expect(v.body.meta).toMatchObject({ store_id: 4242, product_id: 101, variant_id: 201 });
    });

    it("the CLI runs it as a dry run unless --yes, and never prints the key", async () => {
        const { fetchFn } = recorded(
            "https://api.lemonsqueezy.com",
            "lemonsqueezy/api.json",
            "ls-secret-value",
        );
        const dir = (await import("node:fs")).mkdtempSync(
            `${(await import("node:os")).tmpdir()}/keystall-cli-`,
        );
        let out = "";
        let err = "";
        const io = {
            env: { KEYSTALL_DATA_DIR: dir, LEMONSQUEEZY_API_KEY: "ls-secret-value" },
            out: (t: string) => (out += t),
            err: (t: string) => (err += t),
            fetch: fetchFn,
        };
        expect(await main(["import", "lemonsqueezy"], io)).toBe(0);
        expect(err).toContain("Dry run");
        expect(await main(["list-licences"], io)).toBe(0);
        expect(JSON.parse(out.slice(out.lastIndexOf('{\n  "licences"'))).licences).toHaveLength(0);
        expect(await main(["import", "lemonsqueezy", "--yes"], io)).toBe(0);
        expect(out + err).not.toContain("ls-secret-value");
        out = "";
        expect(await main(["list-licences"], io)).toBe(0);
        expect(JSON.parse(out).licences).toHaveLength(3);
        expect(
            await main(["import", "lemonsqueezy"], { ...io, env: { KEYSTALL_DATA_DIR: dir } }),
        ).toBe(1);
    });
});

describe("Gumroad import", () => {
    it("imports products and sales from the API; keys keep verifying with their uses", async () => {
        const w = await world();
        const { fetchFn, seen } = recorded(
            "https://api.gumroad.com",
            "gumroad/api.json",
            "gr-token",
        );
        const data = await fetchGumroad("gr-token", { fetch: fetchFn });
        expect(seen.map((s) => `${s.url.pathname}${s.url.search}`)).toEqual([
            "/v2/products",
            "/v2/sales",
            "/v2/sales?page_key=20250119081040000000-123456",
        ]);
        expect(data.sales).toHaveLength(3);
        const report = w.app.db.tx(() => importGumroad(w.app.ctx, data, "test"));
        expect(report).toMatchObject({
            products: { added: 2 },
            variants: { added: 3 },
            orders: { added: 3 },
            licences: { added: 3 },
        });
        const verify = await licenceCall(w, "/v2/licenses/verify", {
            product_id: "GR-icons-001==",
            license_key: "85DB562A-C11D4B06-A2335A6B-8C079166",
        });
        expect(verify.body).toMatchObject({
            success: true,
            uses: 4,
            purchase: {
                email: "cy@example.com",
                product_id: "GR-icons-001==",
                permalink: "iconpack",
                sale_id: "SALE-1==",
            },
        });
        expect(
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_permalink: "iconpack",
                    license_key: "85DB562A-C11D4B06-A2335A6B-8C079166",
                })
            ).body.uses,
        ).toBe(5);
        expect(
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_id: "GR-icons-001==",
                    license_key: "A1B2C3D4-E5F60718-9ABCDEF0-1234ABCD",
                })
            ).status,
        ).toBe(404);
        const team = await w.call(OPERATOR, "getProduct", { product: "pro-sync" });
        expect(
            team.data.product.variants.map(
                (v: { name: string; amount: number; interval: string }) => [
                    v.name,
                    v.amount,
                    v.interval,
                ],
            ),
        ).toEqual([
            ["Solo", 500, "month"],
            ["Team", 2000, "month"],
        ]);
        const order = (
            await w.call(OPERATOR, "listOrders", { email: "cy@example.com" })
        ).data.orders.find((o: { product: string }) => o.product === "pro-sync");
        expect(order.variant).toBe("team");
        // The same keys work through the Lemon Squeezy compatible endpoints too.
        expect(
            (
                await licenceCall(w, "/v1/licenses/validate", {
                    license_key: "0F0F0F0F-1E1E1E1E-2D2D2D2D-3C3C3C3C",
                })
            ).body.valid,
        ).toBe(true);
        expect(w.app.db.tx(() => importGumroad(w.app.ctx, data, "test"))).toMatchObject({
            products: { added: 0 },
            orders: { added: 0, existing: 3 },
        });
    });

    it("running it again applies refunds, chargebacks and disabled keys from Gumroad", async () => {
        const w = await world();
        const { fetchFn } = recorded("https://api.gumroad.com", "gumroad/api.json", "gr-token");
        const data = await fetchGumroad("gr-token", { fetch: fetchFn });
        w.app.db.tx(() => importGumroad(w.app.ctx, data, "test"));
        const cy = "85DB562A-C11D4B06-A2335A6B-8C079166";
        const team = "0F0F0F0F-1E1E1E1E-2D2D2D2D-3C3C3C3C";
        const later = structuredClone(data);
        Object.assign(later.sales[0] as object, { refunded: true });
        Object.assign(later.sales[2] as object, { disputed: true, dispute_won: false });
        const report = w.app.db.tx(() => importGumroad(w.app.ctx, later, "test"));
        expect(report.changes).toEqual(["sale SALE-1==: refunded", "sale SALE-3==: dispute lost"]);
        expect(
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_id: "GR-icons-001==",
                    license_key: cy,
                })
            ).status,
        ).toBe(404);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: team })).body.error,
        ).toBe("This license key is disabled.");
        Object.assign(later.sales[1] as object, { license_disabled: false });
        expect(w.app.db.tx(() => importGumroad(w.app.ctx, later, "test")).changes).toEqual([
            "licence key of sale SALE-2==: enabled",
        ]);
        // Its sale was refunded, so the key still doesn't verify.
        expect(
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_id: "GR-icons-001==",
                    license_key: "A1B2C3D4-E5F60718-9ABCDEF0-1234ABCD",
                })
            ).status,
        ).toBe(404);
    });

    it("imports Gumroad's sales CSV export", async () => {
        const w = await world();
        const data = parseGumroadCsv(
            readFileSync(new URL("./fixtures/gumroad/sales.csv", import.meta.url), "utf8"),
        );
        expect(data.sales).toHaveLength(2);
        expect(data.products).toEqual([
            {
                id: null,
                name: 'Font Kit, "Deluxe"',
                permalink: "fontkit",
                price: 2400,
                published: true,
            },
        ]);
        w.app.db.tx(() => importGumroad(w.app.ctx, data, "test"));
        const ok = await licenceCall(w, "/v2/licenses/verify", {
            product_permalink: "fontkit",
            license_key: "11112222-33334444-55556666-77778888",
            increment_uses_count: "false",
        });
        expect(ok.body).toMatchObject({
            success: true,
            uses: 2,
            purchase: { email: "eve@example.com", price: 2400 },
        });
        expect(
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_permalink: "fontkit",
                    license_key: "99990000-AAAABBBB-CCCCDDDD-EEEEFFFF",
                })
            ).status,
        ).toBe(404);
        expect(() => parseGumroadCsv("a,b\n1,2\n")).toThrow(ImportError);
    });

    it("parses CSV quoting the way RFC 4180 says", () => {
        expect(parseCsv('a,"b ""c""",d\r\n"line\nbreak",,x\n')).toEqual([
            ["a", 'b "c"', "d"],
            ["line\nbreak", "", "x"],
        ]);
    });
});
