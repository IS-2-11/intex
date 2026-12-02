// Where field photos are stored. Two adapters with the same tiny interface:
//   get(key)                         -> the bytes, or null if that object does not exist
//   put({ key, body, contentType })  -> stores the bytes (overwriting is fine: uploads are idempotent)
//
//   - S3: used when PHOTOS_BUCKET is set. Uses the EC2 instance role (no access keys anywhere) and
//     asks S3 to encrypt the object (AES256). The bucket itself is private.
//   - Local folder: development and tests only, outside public/ so nothing is ever served directly.
//   - Production WITHOUT a bucket: uploads fail with a clear 503. Writing photos to an instance's
//     disk would lose them on the next deploy and bypass the private bucket, so we refuse.
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

class StorageUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "StorageUnavailableError";
  }
}

function createS3Storage({ bucket, region }) {
  let client; // created on first use so tests and local runs never load the AWS SDK
  const getClient = () => {
    const { S3Client } = require("@aws-sdk/client-s3");
    client ||= new S3Client({ region });
    return client;
  };
  return {
    kind: "s3",
    async get(key) {
      const { GetObjectCommand } = require("@aws-sdk/client-s3");
      try {
        const res = await getClient().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await res.Body.transformToByteArray());
      } catch (err) {
        if (err.name === "NoSuchKey") return null;
        throw err;
      }
    },
    async put({ key, body, contentType }) {
      const { PutObjectCommand } = require("@aws-sdk/client-s3");
      await getClient().send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: "AES256",
      }));
    },
  };
}

function createLocalStorage({ dir }) {
  const root = path.resolve(dir);
  return {
    kind: "local",
    root,
    async get(key) {
      const target = path.resolve(root, key);
      if (!target.startsWith(root + path.sep)) throw new Error("Bad storage key");
      try {
        return await fs.readFile(target);
      } catch (err) {
        if (err.code === "ENOENT") return null;
        throw err;
      }
    },
    async put({ key, body }) {
      const target = path.resolve(root, key);
      // Keys are built by the server from validated UUIDs, but never trust that blindly.
      if (!target.startsWith(root + path.sep)) throw new Error("Bad storage key");
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      await fs.writeFile(tmp, body);
      await fs.rename(tmp, target); // atomic: a half-written photo is never visible
    },
  };
}

function createUnavailableStorage(reason) {
  return {
    kind: "unavailable",
    async get() {
      throw new StorageUnavailableError(reason);
    },
    async put() {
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

// Object key for a photo, e.g. field/2026/12/<uuid>.webp. Year/month come from when the entry synced.
function photoKey(photoUuid, mime, date = new Date()) {
  const ext = mime === "image/webp" ? "webp" : "jpg";
  const yyyy = String(date.getUTCFullYear());
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `field/${yyyy}/${mm}/${photoUuid}.${ext}`;
}

module.exports = { createPhotoStorage, createS3Storage, createLocalStorage, createUnavailableStorage, StorageUnavailableError, photoKey };
