// Read-only pull of everything in a PostHog project that READS events: saved insights,
// dashboards, actions, cohorts, experiments and feature flags, plus which events actually arrive.
// Only GET requests on definitions: names of events, charts, dashboards, A/B tests and flags. No person-level
// data and no event contents are read, so a key scoped to read those definitions is enough.
// With --volumes it also runs ONE count query (events per name, last 30 days); that needs a key allowed to run queries.
// Writes one JSON file. The key is read from the environment or an env file and never printed.
// usage: node readers-posthog.mjs [--env <file>] --project <id> [--host https://us.posthog.com] --out <file.json>
import fs from 'node:fs';
import { eventNamesRead } from './agent.mjs';

const arg = n => { const i = process.argv.indexOf('--' + n); return i === -1 ? null : process.argv[i + 1]; };
const host = arg('host') || 'https://us.posthog.com';
const project = arg('project');
const out = arg('out');
const envFile = arg('env');
if (!project || !out) { console.error('need --project --out, and the key in POSTHOG_PERSONAL_API_KEY or in --env <file>'); process.exit(2); }
const line = envFile ? fs.readFileSync(envFile, 'utf8').split('\n').find(l => l.startsWith('POSTHOG_PERSONAL_API_KEY=')) : null;
const key = process.env.POSTHOG_PERSONAL_API_KEY || (line ? line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '') : '');
if (!key) { console.error('no POSTHOG_PERSONAL_API_KEY'); process.exit(2); }
const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
const problems = [];

async function getAll(path) {
  const rows = [];
  let url = host + '/api/projects/' + project + '/' + path;
  for (let page = 0; url && page < 60; page++) {
    const res = await fetch(url, { headers });
    if (!res.ok) { problems.push(path + ': HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160)); return { rows, ok: false }; }
    const data = await res.json();
    rows.push(...(data.results || []));
    url = data.next || null;
  }
  return { rows, ok: true };
}
async function hogql(query) {
  const res = await fetch(host + '/api/projects/' + project + '/query/', { method: 'POST', headers, body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }) });
  if (!res.ok) { problems.push('query: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160)); return null; }
  const d = await res.json();
  return d.results.map(r => Object.fromEntries(d.columns.map((c, i) => [c, r[i]])));
}

// Every event name and action id a saved query refers to, wherever it sits in the JSON.
function refs(node, acc = { events: new Set(), actions: new Set(), allEvents: false }) {
  if (node == null) return acc;
  if (typeof node === 'string') { if (/\bevent\b/i.test(node)) for (const n of eventNamesRead(node)) acc.events.add(n); return acc; }
  if (Array.isArray(node)) { for (const x of node) refs(x, acc); return acc; }
  if (typeof node !== 'object') return acc;
  if (node.kind === 'EventsNode') { if (node.event) acc.events.add(node.event); else acc.allEvents = true; }
  if (node.kind === 'ActionsNode' && node.id != null) acc.actions.add(String(node.id));
  if (Array.isArray(node.events)) for (const e of node.events) if (e && typeof e === 'object') { if (e.id) acc.events.add(String(e.id)); else if (e.id === null) acc.allEvents = true; }
  if (Array.isArray(node.actions)) for (const a of node.actions) if (a && typeof a === 'object' && a.id != null) acc.actions.add(String(a.id));
  if (node.type === 'events' && typeof node.id === 'string') acc.events.add(node.id);
  if (node.type === 'actions' && node.id != null) acc.actions.add(String(node.id));
  if (typeof node.event === 'string' && node.kind !== 'EventsNode') acc.events.add(node.event);
  for (const v of Object.values(node)) refs(v, acc);
  return acc;
}
const flat = r => ({ events: [...r.events].sort(), actions: [...r.actions].sort(), allEvents: r.allEvents });

const [defs, insights, dashboards, actions, cohorts, experiments, flags] = await Promise.all([
  getAll('event_definitions/?limit=500'), getAll('insights/?limit=100&saved=true'), getAll('dashboards/?limit=100'),
  getAll('actions/?limit=200'), getAll('cohorts/?limit=200'), getAll('experiments/?limit=100'), getAll('feature_flags/?limit=200'),
]);
const wantVolumes = process.argv.includes('--volumes');
const arriving = !wantVolumes ? null : await hogql("SELECT event, count() AS n, min(timestamp) AS first_seen, max(timestamp) AS last_seen FROM events WHERE timestamp > now() - INTERVAL 30 DAY GROUP BY event ORDER BY n DESC LIMIT 2000");

const result = {
  pulledAt: new Date().toISOString(), host, project, problems, volumes: wantVolumes && !!arriving,
  complete: { definitions: defs.ok, insights: insights.ok, dashboards: dashboards.ok, actions: actions.ok, cohorts: cohorts.ok, experiments: experiments.ok, flags: flags.ok, arriving: wantVolumes ? !!arriving : 'not asked for' },
  definitions: defs.rows.map(d => ({ name: d.name, last_seen_at: d.last_seen_at, created_at: d.created_at, verified: d.verified ?? null, description: d.description || null })),
  arriving30d: arriving || [],
  actions: actions.rows.filter(a => !a.deleted).map(a => ({ id: String(a.id), name: a.name, ...flat(refs(a.steps)) })),
  insights: insights.rows.filter(i => !i.deleted).map(i => ({ id: i.id, short_id: i.short_id, name: i.name || i.derived_name || '(unnamed)', dashboards: (i.dashboards || []), last_modified_at: i.last_modified_at, last_viewed_at: i.last_viewed_at ?? null, kind: i.query?.source?.kind || i.query?.kind || (i.filters?.insight ?? null), ...flat(refs([i.query, i.filters])) })),
  dashboards: dashboards.rows.filter(d => !d.deleted).map(d => ({ id: d.id, name: d.name, pinned: !!d.pinned, last_accessed_at: d.last_accessed_at ?? null })),
  cohorts: cohorts.rows.filter(c => !c.deleted).map(c => ({ id: c.id, name: c.name, is_static: !!c.is_static, ...flat(refs([c.filters, c.groups, c.query])) })),
  experiments: experiments.rows.filter(e => !e.deleted).map(e => ({ id: e.id, name: e.name, flag: e.feature_flag_key || e.feature_flag?.key || null, start_date: e.start_date, end_date: e.end_date, archived: !!e.archived, ...flat(refs([e.metrics, e.metrics_secondary, e.filters, e.secondary_metrics, e.exposure_criteria])) })),
  flags: flags.rows.filter(f => !f.deleted).map(f => ({ key: f.key, active: !!f.active, rollout: f.rollout_percentage ?? null, variants: (f.filters?.multivariate?.variants || []).map(v => v.key + ':' + v.rollout_percentage), experiment: (f.experiment_set || []).length > 0 })),
};
fs.writeFileSync(out, JSON.stringify(result, null, 1));
const c = result;
console.log(['definitions ' + c.definitions.length, 'arriving(30d) ' + c.arriving30d.length, 'insights ' + c.insights.length, 'dashboards ' + c.dashboards.length, 'actions ' + c.actions.length, 'cohorts ' + c.cohorts.length, 'experiments ' + c.experiments.length, 'flags ' + c.flags.length].join(' | '));
if (problems.length) console.log('PROBLEMS:\n' + problems.join('\n'));
