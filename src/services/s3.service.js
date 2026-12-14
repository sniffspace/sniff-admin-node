// Space photos in S3 - the app's own rules (sniff-node services/s3.service):
// a stored photo URL is turned back into its object key, and only keys inside
// the host's own "<userid>/space" folder are ever touched, so an old-site photo
// or another person's file can never be removed by mistake.
//
// Bucket, region and the public base URL come from .env; credentials from the
// standard AWS variables or the server's role. Nothing here throws into a
// caller: the answer says what was removed or why nothing was.
const { S3Client, DeleteObjectCommand, PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");

let client = null;
const s3 = () => {
  if (!client) client = new S3Client({ region: process.env.AWS_REGION });
  return client;
};

const normaliseKey = (value) => {
  const key = String(value || "").trim().replace(/^\/+/, "").split("?")[0].split("#")[0];
  if (!key) return "";
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
};

const collectUrls = (value, out = []) => {
  if (value === null || value === undefined || value === "") return out;
  if (typeof value === "string") {
    const text = value.trim();
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        return collectUrls(JSON.parse(text), out);
      } catch {
        /* a plain string after all */
      }
    }
    if (text) out.push(text);
    return out;
  }
  if (Array.isArray(value)) value.forEach((v) => collectUrls(v, out));
  else if (typeof value === "object") [value.main_img, value.thumb_img, value.image_main_url, value.image_thumb_medium, value.url, value.photo].forEach((v) => collectUrls(v, out));
  return out;
};

/** The object key for a stored photo URL, or "" when it is not one of ours. */
const keyFromUrl = (value, bucket, region) => {
  const url = String(value || "").trim();
  if (!url || /^data:/i.test(url)) return "";
  if (!/^https?:\/\//i.test(url)) return normaliseKey(url);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  const base = process.env.AWS_S3_PUBLIC_BASE_URL;
  if (base) {
    try {
      const b = new URL(base);
      const path = b.pathname.replace(/\/+$/, "");
      if (parsed.origin === b.origin && parsed.pathname.startsWith(`${path}/`)) return normaliseKey(parsed.pathname.slice(path.length));
    } catch {
      /* a broken base falls through to the S3 host forms */
    }
  }
  const host = parsed.hostname.toLowerCase();
  const name = String(bucket || "").toLowerCase();
  if (host === `${name}.s3.amazonaws.com` || host === `${name}.s3.${region}.amazonaws.com` || host.startsWith(`${name}.s3.`)) return normaliseKey(parsed.pathname);
  if (host === "s3.amazonaws.com" || host.startsWith("s3.")) {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if ((parts[0] || "").toLowerCase() === name) return normaliseKey(parts.slice(1).join("/"));
  }
  return "";
};

/**
 * Removes the photos of `values` that live under `keyPrefix`.
 * @returns {Promise<{removed: string[], skipped?: string, error?: string}>}
 */
const deletePhotos = async (values, keyPrefix) => {
  const bucket = process.env.AWS_S3_BUCKET;
  const region = process.env.AWS_REGION;
  if (!bucket || !region) return { removed: [], skipped: "not_configured" };
  const prefix = normaliseKey(keyPrefix).replace(/\/+$/, "");
  if (!prefix) return { removed: [], skipped: "no_prefix" };
  const keys = [...new Set(collectUrls(values).map((u) => keyFromUrl(u, bucket, region)).filter(Boolean))].filter((k) => k.startsWith(`${prefix}/`));
  if (!keys.length) return { removed: [], skipped: "none_of_ours" };
  try {
    await Promise.all(keys.map((Key) => s3().send(new DeleteObjectCommand({ Bucket: bucket, Key }))));
    return { removed: keys };
  } catch (error) {
    return { removed: [], error: (error && (error.name || error.message)) || "s3_error" };
  }
};

/* The public address of a stored key (the app's buildPublicUrl). */
const publicUrl = (key) => {
  const base = process.env.AWS_S3_PUBLIC_BASE_URL;
  if (base) return `${base.replace(/\/+$/, "")}/${key}`;
  return `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
};

/**
 * Stores objects in order; all or nothing - if one fails, the ones already stored are removed again.
 *
 * @param {{key: string, body: Buffer, contentType: string, cacheControl?: string}[]} items - What to store, and how it is served.
 * @returns {Promise<{urls: string[]} | {error: string}>} The public addresses, or why nothing was kept.
 */
const putObjects = async (items) => {
  const bucket = process.env.AWS_S3_BUCKET;
  if (!bucket || !process.env.AWS_REGION) return { error: "not_configured" };
  const done = [];
  try {
    for (const item of items) {
      const input = { Bucket: bucket, Key: item.key, Body: item.body, ContentType: item.contentType };
      if (item.cacheControl) input.CacheControl = item.cacheControl;
      await s3().send(new PutObjectCommand(input));
      done.push(item.key);
    }
    return { urls: items.map((i) => publicUrl(i.key)) };
  } catch (error) {
    await Promise.all(done.map((Key) => s3().send(new DeleteObjectCommand({ Bucket: bucket, Key })).catch(() => {})));
    return { error: (error && (error.name || error.message)) || "s3_error" };
  }
};

/**
 * Stores JPEG objects; all or nothing - if one fails, the ones already stored are removed again.
 * @returns {Promise<{urls: string[]} | {error: string}>}
 */
const putPhotos = (items) => putObjects(items.map((item) => ({ key: item.key, body: item.body, contentType: "image/jpeg" })));

/* Swappable in tests so a test can never reach a real bucket. */
const setClientForTests = (fake) => {
  client = fake;
};

async function incidentDocument(url) {
  const bucket = process.env.AWS_S3_BUCKET;
  if (!bucket) return null;
  const key = keyFromUrl(url,bucket,process.env.AWS_REGION);
  if (!key.startsWith("guest-injury-reports/") || key.split("/").some(v => v === "..")) return null;
  try { return (await s3().send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body; }
  catch { return null; }
}
module.exports = { incidentDocument, deletePhotos, putPhotos, putObjects, publicUrl, keyFromUrl, collectUrls, setClientForTests };
