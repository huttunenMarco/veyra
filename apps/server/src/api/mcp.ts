import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { z } from 'zod';
import { formatSensorValue } from '@veyra/shared';
import { db, schema } from '../db/client';
import { AppError } from '../lib/errors';
import { captureNow } from '../services/capture';
import { latestFrame, readFrame } from '../services/frames';
import { instanceId } from '../services/instance';
import { loadCamera } from './loaders';
import { listEvents } from './routes/events';
import { analyzeNow, sensorsWithState } from './routes/sensors';

/** Latest analyses younger than this are answered without taking a new picture. */
const DEFAULT_MAX_AGE_MINUTES = 5;

type SensorRow = Awaited<ReturnType<typeof sensorsWithState>>[number];

function ago(date: Date | string | null): string | null {
  if (!date) return null;
  const s = Math.round((Date.now() - new Date(date).getTime()) / 1000);
  if (s < 90) return `${s} sekunder sedan`;
  if (s < 5400) return `${Math.round(s / 60)} minuter sedan`;
  if (s < 172800) return `${Math.round(s / 3600)} timmar sedan`;
  return `${Math.round(s / 86400)} dagar sedan`;
}

function describe(s: SensorRow) {
  return {
    id: s.id,
    name: s.name,
    question: s.instruction,
    camera: s.cameraName,
    zone: s.zone?.name ?? null,
    value: s.state.value,
    valueLabel: s.state.valueLabel,
    status: s.state.status,
    lastAnalyzedAt: s.state.lastObservationAt,
    lastAnalyzed: ago(s.state.lastObservationAt),
    lastChangedAt: s.state.lastChangedAt,
    lastChanged: ago(s.state.lastChangedAt),
  };
}

/** Finds a sensor by id or (part of) its name, zone or camera, so "bilen" is enough. */
async function findSensor(orgId: string, query: string): Promise<SensorRow> {
  const all = await sensorsWithState(orgId);
  const q = query.trim().toLowerCase();
  const byId = all.find((s) => s.id === q);
  if (byId) return byId;
  const exact = all.filter((s) => s.name.toLowerCase() === q);
  if (exact.length === 1) return exact[0]!;
  const words = q.split(/\s+/).filter((w) => w.length > 2);
  const hay = (s: SensorRow) => `${s.name} ${s.zone?.name ?? ''} ${s.cameraName} ${s.instruction}`.toLowerCase();
  const partial = all.filter((s) => hay(s).includes(q) || (words.length > 0 && words.every((w) => hay(s).includes(w))));
  if (partial.length === 1) return partial[0]!;
  const names = all.map((s) => `"${s.name}"`).join(', ') || 'inga';
  throw new AppError(
    404,
    'sensor_not_found',
    partial.length > 1
      ? `Flera sensorer matchar "${query}": ${partial.map((s) => `"${s.name}"`).join(', ')}. Ange ett exaktare namn.`
      : `Ingen sensor matchar "${query}". Sensorer: ${names}.`,
  );
}

function text(data: unknown) {
  return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
}

async function run(fn: () => Promise<ReturnType<typeof text> | { content: unknown[] }>) {
  try {
    return (await fn()) as ReturnType<typeof text>;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...text(`Fel: ${message}`), isError: true };
  }
}

function buildServer(orgId: string) {
  const server = new McpServer(
    { name: 'veyra', version: '0.1.0' },
    {
      instructions:
        'Veyra svarar på frågor om den fysiska världen via kameror, t.ex. "står bilen på uppfarten?". ' +
        'Varje sensor är en fråga om en kamerabild. Använd get_sensor_state för att svara; den använder senaste analysen om den är färsk ' +
        'och tar annars en ny bild. Ange alltid hur gammalt svaret är.',
    },
  );

  server.registerTool(
    'list_sensors',
    {
      title: 'Lista sensorer',
      description: 'Lista alla sensorer (frågor som Veyra besvarar från kamerabilder) med senaste värde och hur gammalt det är.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => run(async () => text((await sensorsWithState(orgId)).map(describe))),
  );

  server.registerTool(
    'get_sensor_state',
    {
      title: 'Hämta sensorläge',
      description:
        'Svarar på en sensors fråga, t.ex. om bilen står på uppfarten. Används senaste analysen om den är yngre än max_age_minutes, ' +
        'annars tas en ny bild och analyseras (tar ca 5–20 s och kostar en AI-analys). Sätt fresh=true när användaren vill ha ett svar just nu.',
      inputSchema: {
        sensor: z.string().min(1).describe('Sensorns namn (eller en del av det, t.ex. "bil"), zon, kamera eller id'),
        fresh: z.boolean().default(false).describe('Ta alltid en ny bild och analysera'),
        max_age_minutes: z
          .number()
          .min(0)
          .max(10080)
          .default(DEFAULT_MAX_AGE_MINUTES)
          .describe('Hur gammal senaste analysen får vara innan en ny bild tas'),
      },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ sensor: query, fresh, max_age_minutes }) =>
      run(async () => {
        const sensor = await findSensor(orgId, query);
        const last = sensor.state.lastObservationAt ? new Date(sensor.state.lastObservationAt).getTime() : 0;
        const isFresh = sensor.state.status !== 'unknown' && Date.now() - last <= max_age_minutes * 60_000;
        if (!fresh && isFresh) return text({ source: 'senaste analysen', ...describe(sensor) });

        let result: Awaited<ReturnType<typeof analyzeNow>>;
        try {
          result = await analyzeNow(orgId, sensor.id);
        } catch (err) {
          // Camera offline: the last known answer is still useful, as long as its age is clear.
          if (sensor.state.status === 'unknown') throw err;
          return text({
            source: 'senaste analysen (kunde inte ta ny bild)',
            warning: `Ny bild misslyckades: ${err instanceof Error ? err.message : String(err)}`,
            ...describe(sensor),
          });
        }
        const obs = result.observation;
        const spec = { outputType: sensor.outputType, outputConfig: sensor.outputConfig };
        const [updated] = (await sensorsWithState(orgId, { cameraId: sensor.cameraId })).filter((s) => s.id === sensor.id);
        return text({
          source: 'ny bild just nu',
          ...describe(updated ?? sensor),
          // What this one picture showed; differs from `value` while the change awaits confirmation.
          observation: obs
            ? {
                value: obs.value,
                valueLabel: obs.value === null ? null : formatSensorValue(spec, obs.value),
                status: obs.status,
                reason: obs.reason,
                simulated: obs.simulated,
              }
            : null,
        });
      }),
  );

  server.registerTool(
    'get_snapshot',
    {
      title: 'Visa kamerabild',
      description: 'Hämtar senaste bilden från kameran som en sensor (eller kamera) tittar på, så att du kan se den själv.',
      inputSchema: {
        sensor: z.string().min(1).describe('Sensorns eller kamerans namn'),
        fresh: z.boolean().default(false).describe('Ta en ny bild i stället för att använda senaste'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ sensor: query, fresh }) =>
      run(async () => {
        const cameras = await db.select().from(schema.cameras).where(eq(schema.cameras.organizationId, orgId));
        const cam =
          cameras.find((c) => c.id === query || c.name.toLowerCase() === query.trim().toLowerCase()) ??
          (await loadCamera(orgId, (await findSensor(orgId, query)).cameraId));
        const frame = fresh ? await captureNow(cam, 'manual') : ((await latestFrame(cam.id)) ?? (await captureNow(cam, 'manual')));
        const jpeg = await sharp(await readFrame(frame))
          .resize({ width: 1280, withoutEnlargement: true })
          .jpeg({ quality: 80 })
          .toBuffer();
        return {
          content: [
            { type: 'text' as const, text: `Kamera "${cam.name}", bild tagen ${ago(frame.capturedAt)} (${frame.capturedAt.toISOString()}).` },
            { type: 'image' as const, data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
          ],
        };
      }),
  );

  server.registerTool(
    'recent_events',
    {
      title: 'Senaste händelser',
      description: 'Senaste statusändringarna, t.ex. när bilen kom hem eller när dörren öppnades. Kan filtreras på sensor.',
      inputSchema: {
        sensor: z.string().optional().describe('Begränsa till en sensor (namn eller id)'),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: { readOnlyHint: true },
    },
    ({ sensor: query, limit }) =>
      run(async () => {
        const sensorId = query ? (await findSensor(orgId, query)).id : undefined;
        const { data } = await listEvents(orgId, { limit, sensorId, type: 'state_changed' });
        return text(
          data.map((e) => ({
            sensor: e.sensor?.name ?? null,
            camera: e.cameraName,
            from: e.previousLabel,
            to: e.currentLabel,
            at: e.occurredAt,
            when: ago(e.occurredAt),
          })),
        );
      }),
  );

  return server;
}

/**
 * MCP over Streamable HTTP (stateless) at /mcp, so Claude and other AI clients can ask Veyra directly.
 * Like the rest of the API it has no login; requests from other web origins are refused.
 */
export function mcpRoutes(app: FastifyInstance) {
  app.post('/mcp', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) {
      return reply.code(403).send({ error: { code: 'forbidden_origin', message: 'Anrop från andra webbplatser är inte tillåtna' } });
    }
    const server = buildServer(await instanceId());
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  const notAllowed = { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null };
  app.get('/mcp', async (_req, reply) => reply.code(405).send(notAllowed));
  app.delete('/mcp', async (_req, reply) => reply.code(405).send(notAllowed));
}
