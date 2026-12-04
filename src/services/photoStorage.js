// Where field photos are stored. Two adapters with the same tiny interface:
//   put({ key, body, contentType })  -> stores the bytes (overwriting is fine: uploads are idempotent)
//   get({ key })                     -> reads { body, contentType } or returns null if missing
//
//   - S3: used when PHOTOS_BUCKET is set. Uses the EC2 instance role (no access keys anywhere) and
//     asks S3 to encrypt the object (AES256). The bucket itself is private.
//   - Local folder: development and tests only, outside public/ so nothing is ever served directly.
//   - Production WITHOUT a bucket: uploads fail with a clear 503.
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

class StorageUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "StorageUnavailableError";
  }
}

const contentTypeForKey = (key) => {
  const name = String(key).toLowerCase();
  if (name.endsWith(".pdf")) return "application/pdf"; // accountability documents (docs/<uuid>.pdf)
  return name.endsWith(".webp") ? "image/webp" : "image/jpeg";
};

function createS3Storage({ bucket, region }) {
  let client; // created on first use so tests and local runs never load the AWS SDK
  const getClient = () => {
    if (!client) {
      const { S3Client } = require("@aws-sdk/client-s3");
      client = new S3Client({ region });
    }
    return client;
  };
  return {
    kind: "s3",
    async put({ key, body, contentType }) {
      const { PutObjectCommand } = require("@aws-sdk/client-s3");
      await getClient().send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: "AES256",
      }));
    },
    async get({ key }) {
      const { GetObjectCommand } = require("@aws-sdk/client-s3");
      try {
        const out = await getClient().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const bytes = await out.Body.transformToByteArray();
        return { body: Buffer.from(bytes), contentType: out.ContentType || contentTypeForKey(key) };
      } catch (err) {
        if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
  };
}

function createLocalStorage({ dir }) {
  const root = path.resolve(dir);
  const resolveSafe = (key) => {
    const target = path.resolve(root, key);
    if (!target.startsWith(root + path.sep)) throw new Error("Bad storage key");
    return target;
  };
  return {
    kind: "local",
    root,
    async put({ key, body }) {
      const target = resolveSafe(key);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      await fs.writeFile(tmp, body);
      await fs.rename(tmp, target); // atomic: a half-written photo is never visible
    },
    async get({ key }) {
      const target = resolveSafe(key);
      try {
        const body = await fs.readFile(target);
        return { body, contentType: contentTypeForKey(key) };
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
    },
  };
}

function createUnavailableStorage(reason) {
  return {
    kind: "unavailable",
    async put() {
      throw new StorageUnavailableError(reason);
    },
    async get() {
      throw new StorageUnavailableError(reason);
    },
  };
}

function createPhotoStorage(config) {
  const { bucket, region, localDir } = config.photos;
  if (bucket) return createS3Storage({ bucket, region });
  if (config.isProduction) return createUnavailableStorage("PHOTOS_BUCKET is not set");
  return createLocalStorage({ dir: localDir });
}

function photoKey(photoUuid, mime, date = new Date()) {
  const ext = mime === "image/webp" ? "webp" : "jpg";
  const yyyy = String(date.getUTCFullYear());
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `field/${yyyy}/${mm}/${photoUuid}.${ext}`;
}

module.exports = { createPhotoStorage, createS3Storage, createLocalStorage, createUnavailableStorage, StorageUnavailableError, photoKey };
