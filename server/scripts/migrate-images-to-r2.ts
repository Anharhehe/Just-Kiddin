// Put this file at: scripts/migrate-images-to-r2.ts (in your backend project)
//
// Run from the backend folder:
//   DRY_RUN=1 npx tsx scripts/migrate-images-to-r2.ts     -> only lists what it would do
//   npx tsx scripts/migrate-images-to-r2.ts               -> copies images to R2, does NOT touch the database
//   UPDATE_DB=1 npx tsx scripts/migrate-images-to-r2.ts   -> copies (skipping ones already in R2) AND updates the URLs
//
// On Windows PowerShell, set variables like this instead:
//   $env:DRY_RUN="1"; npx tsx scripts/migrate-images-to-r2.ts
//   $env:UPDATE_DB="1"; npx tsx scripts/migrate-images-to-r2.ts

import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { S3Client, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";

const DRY_RUN = process.env.DRY_RUN === "1";
const UPDATE_DB = process.env.UPDATE_DB === "1";

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

const BUCKET = requireEnv("R2_BUCKET");
const PUBLIC_URL = requireEnv("R2_PUBLIC_URL").replace(/\/+$/, "");

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${requireEnv("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: requireEnv("R2_ACCESS_KEY_ID"),
    secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY"),
  },
});

const prisma = new PrismaClient();

const MIME_BY_EXT: Record<string, string> = {
  webp: "image/webp",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  avif: "image/avif",
  gif: "image/gif",
};

function guessContentType(path: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function toPublicUrl(key: string) {
  return `${PUBLIC_URL}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

async function existsInR2(key: string) {
  try {
    await r2.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch (error: any) {
    if (error?.$metadata?.httpStatusCode === 404 || error?.name === "NotFound") {
      return false;
    }
    throw error;
  }
}

async function main() {
  console.log(`Mode: ${DRY_RUN ? "DRY RUN" : "LIVE"} | update database: ${UPDATE_DB && !DRY_RUN ? "yes" : "no"}`);

  const images = await prisma.productImage.findMany({ orderBy: { createdAt: "asc" } });
  console.log(`Found ${images.length} image rows.\n`);

  let copied = 0;
  let alreadyInR2 = 0;
  let alreadyMigrated = 0;
  let updated = 0;
  let bytes = 0;
  const failed: Array<{ id: string; path: string; reason: string }> = [];

  for (let i = 0; i < images.length; i += 1) {
    const image = images[i];
    const label = `[${i + 1}/${images.length}] ${image.path}`;

    if (image.url.startsWith(PUBLIC_URL)) {
      alreadyMigrated += 1;
      continue;
    }

    try {
      const present = await existsInR2(image.path);

      if (present) {
        alreadyInR2 += 1;
      } else if (DRY_RUN) {
        console.log(`${label} -> would copy`);
      } else {
        const response = await fetch(image.url);
        if (!response.ok) {
          throw new Error(`download failed with status ${response.status}`);
        }

        const body = Buffer.from(await response.arrayBuffer());
        const contentType = response.headers.get("content-type") || guessContentType(image.path);

        await r2.send(
          new PutObjectCommand({
            Bucket: BUCKET,
            Key: image.path,
            Body: body,
            ContentType: contentType,
            CacheControl: "public, max-age=31536000, immutable",
          })
        );

        copied += 1;
        bytes += body.length;
        console.log(`${label} -> copied (${(body.length / 1024).toFixed(0)} KB)`);
      }

      if (UPDATE_DB && !DRY_RUN) {
        await prisma.productImage.update({
          where: { id: image.id },
          data: { url: toPublicUrl(image.path) },
        });
        updated += 1;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failed.push({ id: image.id, path: image.path, reason });
      console.error(`${label} -> FAILED: ${reason}`);
    }
  }

  console.log("\n--- Summary ---");
  console.log(`Copied to R2:           ${copied} (${(bytes / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`Already in R2:          ${alreadyInR2}`);
  console.log(`Already on R2 URL (DB): ${alreadyMigrated}`);
  console.log(`DB rows updated:        ${updated}`);
  console.log(`Failed:                 ${failed.length}`);
  if (failed.length > 0) {
    console.log("\nFailed images (re-run the script to retry them):");
    failed.forEach((item) => console.log(`- ${item.path}: ${item.reason}`));
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());