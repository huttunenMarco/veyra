import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db, schema, sqlClient } from '../src/db/client';
import { closeQueues } from '../src/queue';
import { analyzeSensorFrame } from '../src/services/analysis';
import { ingestFrame } from '../src/services/frames';
import { client, createApp, type Client } from './helpers';

// Pretend a real AI is configured, and count how often it's called.
const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock('../src/vision', async (orig) => {
  const actual = await orig<typeof import('../src/vision')>();
  return {
    ...actual,
    visionSettings: async () => ({ ...(await actual.visionSettings()), provider: 'openai' as const }),
    getVisionProvider: async () => ({
      name: 'counting',
      analyze: async () => {
        calls.n++;
        return { value: true, status: 'confirmed' as const, reason: 'Bil syns', modelId: 'fake', simulated: false, durationMs: 1, inputTokens: 100, outputTokens: 10 };
      },
    }),
  };
});

let app: FastifyInstance;
let s: Client;
beforeAll(async () => {
  app = await createApp();
  s = client(app);
});
afterAll(async () => {
  await app.close();
  await closeQueues();
  await sqlClient.end();
});

const scene = (extra = '') =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#789"/><rect x="40" y="200" width="200" height="120" fill="#a63"/>${extra}</svg>`,
    ),
  )
    .jpeg()
    .toBuffer();

async function setup(changeDetection: 'off' | 'normal') {
  const cam = (await s.req('POST', '/api/v1/cameras', { name: 'Uppfart', connectionType: 'manual' })).json;
  const sensor = (
    await s.req('POST', '/api/v1/sensors', {
      cameraId: cam.id,
      name: 'Bilen',
      instruction: 'Står det en bil på uppfarten?',
      outputType: 'boolean',
      outputConfig: {},
      changeDetection,
      stabilization: { requiredConsecutive: 1, unavailableAfter: 3, uncertainAfter: 3 },
    })
  ).json;
  const [camera] = await db.select().from(schema.cameras).where(eq(schema.cameras.id, cam.id));
  let t = Date.now() - 30 * 60_000;
  const analyze = async (img: Buffer, opts: { force?: boolean } = {}) => {
    const frame = await ingestFrame(camera!, img, 'upload');
    // Frames a minute apart, all within the reuse window.
    await db.update(schema.cameraFrames).set({ capturedAt: new Date((t += 60_000)) }).where(eq(schema.cameraFrames.id, frame.id));
    return analyzeSensorFrame(sensor.id, frame.id, opts);
  };
  return { sensor, analyze };
}

describe('change check before the AI', () => {
  it('skips the AI for unchanged pictures and asks again when something changes', async () => {
    const { sensor, analyze } = await setup('normal');
    calls.n = 0;
    const first = await analyze(await scene());
    expect(calls.n).toBe(1);
    expect(first!.modelId).toBe('fake');

    const same = await analyze(await scene());
    expect(calls.n).toBe(1);
    expect(same!.modelId).toBe('oförändrad bild');
    expect(same!.value).toBe(true);
    expect(same!.status).toBe('confirmed');

    await analyze(await scene('<rect x="300" y="20" width="250" height="150" fill="#111"/>'));
    expect(calls.n).toBe(2);

    // "Analysera nu" always asks the AI.
    await analyze(await scene('<rect x="300" y="20" width="250" height="150" fill="#111"/>'), { force: true });
    expect(calls.n).toBe(3);

    const usage = await db.select().from(schema.aiUsage).where(eq(schema.aiUsage.sensorId, sensor.id));
    expect(usage).toHaveLength(3);
  });

  it('always asks the AI when turned off', async () => {
    const { analyze } = await setup('off');
    calls.n = 0;
    await analyze(await scene());
    await analyze(await scene());
    expect(calls.n).toBe(2);
  });
});
