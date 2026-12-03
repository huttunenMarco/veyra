import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { analysisContextKey, changedShare, imageFingerprint, isUnchanged } from '../src/services/change';

const W = 640;
const H = 360;

/** A textured scene, so brightness normalization has something to work with. */
async function scene(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9ab"/><stop offset="1" stop-color="#456"/></linearGradient></defs>
    <rect width="${W}" height="${H}" fill="url(#g)"/>
    <rect x="40" y="200" width="200" height="120" fill="#a63"/><circle cx="480" cy="90" r="50" fill="#ddd"/>
    <rect x="300" y="240" width="300" height="20" fill="#222"/></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 85 }).toBuffer();
}

async function withBox(img: Buffer, w: number, h: number): Promise<Buffer> {
  const box = await sharp({ create: { width: Math.round(W * w), height: Math.round(H * h), channels: 3, background: '#111' } }).png().toBuffer();
  return sharp(img).composite([{ input: box, left: Math.round(W * 0.6), top: Math.round(H * 0.1) }]).jpeg().toBuffer();
}

const fp = (img: Buffer, key = 'k') => imageFingerprint(img, null, key);

describe('change check', () => {
  // Strong overexposure clips highlights and counts as a change; that only costs one extra AI call.
  it('treats re-encoding, brightness shifts and sensor noise as unchanged', async () => {
    const base = await scene();
    const ref = await fp(base);
    const noise = await sharp({ create: { width: W, height: H, channels: 3, background: '#000', noise: { type: 'gaussian', mean: 128, sigma: 12 } } }).png().toBuffer();
    const variants = [
      await sharp(base).jpeg({ quality: 40 }).toBuffer(),
      await sharp(base).modulate({ brightness: 1.15 }).jpeg().toBuffer(),
      await sharp(base).modulate({ brightness: 0.6 }).jpeg().toBuffer(),
      await sharp(base).composite([{ input: noise, blend: 'overlay' }]).jpeg().toBuffer(),
    ];
    for (const v of variants) {
      expect(isUnchanged('normal', ref, await fp(v))).toBe(true);
      expect(isUnchanged('sensitive', ref, await fp(v))).toBe(true);
    }
  });

  it('detects a new object; sensitive catches smaller ones', async () => {
    const base = await scene();
    const ref = await fp(base);
    const big = await fp(await withBox(base, 0.25, 0.25));
    const small = await fp(await withBox(base, 0.07, 0.07));
    expect(isUnchanged('normal', ref, big)).toBe(false);
    expect(isUnchanged('sensitive', ref, big)).toBe(false);
    expect(isUnchanged('normal', ref, small)).toBe(true);
    expect(isUnchanged('sensitive', ref, small)).toBe(false);
  });

  it('only looks inside the zone', async () => {
    const base = await scene();
    const changed = await withBox(base, 0.25, 0.25); // upper right
    const leftHalf = { type: 'rectangle' as const, x: 0, y: 0, width: 0.5, height: 1 };
    expect(isUnchanged('normal', await imageFingerprint(base, leftHalf, 'k'), await imageFingerprint(changed, leftHalf, 'k'))).toBe(true);
  });

  it('never matches when off or when the question/zone changed', async () => {
    const base = await scene();
    expect(isUnchanged('off', await fp(base), await fp(base))).toBe(false);
    const a = analysisContextKey({ instruction: 'Bil?', outputType: 'boolean', outputConfig: {}, includeFullImageContext: false, geometry: null });
    const b = analysisContextKey({ instruction: 'Cykel?', outputType: 'boolean', outputConfig: {}, includeFullImageContext: false, geometry: null });
    expect(a).not.toBe(b);
    expect(changedShare(await fp(base, a), await fp(base, b))).toBeNull();
    expect(isUnchanged('normal', await fp(base, a), await fp(base, b))).toBe(false);
  });
});
