import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { config, requireConfig } from "../../server/config.ts";
import { clientOptions } from "../../server/services/storage.ts";

const base = { endpoint: "https://s3.example.com", region: "eu-west-1", accessKey: "a", secretKey: "b", bucket: "x" };

describe("S3 client settings", () => {
  it("by default uses path-style addressing and leaves the SDK's checksum behaviour alone", () => {
    const o = clientOptions({ ...base, forcePathStyle: true, checksums: "auto" });
    assert.equal(o.endpoint, "https://s3.example.com");
    assert.equal(o.region, "eu-west-1");
    assert.equal(o.forcePathStyle, true);
    assert.deepEqual(o.credentials, { accessKeyId: "a", secretAccessKey: "b" });
    assert.ok(!("requestChecksumCalculation" in o) && !("responseChecksumValidation" in o));
  });
  it("S3_CHECKSUMS=when_required asks the SDK not to add checksum headers", () => {
    const o = clientOptions({ ...base, forcePathStyle: true, checksums: "when_required" }) as Record<string, unknown>;
    assert.equal(o.requestChecksumCalculation, "WHEN_REQUIRED");
    assert.equal(o.responseChecksumValidation, "WHEN_REQUIRED");
  });
  it("S3_FORCE_PATH_STYLE=false switches to bucket.host addressing", () => {
    assert.equal(clientOptions({ ...base, forcePathStyle: false, checksums: "auto" }).forcePathStyle, false);
  });
  it("the app refuses to start with an unknown S3_CHECKSUMS value", () => {
    const keep = { ...config.s3 };
    const prev = config.databaseUrl;
    try {
      config.databaseUrl = "postgres://x";
      config.s3.accessKey = "a";
      config.s3.secretKey = "b";
      config.s3.checksums = "sometimes";
      assert.throws(() => requireConfig(), /S3_CHECKSUMS/);
      config.s3.checksums = "when_required";
      assert.doesNotThrow(() => requireConfig());
    } finally {
      Object.assign(config.s3, keep);
      config.databaseUrl = prev;
    }
  });
});
