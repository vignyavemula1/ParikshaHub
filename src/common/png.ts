import { PNG } from 'pngjs';
import { createHash } from 'node:crypto';

/** Generates a small placeholder passport photo (a coloured silhouette) for demo candidates. */
export function placeholderPhoto(seedText: string, variant = 1): Buffer {
  const w = 60, h = 75;
  const png = new PNG({ width: w, height: h });
  const hash = createHash('sha256').update(`${seedText}:${variant}`).digest();
  const bg = [200 + (hash[0] % 55), 200 + (hash[1] % 55), 200 + (hash[2] % 55)];
  const fg = [hash[3] % 120, hash[4] % 120, 60 + (hash[5] % 120)];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const head = (x - 30) ** 2 + (y - 26) ** 2 < 13 ** 2;
      const body = y > 44 && (x - 30) ** 2 / 26 ** 2 + (y - 75) ** 2 / 30 ** 2 < 1;
      const c = head || body ? fg : bg;
      const i = (y * w + x) << 2;
      png.data[i] = c[0]; png.data[i + 1] = c[1]; png.data[i + 2] = c[2]; png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Magic-byte check for uploads: only real PNG or JPEG files are accepted. */
export function imageKind(b: Buffer): 'png' | 'jpeg' | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}
