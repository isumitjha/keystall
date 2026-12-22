import { createHash, createHmac } from "node:crypto";
import type { S3Config } from "./config.ts";

// Presigned GET URLs (AWS Signature Version 4, query-string form), so buyers download straight
// from the bucket for a few minutes and the file never passes through this server. Works with
// any S3-compatible store that supports presigned URLs.

/** RFC 3986 encoding, which SigV4 requires (encodeURIComponent leaves !'()* alone). */
function uriEncode(text: string): string {
    return encodeURIComponent(text).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
}

const hmac = (key: Buffer | string, data: string) =>
    createHmac("sha256", key).update(data).digest();

export function presignGet(
    s3: S3Config,
    key: string,
    o: { now: number; expiresSeconds: number; filename?: string },
): string {
    const endpoint = new URL(s3.endpoint);
    const host = s3.pathStyle ? endpoint.host : `${s3.bucket}.${endpoint.host}`;
    const objectPath = key.split("/").map(uriEncode).join("/");
    const path = s3.pathStyle ? `/${uriEncode(s3.bucket)}/${objectPath}` : `/${objectPath}`;
    const stamp = new Date(o.now)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
    const day = stamp.slice(0, 8);
    const scope = `${day}/${s3.region}/s3/aws4_request`;
    const query: [string, string][] = [
        ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
        ["X-Amz-Credential", `${s3.accessKeyId}/${scope}`],
        ["X-Amz-Date", stamp],
        ["X-Amz-Expires", String(o.expiresSeconds)],
        ["X-Amz-SignedHeaders", "host"],
    ];
    if (o.filename) {
        const safe = o.filename.replace(/["\\\r\n]/g, "_");
        query.push(["response-content-disposition", `attachment; filename="${safe}"`]);
    }
    const canonicalQuery = query
        .map(([k, v]) => [uriEncode(k), uriEncode(v)])
        .sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
    const canonical = [
        "GET",
        path,
        canonicalQuery,
        `host:${host}`,
        "",
        "host",
        "UNSIGNED-PAYLOAD",
    ].join("\n");
    const toSign = [
        "AWS4-HMAC-SHA256",
        stamp,
        scope,
        createHash("sha256").update(canonical).digest("hex"),
    ].join("\n");
    let signingKey = hmac(`AWS4${s3.secretAccessKey}`, day);
    for (const part of [s3.region, "s3", "aws4_request"]) signingKey = hmac(signingKey, part);
    const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
    return `${endpoint.protocol}//${host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
