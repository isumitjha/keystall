import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { openApp } from "../src/app.ts";
import { checkKeyFormat } from "../src/core/catalog.ts";
import { generateKey } from "../src/core/licences.ts";
import { type Answer, BASE, buy, licenceCall, OPERATOR, world } from "./helpers.ts";

const LS_KEY_FIELDS = [
    "activation_limit",
    "activation_usage",
    "created_at",
    "expires_at",
    "id",
    "key",
    "status",
];
const LS_META_FIELDS = [
    "customer_email",
    "customer_id",
    "customer_name",
    "order_id",
    "order_item_id",
    "product_id",
    "product_name",
    "store_id",
    "variant_id",
    "variant_name",
];
const LS_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

describe("Lemon Squeezy compatible licence API", () => {
    it("activate, validate and deactivate answer with Lemon Squeezy's exact shapes", async () => {
        const w = await world();
        const { key, order } = await buy(w);
        const act = await licenceCall(w, "/v1/licenses/activate", {
            license_key: key,
            instance_name: "Ana's laptop",
        });
        expect(act.status).toBe(200);
        expect(Object.keys(act.body).sort()).toEqual([
            "activated",
            "error",
            "instance",
            "license_key",
            "meta",
        ]);
        expect(act.body.activated).toBe(true);
        expect(act.body.error).toBeNull();
        expect(Object.keys(act.body.license_key).sort()).toEqual(LS_KEY_FIELDS);
        expect(act.body.license_key).toMatchObject({
            status: "active",
            key,
            activation_limit: 2,
            activation_usage: 1,
            expires_at: null,
        });
        expect(act.body.license_key.created_at).toMatch(LS_TIME);
        expect(Object.keys(act.body.instance).sort()).toEqual(["created_at", "id", "name"]);
        expect(act.body.instance.id).toMatch(/^[0-9a-f-]{36}$/);
        expect(act.body.instance.name).toBe("Ana's laptop");
        expect(Object.keys(act.body.meta).sort()).toEqual(LS_META_FIELDS);
        expect(act.body.meta).toMatchObject({
            store_id: 1,
            product_name: "App",
            variant_name: "Personal",
            customer_email: order.email,
            customer_name: "Buyer",
        });
        expect(act.headers.get("access-control-allow-origin")).toBe("*");

        const instance = act.body.instance.id;
        const val = await licenceCall(w, "/v1/licenses/validate", {
            license_key: key,
            instance_id: instance,
        });
        expect(Object.keys(val.body).sort()).toEqual([
            "error",
            "instance",
            "license_key",
            "meta",
            "valid",
        ]);
        expect(val.body).toMatchObject({
            valid: true,
            error: null,
            instance: { id: instance, name: "Ana's laptop" },
        });
        const bare = await licenceCall(w, "/v1/licenses/validate", { license_key: key });
        expect(bare.body.instance).toBeNull();

        const de = await licenceCall(w, "/v1/licenses/deactivate", {
            license_key: key,
            instance_id: instance,
        });
        expect(Object.keys(de.body).sort()).toEqual([
            "deactivated",
            "error",
            "license_key",
            "meta",
        ]);
        expect(de.body).toMatchObject({
            deactivated: true,
            error: null,
            license_key: { status: "inactive", activation_usage: 0 },
        });
    });

    it("uses Lemon Squeezy's status codes and messages for every error", async () => {
        const w = await world();
        const { key } = await buy(w);
        const missing = await licenceCall(w, "/v1/licenses/validate", {});
        expect(missing.status).toBe(422);
        expect(missing.body).toMatchObject({ valid: false, license_key: null, meta: null });
        expect((await licenceCall(w, "/v1/licenses/activate", { license_key: key })).status).toBe(
            422,
        );
        expect((await licenceCall(w, "/v1/licenses/deactivate", { license_key: key })).status).toBe(
            422,
        );
        const unknown = await licenceCall(w, "/v1/licenses/validate", { license_key: "not-a-key" });
        expect(unknown.status).toBe(404);
        expect(unknown.body).toEqual({
            valid: false,
            error: "license_key not found.",
            license_key: null,
            instance: null,
            meta: null,
        });
        const wrongInstance = await licenceCall(w, "/v1/licenses/validate", {
            license_key: key,
            instance_id: "nope",
        });
        expect(wrongInstance.status).toBe(404);
        expect(wrongInstance.body.error).toBe("instance_id not found.");
        expect(wrongInstance.body.license_key.key).toBe(key);
        expect(
            (
                await licenceCall(w, "/v1/licenses/deactivate", {
                    license_key: key,
                    instance_id: "nope",
                })
            ).body.error,
        ).toBe("instance_id not found.");
        // An instance of another key is "not found" for this one.
        const other = await buy(w, "personal", "b@example.org");
        const theirs = (
            await licenceCall(w, "/v1/licenses/activate", {
                license_key: other.key,
                instance_name: "x",
            })
        ).body.instance.id;
        expect(
            (
                await licenceCall(w, "/v1/licenses/deactivate", {
                    license_key: key,
                    instance_id: theirs,
                })
            ).status,
        ).toBe(404);
        await licenceCall(w, "/v1/licenses/activate", { license_key: key, instance_name: "one" });
        await licenceCall(w, "/v1/licenses/activate", { license_key: key, instance_name: "two" });
        const full = await licenceCall(w, "/v1/licenses/activate", {
            license_key: key,
            instance_name: "three",
        });
        expect(full.status).toBe(400);
        expect(full.body).toMatchObject({
            activated: false,
            error: "This license key has reached the activation limit.",
            instance: null,
            license_key: { activation_usage: 2 },
        });
        const id = w.app.db.get<{ id: number }>("SELECT id FROM licences WHERE key = $k", {
            k: key,
        })?.id;
        await w.call(OPERATOR, "updateLicence", { licence: id, disabled: true });
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body,
        ).toMatchObject({
            valid: false,
            error: "This license key is disabled.",
            license_key: { status: "disabled" },
        });
    });

    it("keys are found whatever their case, and JSON bodies work too", async () => {
        const w = await world();
        const { key } = await buy(w);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key.toLowerCase() })).body
                .valid,
        ).toBe(true);
        const res = await w.app.web.handle(
            new Request("https://shop.example.com/v1/licenses/validate", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ license_key: key }),
            }),
            "192.0.2.1",
        );
        expect(((await res.json()) as { valid: boolean }).valid).toBe(true);
        const pre = await w.app.web.handle(
            new Request("https://shop.example.com/v1/licenses/validate", { method: "OPTIONS" }),
            "192.0.2.1",
        );
        expect(pre.status).toBe(204);
        expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    });

    it("never exceeds the activation limit, even with concurrent requests", async () => {
        const w = await world();
        const { key } = await buy(w);
        const answers = await Promise.all(
            Array.from({ length: 20 }, (_, i) =>
                licenceCall(
                    w,
                    "/v1/licenses/activate",
                    { license_key: key, instance_name: `m${i}` },
                    `192.0.2.${i}`,
                ),
            ),
        );
        expect(answers.filter((a) => a.body.activated).length).toBe(2);
        expect(w.app.db.get("SELECT COUNT(*) AS n FROM activations")).toEqual({ n: 2 });
    });

    it("never exceeds the activation limit across processes sharing the database", async () => {
        const dir = mkdtempSync(join(tmpdir(), "keystall-db-"));
        const db = join(dir, "keystall.db");
        const app = openApp({ dbPath: db, baseUrl: "https://shop.example.com" });
        const as = { kind: "operator" } as const;
        await app.api.call(as, "local", "createProduct", {
            name: "Tool",
            slug: "tool",
            licenceKeys: true,
            status: "published",
        });
        await app.api.call(as, "local", "createVariant", {
            product: "tool",
            name: "One",
            amount: 0,
            activationLimit: 3,
        });
        const order = await app.api.call(as, "local", "createManualOrder", {
            product: "tool",
            email: "a@example.org",
        });
        const key = (order.data as { order: { licences: { key: string }[] } }).order.licences[0]
            ?.key as string;
        app.db.close();
        const startAt = Date.now() + 300;
        const counts = await Promise.all(
            [0, 1, 2, 3].map(
                (n) =>
                    new Promise<number>((resolve, reject) => {
                        const worker = new Worker(
                            new URL("./activate-worker.ts", import.meta.url),
                            {
                                workerData: { db, key, n, tries: 10, startAt },
                            },
                        );
                        worker.once("message", resolve);
                        worker.once("error", reject);
                    }),
            ),
        );
        expect(counts.reduce((a, b) => a + b, 0)).toBe(3);
        const check = openApp({ dbPath: db, baseUrl: "https://shop.example.com" });
        expect(check.db.get("SELECT COUNT(*) AS n FROM activations")).toEqual({ n: 3 });
        check.db.close();
    }, 20_000);

    it("rate-limits guessing: per address and per key", async () => {
        const w = await world();
        let last = { status: 0, headers: new Headers() };
        for (let i = 0; i < 121; i++)
            last = await licenceCall(
                w,
                "/v1/licenses/validate",
                { license_key: `guess-${i}` },
                "192.0.2.77",
            );
        expect(last.status).toBe(429);
        expect(Number(last.headers.get("retry-after"))).toBeGreaterThan(0);
        const { key } = await buy(w);
        for (let i = 0; i < 60; i++)
            await licenceCall(w, "/v1/licenses/validate", { license_key: key }, `198.18.0.${i}`);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key }, "198.18.1.1"))
                .status,
        ).toBe(429);
    });

    it("fixed-length licences expire; activation after expiry is refused", async () => {
        const w = await world();
        await w.call(OPERATOR, "updateVariant", {
            product: "app",
            variant: "personal",
            licenceDays: 30,
        });
        const { key } = await buy(w);
        const v = await licenceCall(w, "/v1/licenses/validate", { license_key: key });
        expect(v.body.license_key.expires_at).toMatch(LS_TIME);
        w.now.ms += 31 * 86_400_000;
        const later = await licenceCall(w, "/v1/licenses/activate", {
            license_key: key,
            instance_name: "x",
        });
        expect(later.status).toBe(400);
        expect(later.body.error).toBe("This license key is expired.");
    });
});

describe("Gumroad compatible verify", () => {
    it("answers like Gumroad and counts uses", async () => {
        const w = await world();
        const { key, ref } = await buy(w);
        w.app.db.run(
            "UPDATE products SET gumroad_id = 'GRPROD==' , gumroad_permalink = 'myapp' WHERE slug = 'app'",
        );
        const r = await licenceCall(w, "/v2/licenses/verify", {
            product_id: "GRPROD==",
            license_key: key,
        });
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({
            success: true,
            uses: 1,
            purchase: {
                product_id: "GRPROD==",
                permalink: "myapp",
                license_key: key,
                refunded: false,
                email: "buyer@example.org",
                price: 2900,
                sale_id: ref,
            },
        });
        expect(r.body.purchase.sale_timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_permalink: "myapp",
                    license_key: key,
                })
            ).body.uses,
        ).toBe(2);
        expect(
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_id: "GRPROD==",
                    license_key: key,
                    increment_uses_count: "false",
                })
            ).body.uses,
        ).toBe(2);
        const wrong = await licenceCall(w, "/v2/licenses/verify", {
            product_id: "OTHER==",
            license_key: key,
        });
        expect(wrong.status).toBe(404);
        expect(wrong.body).toEqual({
            success: false,
            message: "That license does not exist for the provided product.",
        });
    });
});

describe("Gumroad compatible enable, disable and decrement_uses_count", () => {
    it("need one of the seller's API tokens and change the key like Gumroad does", async () => {
        const w = await world();
        const { key, ref } = await buy(w);
        w.app.db.run("UPDATE products SET gumroad_id = 'GRPROD==' WHERE slug = 'app'");
        await w.call(OPERATOR, "createSeller", { email: "seller@example.com" });
        const token = (
            await w.call(OPERATOR, "createApiToken", {
                label: "app server",
                email: "seller@example.com",
            })
        ).data.token as string;
        const put = async (
            action: string,
            fields: Record<string, string>,
            headers: Record<string, string> = {},
            method = "PUT",
        ) => {
            const res = await w.app.web.handle(
                new Request(`${BASE}/v2/licenses/${action}`, {
                    method,
                    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
                    body: new URLSearchParams(fields).toString(),
                }),
                "192.0.2.50",
            );
            return {
                status: res.status,
                body: (await res.json().catch(() => null)) as Answer,
                cors: res.headers.get("access-control-allow-origin"),
            };
        };
        const verify = async () =>
            (
                await licenceCall(w, "/v2/licenses/verify", {
                    product_id: "GRPROD==",
                    license_key: key,
                })
            ).body;
        const ours = { product_id: "GRPROD==", license_key: key, access_token: token };

        // Three verifications count three uses; each decrement takes one off, down to 0.
        for (let i = 1; i <= 3; i++) expect((await verify()).uses).toBe(i);
        const down = await put("decrement_uses_count", ours);
        expect(down.status).toBe(200);
        expect(down.body).toMatchObject({
            success: true,
            uses: 2,
            purchase: { product_id: "GRPROD==", license_key: key, sale_id: ref, price: 2900 },
        });
        expect(down.cors).toBeNull();
        expect((await put("decrement_uses_count", ours)).body.uses).toBe(1);
        expect((await put("decrement_uses_count", ours)).body.uses).toBe(0);
        expect((await put("decrement_uses_count", ours)).body.uses).toBe(0);
        expect((await verify()).uses).toBe(1);

        // The token also works in an Authorization header, as Gumroad accepts it.
        const { access_token: _, ...withoutToken } = ours;
        const off = await put("disable", withoutToken, { authorization: `Bearer ${token}` });
        expect(off.body).toMatchObject({ success: true, uses: 1 });
        expect(await verify()).toEqual({
            success: false,
            message: "This license key has been disabled.",
        });
        expect((await put("enable", ours)).body).toMatchObject({ success: true, uses: 1 });
        expect((await verify()).uses).toBe(2);
        const audit = (await w.call(OPERATOR, "listAudit", { action: "licence.gumroad" })).data
            .entries;
        expect(audit.map((e: { action: string; actor: string }) => [e.action, e.actor])).toEqual([
            ["licence.gumroad.enable", "seller:seller@example.com"],
            ["licence.gumroad.disable", "seller:seller@example.com"],
            ["licence.gumroad.decrement_uses_count", "seller:seller@example.com"],
            ["licence.gumroad.decrement_uses_count", "seller:seller@example.com"],
            ["licence.gumroad.decrement_uses_count", "seller:seller@example.com"],
            ["licence.gumroad.decrement_uses_count", "seller:seller@example.com"],
        ]);

        // Enabling leaves a refund in force, as the seller pages do.
        w.app.db.run("UPDATE orders SET fully_refunded = 1 WHERE ref = $r", { r: ref });
        expect((await put("disable", ours)).status).toBe(200);
        expect((await put("enable", ours)).status).toBe(200);
        expect((await verify()).success).toBe(false);

        // Another product's key, an unknown key, and no product: Gumroad's 404.
        const missing = {
            success: false,
            message: "That license does not exist for the provided product.",
        };
        for (const fields of [
            { ...ours, product_id: "OTHER==" },
            { ...ours, license_key: "not-a-key" },
            { license_key: key, access_token: token },
        ]) {
            expect(await put("disable", fields)).toMatchObject({ status: 404, body: missing });
        }
        expect((await put("disable", ours, {}, "POST")).status).toBe(405);
    });

    it("refuse calls without a valid token, and slow down guessing", async () => {
        const w = await world();
        const { key } = await buy(w);
        const put = (fields: Record<string, string>) =>
            w.app.web.handle(
                new Request(`${BASE}/v2/licenses/disable`, {
                    method: "PUT",
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams(fields).toString(),
                }),
                "192.0.2.51",
            );
        const fields = { product_id: "1", license_key: key };
        for (const access_token of ["", "ks_wrong", "sk_test_fakekeyfortests"]) {
            const res = await put({ ...fields, access_token });
            expect(res.status).toBe(401);
            expect(await res.json()).toEqual({
                success: false,
                message: "The access token is not valid.",
            });
        }
        let res = await put({ ...fields, access_token: "ks_wrong" });
        for (let i = 0; i < 120 && res.status === 401; i++)
            res = await put({ ...fields, access_token: "ks_wrong" });
        expect(res.status).toBe(429);
        expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
        expect(((await res.json()) as Answer).success).toBe(false);
        const licence = (await w.call(OPERATOR, "listLicences", { q: key })).data.licences[0];
        expect(licence.status).not.toBe("disabled");
    });
});

describe("key generation", () => {
    it("follows the configured format with enough randomness", () => {
        expect(generateKey("uuid")).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        const k = generateKey("ACME-XXXXX-XXXXX-XXXXX-XXXXX");
        expect(k).toMatch(/^ACME-[A-HJ-NP-Z2-9]{5}(-[A-HJ-NP-Z2-9]{5}){3}$/);
        expect(
            new Set(Array.from({ length: 200 }, () => generateKey("XXXXXXXXXXXXXXXXXXXX"))).size,
        ).toBe(200);
        expect(() => checkKeyFormat("XXXX-XXXX")).toThrow(/at least 20/);
        expect(() => checkKeyFormat("<script>XXXXXXXXXXXXXXXXXXXXXX")).toThrow();
        expect(checkKeyFormat("PRO-XXXXXXXXXXXXXXXXXXXX")).toBe("PRO-XXXXXXXXXXXXXXXXXXXX");
    });
});
