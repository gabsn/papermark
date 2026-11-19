// The real-S3 transport of the object store, used when NEXT_PRIVATE_UPLOAD_ENDPOINT
// is set (the deck's R2 bucket). In fs mode (no endpoint) nothing here loads.
//
// The SDK is loaded through createRequire at call time, never through a static
// import: the webpack aliases in next.config.mjs map the bare
// "@aws-sdk/client-s3" (exact match) to the fs shims for both client and server
// bundles, and a subpath import would pull the SDK's ESM graph (node: schemes
// and all) into the bundle. The runtime image has the package in its
// node_modules (it is a production dependency), so the runtime require resolves.
// Types come from the shim, which is input-compatible by construction.

import { assertSafeKey, PUBLIC_AREA } from "./object-store";

export type S3Target = { bucket: string; key: string };

type S3Module = typeof import("@aws-sdk/client-s3");

let module_: S3Module | undefined;
let client: InstanceType<S3Module["S3Client"]> | undefined;

export const s3Enabled = () => !!process.env.NEXT_PRIVATE_UPLOAD_ENDPOINT;

async function load(): Promise<S3Module> {
  module_ ??= (process.getBuiltinModule("node:module") as typeof import("node:module"))
    .createRequire(__filename)("@aws-sdk/client-s3") as S3Module;
  return module_;
}

/** The real SDK module, loaded once on first use in S3 mode. */
export const sdk = load;

async function s3(): Promise<InstanceType<S3Module["S3Client"]>> {
  if (!client) {
    const { S3Client } = await load();
    // R2 (and most S3-compatible stores) serve on a per-account endpoint with
    // path-style addressing; the SDK's virtual-host form is only for AWS S3.
    client = new S3Client({
      region: process.env.NEXT_PRIVATE_UPLOAD_REGION || "auto",
      endpoint: process.env.NEXT_PRIVATE_UPLOAD_ENDPOINT,
      credentials: {
        accessKeyId: process.env.NEXT_PRIVATE_UPLOAD_ACCESS_KEY_ID!,
        secretAccessKey: process.env.NEXT_PRIVATE_UPLOAD_SECRET_ACCESS_KEY!,
      },
      forcePathStyle: true,
    });
  }
  return client;
}

/** Runs one SDK command. Errors keep their SDK names for the error channels. */
export async function send<T = any>(command: unknown): Promise<T> {
  return ((await s3()).send as unknown as (c: unknown) => Promise<T>)(command);
}

/**
 * Maps a store area to its bucket and key prefix. The `s3/<bucket>` areas are
 * written by the app with the bucket names from its own configuration, so in S3
 * mode the environment's bucket names are exactly those; the public area lives
 * in the upload bucket under a `public/` prefix, as in the fs layout.
 */
export function areaTarget(area: string, key: string): S3Target {
  assertSafeKey(key);
  if (area.startsWith("s3/")) {
    return { bucket: area.slice(3), key };
  }
  if (area === PUBLIC_AREA) {
    const bucket = process.env.NEXT_PRIVATE_UPLOAD_BUCKET!;
    if (!bucket) {
      throw new Error("NEXT_PRIVATE_UPLOAD_BUCKET is not set in S3 mode");
    }
    return { bucket, key: `public/${key}` };
  }
  throw new Error(`Area ${area} is not an S3 area (fs-only: tus, tmp, meta)`);
}

/** Where a whole area's keys live inside its bucket (see areaTarget). */
export function areaPrefix(area: string): { bucket: string; prefix: string } {
  if (area.startsWith("s3/")) {
    return { bucket: area.slice(3), prefix: "" };
  }
  if (area === PUBLIC_AREA) {
    return { bucket: process.env.NEXT_PRIVATE_UPLOAD_BUCKET!, prefix: "public/" };
  }
  throw new Error(`Area ${area} is not an S3 area`);
}

/** CopySource: "/bucket/key" with the key URL-encoded, as the API expects. */
export function copySource(target: S3Target): string {
  return `/${target.bucket}/${target.key
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

/** Maps an S3 error to the store's codes, so callers see one shape in both modes. */
export function isNoSuchKey(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  return name === "NoSuchKey" || name === "NotFound";
}
