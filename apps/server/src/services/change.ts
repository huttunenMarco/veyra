import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { toPixelRect, type ChangeDetectionLevel, type ZoneGeometry } from '@veyra/shared';

/**
 * Free, local "has the picture changed?" check, so unchanged images don't cost an AI call.
 *
 * The zone is shrunk to a tiny grayscale thumbnail (the fingerprint). Two fingerprints are
 * compared after normalizing brightness and contrast, so exposure shifts and passing clouds
 * don't count; what counts is the share of pixels that differ clearly.
 */

const WIDTH = 48;
const HEIGHT = 36;
/** A pixel has changed when it differs by more than this many standard deviations. */
const PIXEL_THRESHOLD = 0.6;
/** Share of changed pixels above which the picture counts as changed. */
const CHANGED_SHARE: Record<Exclude<ChangeDetectionLevel, 'off'>, number> = { normal: 0.01, sensitive: 0.002 };
/** Flat images (night, fog) would otherwise amplify sensor noise when normalized. */
const MIN_STD = 8;
/** Even an unchanged picture is re-analyzed this often, to catch what the check misses. */
export const MAX_REUSE_MS = 60 * 60 * 1000;

/**
 * Everything that affects the AI's answer besides the image. A fingerprint only matches one made
 * under the same settings, so editing the question or the zone forces a new analysis.
 */
export function analysisContextKey(input: { instruction: string; outputType: string; outputConfig: unknown; includeFullImageContext: boolean; geometry: ZoneGeometry | null }) {
  return createHash('sha256').update(JSON.stringify(input)).digest('base64url').slice(0, 16);
}

export async function imageFingerprint(image: Buffer, geometry: ZoneGeometry | null, contextKey: string): Promise<string> {
  const img = sharp(image);
  if (geometry) {
    const meta = await img.metadata();
    const rect = toPixelRect(geometry, { width: meta.width!, height: meta.height! });
    if (!rect) throw new Error('Zonen ligger utanför bilden');
    img.extract(rect);
  }
  const pixels = await img.greyscale().resize(WIDTH, HEIGHT, { fit: 'fill' }).raw().toBuffer();
  return `${contextKey}:${pixels.toString('base64')}`;
}

function normalize(pixels: Buffer): Float64Array {
  const n = pixels.length;
  let sum = 0;
  for (const p of pixels) sum += p;
  const mean = sum / n;
  let sq = 0;
  for (const p of pixels) sq += (p - mean) ** 2;
  const std = Math.max(Math.sqrt(sq / n), MIN_STD);
  return Float64Array.from(pixels, (p) => (p - mean) / std);
}

/** Share (0–1) of pixels that changed, or null if the fingerprints aren't comparable. */
export function changedShare(a: string, b: string): number | null {
  const [keyA, dataA] = a.split(':');
  const [keyB, dataB] = b.split(':');
  if (!dataA || !dataB || keyA !== keyB) return null;
  const pa = Buffer.from(dataA, 'base64');
  const pb = Buffer.from(dataB, 'base64');
  if (pa.length !== pb.length || pa.length === 0) return null;
  const na = normalize(pa);
  const nb = normalize(pb);
  let changed = 0;
  for (let i = 0; i < na.length; i++) if (Math.abs(na[i]! - nb[i]!) > PIXEL_THRESHOLD) changed++;
  return changed / na.length;
}

export function isUnchanged(level: ChangeDetectionLevel, reference: string, current: string): boolean {
  if (level === 'off') return false;
  const share = changedShare(reference, current);
  return share !== null && share < CHANGED_SHARE[level];
}
