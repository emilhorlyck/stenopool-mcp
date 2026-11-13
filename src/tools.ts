/**
 * MCP tools over Session. Read-only. There is deliberately no user id parameter
 * (identity comes only from the session), no raw-data tool, and no pump settings:
 * version 1 describes what happened and does not support changing treatment.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  type Period,
  type TimeFilter,
  WEEKDAYS,
  bolusUnits,
  carbEntries,
  coverage,
  coverageWarnings,
  dedupe,
  deviceEventSummary,
  findEpisodes,
  glucosePattern,
  glucoseReadings,
  glucoseStats,
  insulinCarbSummary,
  localParts,
  matchesFilter,
  previousPeriod,
  resolvePeriod,
  timelineGlucose,
  TIME_ZONE,
} from './analytics.ts';
import { ConfigRequiredError, LoginRequiredError, type LoginState, type Session } from './session.ts';
import type { DeviceRecord, RecordType } from './types.ts';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const json = (data: unknown): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
});

const fail = (error: string, message: string, action?: string): ToolResult => ({
  ...json({ error, message, ...(action ? { action } : {}) }),
  isError: true,
});

function errorResult(e: unknown): ToolResult {
  if (e instanceof LoginRequiredError) {
    return fail('login_required', e.message, 'Call `login`, then have the person approve in the MitID app.');
  }
  if (e instanceof ConfigRequiredError) {
    return fail('config_required', e.message, 'See the live mode section of the README.');
  }
  if (e instanceof RangeError) return fail('invalid_period', e.message);
  return fail('request_failed', (e as Error).message ?? String(e));
}

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hour = z.number().int().min(0).max(24);

const periodShape = {
  start: dateField.optional().describe('First local date, YYYY-MM-DD.'),
  end: dateField.optional().describe('Last local date, YYYY-MM-DD. Defaults to today.'),
  days: z.number().int().min(1).max(180).optional().describe('Period length when start is omitted. Default 14.'),
};

const filterShape = {
  hours: z
    .object({ from: hour, to: hour })
    .optional()
    .describe('Local hours; from is inclusive, to exclusive. from > to wraps midnight, so night is {from:22,to:6}.'),
  weekdays: z.array(z.enum(WEEKDAYS)).optional(),
};

const compareShape = {
  compare_to_previous: z.boolean().default(false).describe('Also compute the same-length period just before.'),
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

function describeLogin(s: LoginState): Record<string, unknown> {
  switch (s.state) {
    case 'demo':
      return { ...s, next: 'Demo mode needs no login. All data is synthetic.' };
    case 'waiting_for_app':
      return {
        ...s,
        tell_the_person: `Open the MitID app and approve the login to Stenopool. If the app asks to scan a QR code, open ${s.qrPage} and scan it.${s.otp ? ` The app should show the code ${s.otp}.` : ''}`,
        next: 'Call `login_status` to wait for the approval.',
      };
    default:
      return { ...s };
  }
}

interface Loaded {
  records: DeviceRecord[];
  duplicates_removed: number;
}

async function load(
  session: Session,
  period: Period,
  types: RecordType[],
  now: number,
): Promise<Loaded & { envelope: Record<string, unknown> }> {
  // A coverage figure needs to see every data type, not just the ones this tool reports.
  const wanted = [...new Set<RecordType>([...types, 'cbg', 'smbg', 'basal', 'bolus', 'deviceEvent'])];
  const fetched = await session.withSource((s) =>
    s.fetch({ types: wanted, start: new Date(period.startMs), end: new Date(period.endMs) }),
  );
  const { records, duplicates_removed } = dedupe(fetched);
  const c = coverage(records, period);
  return {
    records,
    duplicates_removed,
    envelope: {
      ...(session.mode === 'demo' ? { data_mode: 'demo', notice: 'SYNTHETIC DATA, not a real person.' } : { data_mode: 'live' }),
      period: { start: period.start, end: period.end, timezone: TIME_ZONE },
      units: 'mmol/L',
      coverage: c,
      warnings: coverageWarnings(c, period, now),
      duplicates_removed,
      metric_definitions: 'stenopool://definitions/v1',
    },
  };
}

const clock = (ms: number) => {
  const p = localParts(ms);
  return `${p.date} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
};

const filterApplied = (f: TimeFilter) => (f.hours || f.weekdays?.length ? f : undefined);

export function registerTools(mcp: McpServer, session: Session, now: () => number = Date.now): void {
  const safe =
    <A>(fn: (args: A) => Promise<ToolResult>) =>
    async (args: A): Promise<ToolResult> => {
      try {
        return await fn(args);
      } catch (e) {
        return errorResult(e);
      }
    };

  mcp.registerResource(
    'metric-definitions',
    'stenopool://definitions/v1',
    { title: 'Metric definitions', mimeType: 'text/markdown' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: DEFINITIONS }] }),
  );

  mcp.registerTool(
    'login',
    {
      title: 'Log in to Stenopool with MitID',
      description:
        'Start a MitID login (live mode). Tries a silent NemLog-in re-login first. If MitID is needed it returns `waiting_for_app` with instructions for the person; then call `login_status`. Demo mode needs no login.',
      inputSchema: { username: z.string().optional().describe('MitID username. Remembered after the first login.') },
    },
    safe(async ({ username }: { username?: string | undefined }) =>
      json(describeLogin(await session.startLogin(username))),
    ),
  );

  mcp.registerTool(
    'login_status',
    {
      title: 'Wait for the MitID login',
      description: 'Report the login state, waiting up to `wait_seconds`. Repeat while `waiting_for_app` or `finishing`.',
      inputSchema: { wait_seconds: z.number().int().min(0).max(55).default(30) },
      annotations: READ_ONLY,
    },
    safe(async ({ wait_seconds }: { wait_seconds: number }) =>
      json(describeLogin(await session.waitForLogin(wait_seconds))),
    ),
  );

  mcp.registerTool(
    'logout',
    {
      title: 'Forget the session',
      description: 'Delete the stored Stenopool and NemLog-in session from this machine.',
      inputSchema: {},
    },
    safe(async () => {
      await session.logout();
      return json(describeLogin(session.status));
    }),
  );

  mcp.registerTool(
    'diagnose_connection',
    {
      title: 'Check the Stenopool connection',
      description: 'Report whether configuration is set and which API endpoints answer. Returns status codes only, never health data.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    safe(async () => json(await session.diagnose())),
  );

  mcp.registerTool(
    'get_data_coverage',
    {
      title: 'Check how complete the data is',
      description: 'Days covered, sensor use, last data per device and gaps. Use for "are my data up to date?", and before trusting a surprising result.',
      inputSchema: periodShape,
      annotations: READ_ONLY,
    },
    safe(async (args: { start?: string | undefined; end?: string | undefined; days?: number | undefined }) => {
      const t = now();
      const period = resolvePeriod(args, t);
      const { records, envelope } = await load(session, period, ['upload'], t);
      const devices = new Map<string, { last: number; readings: number }>();
      for (const r of records) {
        if (!r.deviceId || r.type === 'upload') continue;
        const d = devices.get(r.deviceId) ?? { last: 0, readings: 0 };
        d.last = Math.max(d.last, Date.parse(r.time));
        d.readings++;
        devices.set(r.deviceId, d);
      }
      return json({
        ...envelope,
        result: {
          devices: [...devices].map(([device_id, d]) => ({ device_id, last_data: clock(d.last), records: d.readings })),
        },
      });
    }),
  );

  mcp.registerTool(
    'list_devices',
    {
      title: 'List devices',
      description: 'Devices with data in a period, including model and type where known.',
      inputSchema: periodShape,
      annotations: READ_ONLY,
    },
    safe(async (args: { start?: string | undefined; end?: string | undefined; days?: number | undefined }) => {
      const t = now();
      const period = resolvePeriod(args, t);
      const { records, envelope } = await load(session, period, ['upload'], t);
      const devices = new Map<string, DeviceRecord>();
      for (const r of records) if (r.type === 'upload' && r.deviceId) devices.set(r.deviceId, r);
      return json({
        ...envelope,
        result: [...devices].map(([device_id, r]) => ({
          device_id,
          model: r.deviceModel,
          manufacturers: r.deviceManufacturers,
          tags: r.deviceTags,
        })),
      });
    }),
  );

  mcp.registerTool(
    'get_glucose_summary',
    {
      title: 'Summarise glucose',
      description: 'Time in range, tight range, below and above range, mean, GMI and variability for a period, optionally for certain hours or weekdays and against the previous period.',
      inputSchema: { ...periodShape, ...filterShape, ...compareShape },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const t = now();
      const period = resolvePeriod(args, t);
      const filter: TimeFilter = { hours: args.hours, weekdays: args.weekdays };
      const { records, envelope } = await load(session, period, ['cbg'], t);
      const stats = (rs: DeviceRecord[]) => glucoseStats(glucoseReadings(rs).filter((r) => matchesFilter(r.ms, filter)));
      let previous: Record<string, unknown> | undefined;
      if (args.compare_to_previous) {
        const before = previousPeriod(period);
        const loaded = await load(session, before, ['cbg'], t);
        previous = { period: loaded.envelope.period, coverage: loaded.envelope.coverage, warnings: loaded.envelope.warnings, result: stats(loaded.records) };
      }
      return json({
        ...envelope,
        filter: filterApplied(filter),
        result: stats(records),
        ...(previous ? { previous } : {}),
      });
    }),
  );

  mcp.registerTool(
    'get_glucose_pattern',
    {
      title: 'Find daily or weekly glucose patterns',
      description: 'Median and percentile bands by hour of day or by weekday, with the highest and lowest buckets. Use for "when am I usually highest?".',
      inputSchema: { ...periodShape, bucket: z.enum(['hour', 'weekday']).default('hour') },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const t = now();
      const period = resolvePeriod(args, t);
      const { records, envelope } = await load(session, period, ['cbg'], t);
      return json({ ...envelope, result: glucosePattern(glucoseReadings(records), args.bucket) });
    }),
  );

  mcp.registerTool(
    'find_glucose_episodes',
    {
      title: 'Find low or high episodes',
      description: 'Lows or highs lasting at least `min_minutes`, with start, duration and extreme value. Episodes are filtered by when they start. Defaults: low below 3.9, high above 13.9.',
      inputSchema: {
        ...periodShape,
        ...filterShape,
        kind: z.enum(['low', 'high']),
        threshold: z.number().min(2).max(25).optional().describe('mmol/L.'),
        min_minutes: z.number().int().min(5).max(480).default(15),
        limit: z.number().int().min(1).max(100).default(30),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const t = now();
      const period = resolvePeriod(args, t);
      const filter: TimeFilter = { hours: args.hours, weekdays: args.weekdays };
      const { records, envelope } = await load(session, period, ['cbg'], t);
      const threshold = args.threshold ?? (args.kind === 'low' ? 3.9 : 13.9);
      const all = findEpisodes(glucoseReadings(records), { kind: args.kind, threshold, minMinutes: args.min_minutes })
        .filter((e) => matchesFilter(e.startMs, filter))
        .reverse();
      return json({
        ...envelope,
        filter: filterApplied(filter),
        result: {
          kind: args.kind,
          threshold,
          count: all.length,
          truncated: all.length > args.limit,
          episodes: all.slice(0, args.limit).map((e) => ({
            start: clock(e.startMs),
            duration_minutes: Math.round((e.endMs - e.startMs) / 60_000),
            extreme: e.extreme,
            ended_by_data_gap: e.endedByDataGap,
          })),
        },
      });
    }),
  );

  mcp.registerTool(
    'get_insulin_carb_summary',
    {
      title: 'Summarise insulin and carbs',
      description: 'Average logged daily insulin, basal and bolus split, and carbs. Descriptive only. Pen users may have no basal data, so check `has_basal_data`.',
      inputSchema: { ...periodShape, ...filterShape, ...compareShape },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const t = now();
      const period = resolvePeriod(args, t);
      const filter: TimeFilter = { hours: args.hours, weekdays: args.weekdays };
      const types: RecordType[] = ['basal', 'bolus', 'wizard', 'food'];
      const { records, envelope } = await load(session, period, types, t);
      let previous: Record<string, unknown> | undefined;
      if (args.compare_to_previous) {
        const before = previousPeriod(period);
        const loaded = await load(session, before, types, t);
        previous = { period: loaded.envelope.period, result: insulinCarbSummary(loaded.records, before, filter) };
      }
      return json({
        ...envelope,
        filter: filterApplied(filter),
        result: insulinCarbSummary(records, period, filter),
        ...(previous ? { previous } : {}),
      });
    }),
  );

  mcp.registerTool(
    'get_device_events',
    {
      title: 'List device events',
      description: 'Pump alarms, site and reservoir changes and calibrations, with counts and the average days between infusion set changes.',
      inputSchema: {
        ...periodShape,
        kinds: z.array(z.enum(['alarm', 'calibration', 'reservoir_change', 'site_change', 'tubing_prime'])).optional(),
        limit: z.number().int().min(1).max(100).default(50),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const t = now();
      const period = resolvePeriod(args, t);
      const { records, envelope } = await load(session, period, ['deviceEvent'], t);
      const summary = deviceEventSummary(records);
      const selected = summary.events.filter((e) => !args.kinds?.length || args.kinds.includes(e.kind as never)).reverse();
      return json({
        ...envelope,
        result: {
          counts: summary.counts,
          avg_days_between_infusion_set_changes: summary.avg_days_between_infusion_set_changes,
          truncated: selected.length > args.limit,
          events: selected.slice(0, args.limit).map((e) => ({ kind: e.kind, time: clock(e.ms), detail: e.detail })),
        },
      });
    }),
  );

  mcp.registerTool(
    'get_day_timeline',
    {
      title: 'Show one day',
      description: 'One day in order: glucose in time slots, boluses, carbs and device events. Use for "what happened last Tuesday?".',
      inputSchema: {
        date: dateField.describe('Local date, YYYY-MM-DD.'),
        resolution_minutes: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(30),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ date, resolution_minutes }: { date: string; resolution_minutes: 15 | 30 | 60 }) => {
      const t = now();
      const period = resolvePeriod({ start: date, end: date }, t);
      if (date > localParts(t).date) {
        return fail('invalid_period', 'That date is in the future');
      }
      const { records, envelope } = await load(session, period, ['cbg', 'bolus', 'wizard', 'food', 'deviceEvent'], t);
      const time = (ms: number) => clock(ms).slice(11);
      const within = (ms: number) => ms >= period.startMs && ms < period.endMs;
      return json({
        ...envelope,
        result: {
          glucose: timelineGlucose(glucoseReadings(records), resolution_minutes),
          boluses: records
            .filter((r) => r.type === 'bolus' && within(Date.parse(r.time)))
            .map((r) => ({ time: time(Date.parse(r.time)), units: bolusUnits(r) })),
          carbs: carbEntries(records)
            .filter((c) => within(c.ms))
            .map((c) => ({ time: time(c.ms), grams: c.grams })),
          device_events: deviceEventSummary(records).events.map((e) => ({ kind: e.kind, time: time(e.ms), detail: e.detail })),
        },
      });
    }),
  );
}

export const INSTRUCTIONS = `Diabetes device data for the signed-in person only, from Stenopool (Steno Diabetes Center Copenhagen), or synthetic data when data_mode is "demo".

Rules for answering:
- Use the numbers the tools return. Do not calculate health metrics yourself.
- Say which period an answer covers. Read coverage and warnings first; if data is missing or old, say so before giving conclusions.
- If data_mode is "demo", say that the data is synthetic.
- Describe what the data shows. Never recommend an insulin dose, a change to pump settings, or a treatment change. For questions like "how much should I take?", say this can't answer that and refer the person to their care team. In an emergency, they should follow their own treatment plan or call 112.
- A pattern in the data does not show its cause.
- This is personal health data: show it to the person, and do not copy it anywhere else unless they ask.
- If a tool returns login_required, call login and relay the instructions; the person must approve in the MitID app themselves.`;

const DEFINITIONS = `# Metric definitions (v1)

Glucose is mmol/L and times are local to ${TIME_ZONE}. Percentages are shares of CGM readings. Fingerstick readings are excluded.

| Metric | Definition |
|---|---|
| tir_3_9_10_pct | 3.9 to 10.0 inclusive |
| tight_3_9_7_8_pct | 3.9 to 7.8 inclusive |
| below_3_9_pct | Under 3.9, includes very low |
| very_low_below_3_0_pct | Under 3.0 |
| above_10_pct | Over 10.0, includes very high |
| very_high_above_13_9_pct | Over 13.9 |
| gmi_mmol_mol | 12.71 + 4.70587 x mean glucose |
| gmi_pct | gmi_mmol_mol x 0.09148 + 2.152 |
| cv_pct | Standard deviation / mean x 100 |
| cgm_active_pct | CGM readings / readings expected in the period |

An episode lasts until glucose has been back in range for 15 minutes or the data stops for over 30 minutes.

Stenopool's own reports may calculate some of these differently.
`;
