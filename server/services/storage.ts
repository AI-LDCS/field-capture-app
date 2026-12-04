import crypto from "node:crypto";
import type { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  DeleteBucketCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { config } from "../config.ts";

/** The settings for the S3 client. Pure, so a test can check them without a network. */
export function clientOptions(c: typeof config.s3) {
  return {
    endpoint: c.endpoint,
    region: c.region,
    // path-style (/bucket/key) is what RustFS and MinIO serve; a provider that needs bucket.host sets S3_FORCE_PATH_STYLE=false
    forcePathStyle: c.forcePathStyle,
    credentials: { accessKeyId: c.accessKey, secretAccessKey: c.secretKey },
    // newer SDKs add checksum headers by default; some S3-compatible providers refuse them
    ...(c.checksums === "when_required"
      ? { requestChecksumCalculation: "WHEN_REQUIRED" as const, responseChecksumValidation: "WHEN_REQUIRED" as const }
      : {}),
  };
}

export const s3 = new S3Client(clientOptions(config.s3));
const Bucket = () => config.s3.bucket;

/**
 * The bucket must exist and be reachable. It is created here only if it is missing and the credentials allow it, so a
 * bucket that was made beforehand (a provider's console, a key without CreateBucket) works too. Safe to run on every start.
 */
export async function ensureBucket() {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: Bucket() }));
  } catch {
    try {
      await s3.send(new CreateBucketCommand({ Bucket: Bucket() }));
      console.log(`created bucket "${Bucket()}"`);
    } catch (e) {
      // another instance may have created it a moment ago
      await s3.send(new HeadBucketCommand({ Bucket: Bucket() })).catch(() => {
        const why = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        throw new Error(
          `cannot use bucket "${Bucket()}" at ${config.s3.endpoint} (${why}). Check S3_ENDPOINT, S3_REGION, S3_BUCKET and the keys; ` +
            "if the keys cannot create buckets, create the bucket first.",
          { cause: e },
        );
      });
    }
  }
}

export const putObject = (Key: string, Body: Buffer, ContentType?: string) =>
  s3.send(new PutObjectCommand({ Bucket: Bucket(), Key, Body, ContentType }));

/**
 * Streams a body into one object without holding it in memory: parts of `partBytes` go up one at a time,
 * so a slow storage slows the sender down (backpressure). Nothing exists under `Key` until the last part
 * is in, and a failure leaves nothing behind. `check` runs on the total before the object is completed.
 */
export async function putStream(
  Key: string,
  ContentType: string,
  body: AsyncIterable<Buffer | Uint8Array>,
  partBytes: number,
  check: (bytes: number, sha256: string) => void,
) {
  const mp = await multipart(Key, ContentType);
  const hash = crypto.createHash("sha256");
  let total = 0;
  let held: Buffer[] = [];
  let heldBytes = 0;
  try {
    for await (const piece of body) {
      const b = Buffer.from(piece);
      hash.update(b);
      total += b.length;
      held.push(b);
      heldBytes += b.length;
      if (heldBytes >= partBytes) {
        await mp.part(Buffer.concat(held));
        held = [];
        heldBytes = 0;
      }
    }
    if (heldBytes) await mp.part(Buffer.concat(held));
    const sha256 = hash.digest("hex");
    check(total, sha256);
    await mp.complete();
    return { bytes: total, sha256 };
  } catch (e) {
    await mp.abort();
    throw e;
  }
}

export type ObjectRead = { body: Readable; status: number; length: number; contentRange?: string };

/** Streams an object, or a byte range of it. The caller must consume or destroy `body`. */
export async function getObject(Key: string, range?: string): Promise<ObjectRead> {
  const r = await s3.send(new GetObjectCommand({ Bucket: Bucket(), Key, Range: range }));
  return {
    body: r.Body as Readable,
    status: r.$metadata.httpStatusCode ?? 200,
    length: r.ContentLength ?? 0,
    contentRange: r.ContentRange,
  };
}

export async function readObject(Key: string): Promise<Buffer> {
  const { body } = await getObject(Key);
  const parts: Buffer[] = [];
  for await (const c of body) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

export async function deleteObjects(keys: string[]) {
  for (let i = 0; i < keys.length; i += 1000) {
    await s3.send(
      new DeleteObjectsCommand({ Bucket: Bucket(), Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }),
    );
  }
}

export async function listKeys(Prefix = ""): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: Bucket(), Prefix, ContinuationToken: token }));
    out.push(...(r.Contents ?? []).map((c) => c.Key!));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out;
}

/** Multipart upload fed one part at a time (parts must be 5 MiB or more, except the last). */
export async function multipart(Key: string, ContentType: string) {
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: Bucket(), Key, ContentType }));
  const parts: { PartNumber: number; ETag: string }[] = [];
  let next = 0;
  return {
    /** Parts may be sent several at once: the number is taken when the call is made, so file order is kept. */
    async part(body: Buffer) {
      const n = ++next;
      const r = await s3.send(new UploadPartCommand({ Bucket: Bucket(), Key, UploadId, PartNumber: n, Body: body }));
      parts.push({ PartNumber: n, ETag: r.ETag! });
    },
    complete: () =>
      s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: Bucket(),
          Key,
          UploadId,
          MultipartUpload: { Parts: [...parts].sort((a, b) => a.PartNumber - b.PartNumber) },
        }),
      ),
    abort: () => s3.send(new AbortMultipartUploadCommand({ Bucket: Bucket(), Key, UploadId })).catch(() => {}),
  };
}

/** Tests only: empties and removes the bucket they created. */
export async function dropBucket() {
  await deleteObjects(await listKeys());
  await s3.send(new DeleteBucketCommand({ Bucket: Bucket() }));
}
