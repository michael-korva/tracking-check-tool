// tracking/guide.md: the team's own short, plain-English notes on how this repository tracks things
// (which helper to use, how events are named, what to leave alone). `tc audit` drafts it once from the
// map; after that it belongs to the team and is never overwritten. Every check (#1 new events, #2 A/B
// setup, #3 pull-request check) adds it to its prompt when it is there, and changes nothing when it is not.
import { one } from './definitions.mjs';

export const GUIDE_PATH = 'tracking/guide.md';
export const MAX_GUIDE_CHARS = 4000;
export const GUIDE_HEADING = 'Team tracking guide (from tracking/guide.md — follow these preferences):';

// The guide's text from readFile(GUIDE_PATH), trimmed and capped, or '' when there is none.
export function readGuide(readFile) {
  let text = null;
  try {
    text = readFile(GUIDE_PATH);
  } catch {}
  return String(text ?? '').trim().slice(0, MAX_GUIDE_CHARS).trim();
}

// A prompt with the guide added as its last section; the prompt itself when there is no guide.
export const withGuide = (prompt, guide = '') => (guide ? `${prompt}\n\n${GUIDE_HEADING}\n${guide}` : prompt);

const MAX_ITEMS = 12;
const list = (items, line) => (items || []).filter(Boolean).slice(0, MAX_ITEMS).map(line);

// A first draft, from a map.json (map.mjs): no model call.
export function draftGuide(map) {
  const scope = map?.scope || {};
  const helpers = list(scope.senders, s => `- \`${one(s.name)}\`${s.platform ? ` (${one(s.platform)})` : ''}${s.defined_in ? `, defined in \`${one(s.defined_in)}\`` : ''}${s.name_argument ? `. Event name: ${one(s.name_argument)}.` : ''}`);
  const flags = list(scope.flag_readers, s => `- \`${one(s.name)}\`${s.platform ? ` (${one(s.platform)})` : ''}${s.defined_in ? `, defined in \`${one(s.defined_in)}\`` : ''}`);
  const ignore = list(scope.not_analytics, s => `- ${one(s)}`);
  const lines = [
    '# How this repo tracks things',
    '',
    'Drafted once by the tracking check from the code. It is yours now: edit it freely. Every check reads it, and it is never overwritten.',
    '',
    '## Tracking helpers to use',
    '',
    ...(one(scope.summary) ? [one(scope.summary), ''] : []),
    ...(helpers.length ? helpers : ['None found.']),
    '',
    '## A/B tests and feature flags',
    '',
    ...(one(scope.exposure) ? [one(scope.exposure), ''] : []),
    ...(flags.length ? flags : one(scope.exposure) ? [] : ['None found.']),
    '',
    '## What to ignore',
    '',
    ...(ignore.length ? ignore : ['Nothing noted.']),
    '',
    '## Team notes',
    '',
    'Add your preferences here in plain English, such as the helper to use, how events are named, or server versus client, and every check will follow them.',
    '',
  ];
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}
