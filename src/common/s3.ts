import { S3Client, PutObjectCommand, GetObjectCommand, HeadBucketCommand, CreateBucketCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { config } from './config.ts';

// Object storage (MinIO in Docker, any S3-compatible store). Sheet images,
// photos and admit-card PDFs live here, never in PostgreSQL.
export const BUCKETS = { photos: 'ph-photos', sheets: 'ph-sheets', admitCards: 'ph-admit-cards' } as const;

let client: S3Client | undefined;
export function s3(): S3Client {
  if (!client) {
    client = new S3Client({
      endpoint: config.s3Endpoint, region: config.s3Region, forcePathStyle: true,
      credentials: { accessKeyId: config.s3AccessKey, secretAccessKey: config.s3SecretKey },
    });
  }
  return client;
}

export async function ensureBucket(name: string) {
  try { await s3().send(new HeadBucketCommand({ Bucket: name })); } catch {
    try { await s3().send(new CreateBucketCommand({ Bucket: name })); } catch (e: any) {
      if (!/BucketAlready/.test(e?.name ?? '')) throw e;
    }
  }
}

export async function putObject(bucket: string, key: string, body: Buffer, contentType: string) {
  await s3().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
}

export async function getObject(bucket: string, key: string): Promise<Buffer> {
  const r = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const bytes = await r.Body!.transformToByteArray();
  return Buffer.from(bytes);
}

export async function objectExists(bucket: string, key: string): Promise<boolean> {
  try { await s3().send(new HeadObjectCommand({ Bucket: bucket, Key: key })); return true; } catch { return false; }
}
