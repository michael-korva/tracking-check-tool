// Who reads each event. Takes the file readers-posthog.mjs writes and answers, for any event name:
// which saved charts, dashboards, cohorts and A/B tests read it, and whether it is arriving.
// No model, no network. Used by the pull-request check and by the "what is already dark" list.
//
//   node readers.mjs dark <readers.json>                 events a chart reads that are not arriving
//   node readers.mjs join <readers.json> <scan.json>     the same, plus a comparison with a code event list
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const loadReaders = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// event name -> { charts, cohorts, experiments, n30, last_seen, known }
export function readerIndex(readers) {
  const dash = new Map((readers.dashboards || []).map(d => [d.id, d]));
  const actions = new Map((readers.actions || []).map(a => [a.id, a]));
  const defs = new Map((readers.definitions || []).map(d => [d.name, d]));
  const arriving = new Map((readers.arriving30d || []).map(r => [r.event, r]));
  // Counts are optional: pulling them needs a key that can run queries. Without them, "is it arriving"
  // comes from the date each event was last seen, which a definitions-only key can read.
  const counted = readers.volumes !== false && (readers.arriving30d || []).length > 0;
  const cutoff = new Date(new Date(readers.pulledAt || Date.now()).getTime() - 30 * 86400000).toISOString();
  const index = new Map();
  const at = name => {
    if (!index.has(name)) {
      const last = arriving.get(name)?.last_seen || defs.get(name)?.last_seen_at || null;
      index.set(name, { event: name, charts: [], cohorts: [], experiments: [], n30: counted ? arriving.get(name)?.n || 0 : null, arriving: counted ? arriving.has(name) : !!last && String(last) >= cutoff, last_seen: last, known: defs.has(name) || arriving.has(name) });
    }
    return index.get(name);
  };
  // A chart can name an event directly or through a saved action that wraps events.
  const eventsOf = item => [...new Set([...(item.events || []), ...(item.actions || []).flatMap(id => actions.get(String(id))?.events || [])])];
  for (const i of readers.insights || []) {
    const chart = {
      name: i.name,
      url: i.short_id ? `${readers.host}/project/${readers.project}/insights/${i.short_id}` : null,
      dashboards: (i.dashboards || []).map(id => dash.get(id)).filter(Boolean).map(d => ({ name: d.name, pinned: !!d.pinned })),
    };
    for (const ev of eventsOf(i)) at(ev).charts.push(chart);
  }
  for (const c of readers.cohorts || []) for (const ev of eventsOf(c)) at(ev).cohorts.push({ name: c.name });
  for (const e of readers.experiments || []) {
    const running = !!e.start_date && !e.end_date && !e.archived;
    for (const ev of eventsOf(e)) at(ev).experiments.push({ name: e.name, flag: e.flag, running });
  }
  for (const name of new Set([...defs.keys(), ...arriving.keys()])) at(name);
  return index;
}

// Known event names that appear in a piece of text as whole words. Longest first, so that
// "signup_completed_v2" is not also reported as "signup_completed".
export function eventsIn(text, index) {
  const found = [];
  let rest = String(text || '');
  for (const name of [...index.keys()].sort((a, b) => b.length - a.length)) {
    if (name.length < 4) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^A-Za-z0-9_$])${esc}($|[^A-Za-z0-9_$])`, 'g');
    if (re.test(rest)) {
      found.push(name);
      rest = rest.replace(new RegExp(esc, 'g'), ' ');
    }
  }
  return found;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// One plain sentence about who reads an event, and the facts behind it. Says only what the pull shows.
export function describeReaders(entry) {
  if (!entry) return null;
  const pinned = [...new Set(entry.charts.flatMap(c => c.dashboards.filter(d => d.pinned).map(d => d.name)))];
  const boards = [...new Set(entry.charts.flatMap(c => c.dashboards.map(d => d.name)))];
  const running = entry.experiments.filter(e => e.running);
  const parts = [];
  if (entry.charts.length) parts.push(`${plural(entry.charts.length, 'saved chart')} read${entry.charts.length === 1 ? 's' : ''} it${boards.length ? `, on ${boards.map(b => `"${b}"`).join(' and ')}${pinned.length ? ' (pinned)' : ''}` : ''}`);
  if (running.length) parts.push(`${plural(running.length, 'running A/B test')} use${running.length === 1 ? 's' : ''} it (${running.map(e => `"${e.name}"`).join(', ')})`);
  else if (entry.experiments.length) parts.push(`${plural(entry.experiments.length, 'finished A/B test')} used it`);
  if (entry.cohorts.length) parts.push(`${plural(entry.cohorts.length, 'saved group of users')} ${entry.cohorts.length === 1 ? 'is' : 'are'} built on it`);
  const volume = entry.n30 ? `It arrived ${entry.n30.toLocaleString('en-US')} times in the last 30 days.` : entry.arriving ? `It is arriving (last seen ${String(entry.last_seen).slice(0, 10)}).` : entry.last_seen ? `Nothing has arrived in the last 30 days (last seen ${String(entry.last_seen).slice(0, 10)}).` : 'There is no record of it ever arriving.';
  return { sentence: `${parts.length ? parts.join('; ') + '.' : 'No saved chart, A/B test or group reads it.'} ${volume}`, readers: entry.charts.length + entry.experiments.length + entry.cohorts.length, running_tests: running.length, pinned: pinned.length > 0 };
}

// A tool a model can call during a check: who reads this event?
export function readerTool(index) {
  return {
    impl: {
      who_reads({ event }) {
        const name = String(event || '').trim();
        const entry = index.get(name);
        if (!entry) return `"${name}" is not known to the analytics tool: no chart, A/B test or group reads it and it has never arrived under that exact name. Check the spelling against the code; names are case-sensitive.`;
        const d = describeReaders(entry);
        const charts = entry.charts.slice(0, 12).map(c => `- chart "${c.name}"${c.dashboards.length ? ` on ${c.dashboards.map(x => `"${x.name}"${x.pinned ? ' (pinned)' : ''}`).join(', ')}` : ''}`);
        const tests = entry.experiments.map(e => `- A/B test "${e.name}"${e.running ? ' (running now)' : ' (finished)'}`);
        return [`${name}: ${d.sentence}`, ...charts, ...tests].join('\n');
      },
    },
    defs: [{ type: 'function', function: { name: 'who_reads', description: "Look an event up in the team's analytics tool: which saved charts, dashboards, A/B tests and saved groups of users read it, and whether it is arriving. Give the exact event name as the code sends it.", parameters: { type: 'object', properties: { event: { type: 'string' } }, required: ['event'] } } }],
  };
}

// Events something reads that are not arriving: split into "stopped" and "never arrived".
export function dark(index) {
  const rows = [...index.values()].filter(e => e.charts.length + e.experiments.length + e.cohorts.length > 0 && !e.arriving);
  return {
    stopped: rows.filter(e => e.last_seen).sort((a, b) => String(b.last_seen).localeCompare(String(a.last_seen))),
    never: rows.filter(e => !e.last_seen).sort((a, b) => a.event.localeCompare(b.event)),
  };
}

function main() {
  const [cmd, readersFile, scanFile] = process.argv.slice(2);
  if (!['dark', 'join'].includes(cmd) || !readersFile || (cmd === 'join' && !scanFile)) {
    console.error('usage: readers.mjs dark <readers.json> | join <readers.json> <scan.json>');
    process.exit(2);
  }
  const readers = loadReaders(readersFile);
  const index = readerIndex(readers);
  const d = dark(index);
  const line = e => `  ${e.event}: ${describeReaders(e).sentence}`;
  console.log(`Read by something, and stopped arriving (${d.stopped.length}):`);
  for (const e of d.stopped) console.log(line(e));
  console.log(`\nRead by something, and never arrived (${d.never.length}):`);
  for (const e of d.never) console.log(line(e));
  const unread = [...index.values()].filter(e => e.arriving && !e.event.startsWith('$') && !e.charts.length && !e.experiments.length && !e.cohorts.length);
  console.log(`\nArriving, and read by nothing saved (${unread.length}): ${unread.map(e => e.event).join(', ')}`);
  if (cmd === 'join') {
    const scan = JSON.parse(fs.readFileSync(scanFile, 'utf8'));
    const live = new Map(scan.events.map(e => [e.name, (e.senders || []).filter(s => !s.includes('(test or dev)')).length]));
    const sentNotArriving = [...live].filter(([n, k]) => k > 0 && index.has(n) && !index.get(n).arriving).map(([n]) => n);
    const arrivingNotInCode = [...index.values()].filter(e => e.arriving && !e.event.startsWith('$') && !live.has(e.event)).map(e => e.event);
    console.log(`\nKnown to the analytics tool, has a sender in the scanned code, nothing arriving (${sentNotArriving.length}): ${sentNotArriving.join(', ')}`);
    console.log(`\nArriving, and not in the scanned code (${arrivingNotInCode.length}; other branches and apps can send these): ${arrivingNotInCode.join(', ')}`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
