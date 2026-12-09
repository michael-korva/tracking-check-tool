// What a tracking change may not touch unless the team asked for it: the database's shape and the
// server's surface. Models reach for these to make an event "durable" (an outbox table, a new
// route, a new model), and a pull request that does that is not a tracking change any more.
// One rule, used in two places: the working copy refuses the write at once, so the model does not
// spend its budget on a patch nobody would merge, and the checks after the run refuse whatever got
// through another way (a shell command writing the file).
//   always refused: migrations and schema files (SQL, Prisma, Rails, Alembic, Drizzle, Django, Knex),
//                   and route tables (Rails config/routes.rb, Django urls.py)
//   refused when NEW: server routes, controllers, API handlers, database models and entities
const DB_SHAPE = [
  [/(^|\/)(migrations?|migrate)\//i, 'a database migration'],
  [/\.sql$/i, 'an SQL file'],
  [/\.prisma$/i, 'a Prisma schema'],
  [/(^|\/)db\/(schema|structure)\.(rb|sql)$/i, 'the database schema'],
  [/(^|\/)alembic\//i, 'a database migration'],
  [/(^|\/)drizzle\/.*\.(sql|json)$|(^|\/)schema\.(drizzle\.)?ts$/i, 'a database schema'],
  // a route table: any edit to it adds or changes a server route
  [/(^|\/)config\/routes\.rb$|(^|\/)urls\.py$/i, 'a server route'],
];
const NEW_SERVER = [
  [/(^|\/)app\/api\/.*\/route\.[jt]sx?$|(^|\/)pages\/api\//i, 'a new API route'],
  [/(^|\/)(routes?|routers?)\/[^/]+\.(js|ts|mjs|cjs|rb|py|go)$|(^|\/)routes\.(rb|py|ts|js)$/i, 'a new server route'],
  [/(^|\/)controllers?\/|_controller\.(rb|py)$|\.controller\.[jt]s$/i, 'a new controller'],
  [/(^|\/)app\/models\/|(^|\/)models?\/[^/]+\.(rb|py)$|\.(entity|model)\.[jt]s$|(^|\/)entities\//i, 'a new database model'],
];
// a test file in JavaScript, Ruby, Python or Go: the one definition, used by the checks too
export const isTestFile = f => /(^|\/)(__tests__|spec|test|tests)\/|\.(jest|test|spec|clienttest|servertest)\.[jt]sx?$|_spec\.rb$|_test\.(rb|py|go)$/.test(String(f));

// any test, fixture, mock or story path on any platform (Swift/Kotlin test targets included): the one
// wider definition, used wherever a check must leave tests out
export const testPath = f => isTestFile(f) || /(^|\/)(tests?|spec|specs|__tests__|__mocks__|UnitTests|UITests|IntegrationTests|androidTest|testFixtures|fixtures|mocks?)\//i.test(String(f)) || /Tests?\.(swift|kt|java|m)$|_test\.(rs|go|py)$|\.stories\.[jt]sx?$/.test(String(f));
// a file named for tracking (DashboardInteractions.ts, WooAnalyticsStat.swift, pixels.swift)
export const ANALYTICS_FILE = /(analytic|tracking|tracker|telemetry|metric|pixel|interaction)[^/]*$/i;

// null when the path is fine, else a short reason
export function outOfScope(file, { create = false } = {}) {
  const f = String(file || '').replace(/^\.?\/+/, '');
  if (!f || isTestFile(f)) return null;
  for (const [re, what] of DB_SHAPE) if (re.test(f)) return `${what} (${f})`;
  if (create) for (const [re, what] of NEW_SERVER) if (re.test(f)) return `${what} (${f})`;
  return null;
}

export const SCOPE_RULE = 'A tracking change sends the event where this codebase already sends events. It does not add or change database migrations or schema files, and it does not add server routes, controllers or database models.';

export const refusal = why => `not written: this would add ${why}. ${SCOPE_RULE} If counting this truly needs one, stop and say exactly what in "notes"; the team decides.`;

// every edit of a finished change that goes outside the task
export const scopeBreaks = edits => (edits || []).map(e => ({ file: e.file, why: outOfScope(e.file, { create: !!e.create }) })).filter(x => x.why);

// A line that hands a record to analytics (the send itself, in the common shapes).
// Product analytics, plus performance, latency, error and observability telemetry (all in scope).
export const SENDS = /\btrack\w*\s*\(|\bActionType\.|\bpostEvent\s*\(|\banalytics\.\w+\s*\(|\b(capture|metric|logEvent|recordEvent|record\w*Event|reportEvent)\s*\(|\breport\w*Interaction\s*\(|\b(PixelKit|Pixel|DailyPixel|UniquePixel|pixels?)\.fire\w*\s*\(|\bfire\w*Pixel\w*\s*\(|\b\w*Telemetry\w*(\(\))?\.\w+\s*\(|\bGleanMetrics\.|\bcapture(Exception|Message|Error)\s*\(|\brecordError\s*\(|\b(record|report|log|send)(Performance|Timing|Latency|Metric|Duration)\w*\s*\(|\bstart(Span|Transaction)\s*\(|\bsetMeasurement\s*\(|\btelemetry::event!\s*\(/;
// A send, or a hook that sends on its own (useTrackPageView, useTrackRewardsPageView).
export const TRACKING_CALL = new RegExp(`${SENDS.source}|\\buse\\w*Track\\w*\\s*\\(`, 'i');
// Any line about tracking (a send, its builder, its source enum, an analytics import): used to tell a
// tracking-only change from a change to the app.
export const TRACKING_WORDS = /track|analytic|metric|pixel|capture|logEvent|recordEvent|record\w*Event|reportEvent|segment|amplitude|mixpanel|posthog|telemetry|exposure|experiment|EventBuilder|EventSource|eventName|Firebase|Tracks?\b/i;
