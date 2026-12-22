import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
    base32Decode,
    base32Encode,
    checkPassword,
    checkTotp,
    hashPassword,
    hotp,
} from "../src/auth.ts";
import { main } from "../src/cli.ts";
import { type Client, HttpClient, LocalClient } from "../src/client.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { McpServer, serveStdio } from "../src/mcp.ts";
import { decimalMoney } from "../src/money.ts";
import { clientIp, toRequest, writeResponse } from "../src/node.ts";
import { formEncode, signWebhook, verifyWebhook } from "../src/stripe.ts";
import { type Answer, BASE, OPERATOR, world } from "./helpers.ts";

const VERSION = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

function cli(env: Record<string, string>) {
    const io = { env, out: "", err: "" };
    const run = (...argv: string[]) =>
        main(argv, { env: io.env, out: (t) => (io.out += t), err: (t) => (io.err += t) });
    return { io, run };
}

describe("CLI", () => {
    it("prints the version from package.json and the help", async () => {
        const { io, run } = cli({});
        expect(await run("--version")).toBe(0);
        expect(io.out).toBe(`${VERSION}\n`);
        expect(await run("help")).toBe(0);
        expect(io.out).toContain("keystall serve");
        expect(await run("nonsense")).toBe(2);
    });

    it("changes are dry runs unless --yes; sellers get credentials once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "keystall-cli-"));
        const { io, run } = cli({ KEYSTALL_DATA_DIR: dir });
        expect(await run("create-product", "--name", "Tool", "--licence-keys", "true")).toBe(0);
        expect(io.err).toContain("Dry run");
        io.out = "";
        await run("list-products");
        expect(JSON.parse(io.out).products).toHaveLength(0);
        await run("create-product", "--name", "Tool", "--licence-keys", "true", "--yes");
        io.out = "";
        await run("create-seller", "--email", "me@example.com", "--yes");
        const creds = JSON.parse(io.out);
        expect(creds.password.length).toBeGreaterThanOrEqual(24);
        expect(creds.totpSecret).toMatch(/^[A-Z2-7]{32}$/);
        expect(statSync(join(dir, "keystall.db")).mode & 0o077).toBe(0);
        expect(
            await run(
                "create-variant",
                "--product",
                "tool",
                "--name",
                "One",
                "--amount",
                "abc",
                "--yes",
            ),
        ).toBe(1);
        expect(io.err).toContain("amount must be an integer");
    });

    it("uploads a file into the files directory without overwriting", async () => {
        const dir = mkdtempSync(join(tmpdir(), "keystall-cli-"));
        const src = join(dir, "build.zip");
        writeFileSync(src, "BUILD");
        const { io, run } = cli({ KEYSTALL_DATA_DIR: dir });
        await run("create-product", "--name", "Tool", "--yes");
        expect(await run("upload", "--product", "tool", src)).toBe(0);
        expect(io.err).toContain("Dry run");
        expect(await run("upload", "--product", "tool", src, "--yes")).toBe(0);
        expect(readFileSync(join(dir, "files", "tool", "build.zip"), "utf8")).toBe("BUILD");
        await expect(run("upload", "--product", "tool", src, "--yes")).rejects.toThrow(/EEXIST/);
    });

    it("backs up and restores", async () => {
        const dir = mkdtempSync(join(tmpdir(), "keystall-cli-"));
        const { io, run } = cli({ KEYSTALL_DATA_DIR: dir });
        await run("create-product", "--name", "Kept", "--yes");
        const file = join(dir, "backup.db");
        expect(await run("backup", file)).toBe(0);
        expect(statSync(file).mode & 0o077).toBe(0);
        expect(await run("backup", file)).toBe(1);
        await run("create-product", "--name", "Later", "--yes");
        expect(await run("restore", file)).toBe(0);
        expect(io.out).toContain('"products":1');
        expect(await run("restore", file, "--yes")).toBe(0);
        io.out = "";
        await run("list-products");
        expect(JSON.parse(io.out).products.map((p: { name: string }) => p.name)).toEqual(["Kept"]);
    });
});

const tool = (server: McpServer, name: string, args: Record<string, unknown>) =>
    server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
    }) as Promise<Answer>;

describe("MCP server", () => {
    it("is read-only by default; with --allow-changes, changes are dry runs unless asked", async () => {
        const w = await world();
        const client = new LocalClient(w.app.api);
        const readOnly = new McpServer(client).tools().map((t) => t.name);
        expect(readOnly).toContain("list_orders");
        expect(readOnly).not.toContain("create_product");
        expect(readOnly).not.toContain("create_checkout");
        expect(readOnly).not.toContain("list_api_tokens");
        expect(readOnly).not.toContain("create_seller");
        const writer = new McpServer(client, { allowChanges: true });
        expect(writer.tools().map((t) => t.name)).toContain("update_licence");
        const dry = await writer.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "create_product", arguments: { name: "Agent product" } },
        });
        const text = (dry?.result as { content: { text: string }[] } | undefined)?.content[0]?.text;
        expect(JSON.parse(text ?? "{}").dryRun).toBe(true);
        expect((await w.call({ kind: "operator" }, "listProducts")).data.products).toHaveLength(2);
        expect(readOnly).not.toContain("update_licence");
        const input = new PassThrough();
        const output = new PassThrough();
        // Collect every chunk: a single read() returns only the first one on newer Node versions.
        const received: Buffer[] = [];
        output.on("data", (chunk: Buffer) => received.push(chunk));
        const done = serveStdio(new McpServer(client), input, output);
        input.end(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_product", arguments: { name: "x" } } })}\n`,
        );
        await done;
        const lines = Buffer.concat(received)
            .toString()
            .trim()
            .split("\n")
            .map((l: string) => JSON.parse(l));
        expect(lines[0].result.serverInfo).toEqual({ name: "keystall", version: VERSION });
        expect(lines[1].error.message).toContain("unknown tool");
    });

    it("checks arguments against the tool's parameters before calling the API", async () => {
        const calls: [string, Record<string, unknown>][] = [];
        const spy: Client = {
            call: async (op, params) => {
                calls.push([op, params]);
                return { status: 200, data: {} };
            },
        };
        const server = new McpServer(spy, { allowChanges: true });
        const refused: [string, Record<string, unknown>][] = [
            ["get_product", { product: "app", extra: 1 }],
            ["get_product", {}],
            ["get_licence", { licence: "one" }],
            ["list_orders", { status: "refunded" }],
            ["list_orders", { limit: 500 }],
            ["list_orders", { dryRun: false }],
            ["update_licence", { licence: 1, disabled: "yes" }],
            ["update_licence", { licence: 1, dryRun: "false" }],
        ];
        for (const [name, args] of refused) {
            const r = await tool(server, name, args);
            expect([name, args, r.result.isError]).toEqual([name, args, true]);
        }
        expect(calls).toEqual([]);
        await tool(server, "update_licence", { licence: 1, disabled: true });
        expect(calls).toEqual([["updateLicence", { licence: 1, disabled: true, dryRun: true }]]);
    });

    it("never sends a path value that would leave the operation's path", async () => {
        const w = await world();
        await w.call(OPERATOR, "createSeller", { email: "seller@example.com" });
        const token = (
            await w.call(OPERATOR, "createApiToken", {
                label: "agent",
                email: "seller@example.com",
            })
        ).data.token;
        const sent: string[] = [];
        const http = new HttpClient(BASE, token, (url, init) => {
            sent.push(`${init.method} ${url.pathname}`);
            return w.app.web.handle(new Request(url, init), "192.0.2.5");
        });
        const server = new McpServer(http, { allowChanges: true });
        for (const bad of ["..", ".", "a/b", "a\\b", "%2e%2e", "%2f"]) {
            // Unchecked, product ".." turns GET /api/products/../files into GET /api/files.
            const files = await tool(server, "list_files", { product: bad });
            expect([bad, files.result.isError]).toEqual([bad, true]);
            const rename = { product: "app", variant: bad, name: "Renamed", dryRun: false };
            expect((await tool(server, "update_variant", rename)).result.isError).toBe(true);
            expect((await http.call("getOrder", { order: bad })).status).toBe(400);
        }
        expect(sent).toEqual([]);
        expect((await tool(server, "list_files", { product: "app" })).result.isError).toBe(false);
        expect(sent).toEqual(["GET /api/products/app/files"]);
    });
});

describe("configuration", () => {
    it("is test mode unless live mode is asked for with a live key", () => {
        expect(loadConfig({}).stripe).toBeNull();
        const test = loadConfig({
            KEYSTALL_STRIPE_SECRET_KEY: "sk_test_abc123",
            KEYSTALL_STRIPE_WEBHOOK_SECRET: "whsec_abc",
        });
        expect(test.stripe).toMatchObject({ live: false, webhookSecret: "whsec_abc", tax: null });
        expect(() => loadConfig({ KEYSTALL_STRIPE_SECRET_KEY: "sk_live_abc123" })).toThrow(
            /KEYSTALL_STRIPE_LIVE=1/,
        );
        expect(() =>
            loadConfig({ KEYSTALL_STRIPE_SECRET_KEY: "sk_test_abc123", KEYSTALL_STRIPE_LIVE: "1" }),
        ).toThrow(ConfigError);
        expect(
            loadConfig({ KEYSTALL_STRIPE_SECRET_KEY: "rk_live_abc123", KEYSTALL_STRIPE_LIVE: "1" })
                .stripe?.live,
        ).toBe(true);
        expect(() => loadConfig({ KEYSTALL_STRIPE_SECRET_KEY: "pk_test_abc123" })).toThrow(
            ConfigError,
        );
        expect(() =>
            loadConfig({
                KEYSTALL_STRIPE_SECRET_KEY: "sk_test_abc123",
                KEYSTALL_STRIPE_TAX: "maybe",
            }),
        ).toThrow(ConfigError);
        expect(() => loadConfig({ KEYSTALL_BASE_URL: "https://shop.example.com/path" })).toThrow(
            ConfigError,
        );
        expect(() => loadConfig({ KEYSTALL_S3_BUCKET: "b" })).toThrow(/ACCESS_KEY_ID/);
        const domain = (value: string) =>
            loadConfig({
                KEYSTALL_STRIPE_SECRET_KEY: "sk_test_abc123",
                KEYSTALL_STRIPE_CHECKOUT_DOMAIN: value,
            }).stripe?.checkoutDomain;
        expect(test.stripe?.checkoutDomain).toBeNull();
        expect(domain("Pay.Example.com")).toBe("pay.example.com");
        for (const bad of [
            "https://pay.example.com",
            "pay.example.com/c",
            "pay.example.com:443",
            "localhost",
            "pay..example.com",
            "-pay.example.com",
        ]) {
            expect(() => domain(bad), bad).toThrow(/KEYSTALL_STRIPE_CHECKOUT_DOMAIN/);
        }
        const dir = mkdtempSync(join(tmpdir(), "keystall-secret-"));
        writeFileSync(join(dir, "key"), "sk_test_fromfile1\n");
        expect(
            loadConfig({ KEYSTALL_STRIPE_SECRET_KEY_FILE: join(dir, "key") }).stripe?.secretKey,
        ).toBe("sk_test_fromfile1");
    });
});

describe("building blocks", () => {
    it("writes amounts in the main unit exactly, from the smallest unit", () => {
        for (const [amount, currency, text] of [
            [0, "usd", "0.00"],
            [5, "usd", "0.05"],
            [99, "eur", "0.99"],
            [100, "usd", "1.00"],
            [2465, "usd", "24.65"],
            [99_999_999, "usd", "999999.99"],
            [0, "jpy", "0"],
            [500, "jpy", "500"],
            [99_999_999, "krw", "99999999"],
        ] as const) {
            expect(decimalMoney(amount, currency), `${amount} ${currency}`).toBe(text);
        }
        for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) {
            expect(() => decimalMoney(bad, "usd")).toThrow(/smallest unit/);
        }
    });

    it("TOTP matches RFC 6238 and codes are single-use", () => {
        // RFC 6238 appendix B: the SHA-1 secret "12345678901234567890" at 59 s is 94287082.
        const key = Buffer.from("12345678901234567890");
        expect(hotp(key, 1, 8)).toBe("94287082");
        const secret = base32Encode(key);
        expect(base32Decode(secret)).toEqual(key);
        const code = hotp(key, 1);
        expect(checkTotp(secret, code, 59_000, 0)).toBe(1);
        expect(checkTotp(secret, code, 59_000, 1)).toBeNull();
        expect(checkTotp(secret, code, 59_000 + 120_000, 0)).toBeNull();
        expect(checkTotp(secret, "12345", 59_000, 0)).toBeNull();
    });

    it("hashes passwords with scrypt and a salt", () => {
        const a = hashPassword("correct horse");
        expect(a).toMatch(/^scrypt\$32768\$8\$1\$/);
        expect(a).not.toBe(hashPassword("correct horse"));
        expect(checkPassword("correct horse", a)).toBe(true);
        expect(checkPassword("Correct horse", a)).toBe(false);
        expect(checkPassword("x", "garbage")).toBe(false);
    });

    it("encodes Stripe parameters and verifies Stripe signatures", () => {
        expect(
            formEncode({ a: 1, b: { c: [{ d: "x" }, { d: "y" }] }, skip: undefined }).toString(),
        ).toBe("a=1&b%5Bc%5D%5B0%5D%5Bd%5D=x&b%5Bc%5D%5B1%5D%5Bd%5D=y");
        const body = '{"id":"evt_1"}';
        const t = 1_800_000_000;
        const header = signWebhook(body, "whsec_x", t);
        expect(() => verifyWebhook(Buffer.from(body), header, "whsec_x", t * 1000)).not.toThrow();
        // Several v1 signatures (a rolled secret): one valid is enough. v0 is never accepted.
        const sig = header.split("v1=")[1];
        expect(() =>
            verifyWebhook(
                Buffer.from(body),
                `t=${t},v1=${"0".repeat(64)},v1=${sig}`,
                "whsec_x",
                t * 1000,
            ),
        ).not.toThrow();
        expect(() =>
            verifyWebhook(Buffer.from(body), `t=${t},v0=${sig}`, "whsec_x", t * 1000),
        ).toThrow();
        expect(() => verifyWebhook(Buffer.from(`${body} `), header, "whsec_x", t * 1000)).toThrow();
        expect(() => verifyWebhook(Buffer.from(body), header, "whsec_y", t * 1000)).toThrow();
        expect(() => verifyWebhook(Buffer.from(body), null, "whsec_x", t * 1000)).toThrow();
        expect(() => verifyWebhook(Buffer.from(body), header, "whsec_x", (t + 301) * 1000)).toThrow(
            /tolerance/,
        );
    });

    it("reads the client address safely behind a proxy, and builds requests on the base URL", async () => {
        const msg = (xff?: string) => ({
            headers: xff ? { "x-forwarded-for": xff } : {},
            socket: { remoteAddress: "10.0.0.1" },
            [Symbol.asyncIterator]: async function* () {},
        });
        expect(clientIp(msg("1.2.3.4, 5.6.7.8"), true)).toBe("5.6.7.8");
        expect(clientIp(msg("1.2.3.4"), false)).toBe("10.0.0.1");
        const req = await toRequest(
            { ...msg(), method: "GET", url: "//evil.example/x", headers: { host: "evil.example" } },
            "https://shop.example.com",
        );
        expect(new URL(req.url).origin).toBe("https://shop.example.com");
    });

    it("streams response bodies to Node's response", async () => {
        const out = Object.assign(new PassThrough(), {
            head: null as unknown,
            writeHead(status: number, headers: Record<string, string | string[]>) {
                this.head = { status, headers };
            },
        });
        const chunks: Buffer[] = [];
        out.on("data", (c: Buffer) => chunks.push(c));
        const body = new ReadableStream({
            start(c) {
                c.enqueue(new TextEncoder().encode("part one, "));
                c.enqueue(new TextEncoder().encode("part two"));
                c.close();
            },
        });
        const res = new Response(body, { status: 200, headers: { "set-cookie": "a=1" } });
        res.headers.append("set-cookie", "b=2");
        await writeResponse(out, res, false);
        expect(Buffer.concat(chunks).toString()).toBe("part one, part two");
        expect(out.head).toEqual({ status: 200, headers: { "set-cookie": ["a=1", "b=2"] } });
    });
});
