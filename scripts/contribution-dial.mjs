#!/usr/bin/env node
// Contribution dial: renders a flat radial chart of the last year of GitHub
// contributions as a self-contained, animated SVG.
//
// Node 20+. No dependencies.
//
// Usage:
//   GITHUB_TOKEN=... USERNAME=Eng-AbdulrahmanAhmed node scripts/contribution-dial.mjs
//   node scripts/contribution-dial.mjs --input saved-contributions.json
//
// Options:
//   --input <file>  Read saved JSON instead of calling the GitHub GraphQL API.
//                   Accepts either a raw GraphQL response (or its data payload)
//                   or { "days": [{ "date": "YYYY-MM-DD", "count": 12 }, ...] }.
//                   "contributionCount" is accepted in place of "count".
//   --out <file>    Output path. Defaults to assets/contributions.svg next to
//                   this script.
//   --help          Show this help.
//
// On any API or input error the script exits non-zero and leaves the existing
// output file untouched.

import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.resolve(SCRIPT_DIR, '..', 'assets', 'contributions.svg');
const GRAPHQL_ENDPOINT = 'https://api.github.com/graphql';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 86400000;

const WIDTH = 900;
const HEIGHT = 520;
const CX = 286;
const CY = 288;
const R_BASE = 94;
const R_INNER = 92;
const R_OUTER = 180;
const R_LABEL = 205;
const GAP_DEG = 12;
const L_MIN = 12;
const L_MAX = R_OUTER - R_BASE; // 86
const HAND_TRAIL_DEG = 34;

const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const C = {
  bg: '#0d1117',
  border: '#30363d',
  surface: '#111820',
  disc: '#0f151d',
  text: '#e6edf3',
  soft: '#c9d1d9',
  muted: '#8b949e',
  faint: '#27313d',
  amber: '#ffb454',
  teal: '#4fd6be',
};
const RAMP = ['#75522a', '#a06b30', '#cc8639', '#eda447', '#ffb454'];
const RAMP_CUTS = [0.26, 0.36, 0.48, 0.70];

function printHelp() {
  console.log(`Contribution dial renderer

  node scripts/contribution-dial.mjs [--input <json>] [--out <file>]

Environment (when --input is not given):
  GITHUB_TOKEN  Token with read access to the GitHub GraphQL API
  USERNAME      GitHub login to chart
`);
}

function parseArgs(argv) {
  const opts = { input: null, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--input') {
      const value = argv[++i];
      if (!value) throw new Error('--input needs a file path');
      opts.input = value;
    } else if (arg.startsWith('--input=')) {
      opts.input = arg.slice('--input='.length);
      if (!opts.input) throw new Error('--input needs a file path');
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out needs a file path');
      opts.out = path.resolve(value);
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value) throw new Error('--out needs a file path');
      opts.out = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function isValidDateString(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function ymdToUtc(date) {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function normalizeDays(rawDays) {
  if (!Array.isArray(rawDays)) throw new Error('Contribution data has no days array');
  const byDate = new Map();
  for (const entry of rawDays) {
    if (!entry || typeof entry !== 'object') throw new Error('Contribution day must be an object');
    const date = entry.date;
    const count = entry.count ?? entry.contributionCount;
    if (!isValidDateString(date)) throw new Error(`Invalid date in contribution data: ${JSON.stringify(date)}`);
    if (!Number.isInteger(count) || count < 0 || count > 100000000) {
      throw new Error(`Invalid contribution count for ${date}: ${JSON.stringify(count)}`);
    }
    if (byDate.has(date)) throw new Error(`Duplicate date in contribution data: ${date}`);
    byDate.set(date, count);
  }
  if (byDate.size === 0) throw new Error('Contribution data contains no days');
  return [...byDate.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

function calendarFromGraphQL(raw) {
  const calendars = [
    raw?.data?.user?.contributionsCollection?.contributionCalendar,
    raw?.user?.contributionsCollection?.contributionCalendar,
    raw?.contributionsCollection?.contributionCalendar,
    raw?.contributionCalendar,
  ].filter(Boolean);
  for (const calendar of calendars) {
    if (!Array.isArray(calendar.weeks)) continue;
    const rawDays = [];
    for (const week of calendar.weeks) {
      for (const day of week?.contributionDays ?? []) {
        rawDays.push({ date: day.date, count: day.contributionCount });
      }
    }
    const reportedTotal = Number.isFinite(calendar.totalContributions) ? calendar.totalContributions : null;
    return { days: normalizeDays(rawDays), reportedTotal };
  }
  return null;
}

function extractInput(raw) {
  if (Array.isArray(raw)) {
    return { days: normalizeDays(raw), reportedTotal: null };
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error('Contribution JSON must be an object or array');
  }
  const fromGraphQL = calendarFromGraphQL(raw);
  if (fromGraphQL) return fromGraphQL;
  if (Array.isArray(raw.days)) {
    let reportedTotal = null;
    if (Number.isFinite(raw.totalContributions)) reportedTotal = raw.totalContributions;
    else if (Number.isFinite(raw.pageTotal)) reportedTotal = raw.pageTotal;
    return { days: normalizeDays(raw.days), reportedTotal };
  }
  throw new Error('Unrecognised contribution JSON: expected a GitHub GraphQL response or { "days": [...] }');
}

async function fetchContributions() {
  const token = process.env.GITHUB_TOKEN;
  const username = (process.env.USERNAME || '').trim().replace(/^@/, '');
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  if (!username) throw new Error('USERNAME is not set');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(username)) {
    throw new Error(`USERNAME is not a valid GitHub login: ${JSON.stringify(username)}`);
  }

  const query = `query ContributionDial($login: String!) {
  user(login: $login) {
    contributionsCollection {
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
  }
}`;

  let response;
  try {
    response = await fetch(GRAPHQL_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'contribution-dial',
        Accept: 'application/json',
      },
      body: JSON.stringify({ query, variables: { login: username } }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new Error(`GitHub GraphQL request failed: ${err?.message || err}`);
  }

  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`GitHub GraphQL returned ${response.status} with a non-JSON body`);
  }
  if (!response.ok) {
    const detail = payload?.message || payload?.errors?.[0]?.message || 'request failed';
    throw new Error(`GitHub GraphQL returned ${response.status}: ${detail}`);
  }
  if (Array.isArray(payload?.errors) && payload.errors.length) {
    throw new Error(`GitHub GraphQL error: ${payload.errors.map((e) => e.message).join('; ')}`);
  }
  if (!payload?.data?.user) {
    throw new Error(`GitHub user not found: ${username}`);
  }
  const calendar = calendarFromGraphQL(payload);
  if (!calendar) throw new Error('GitHub GraphQL response did not include a contribution calendar');
  return calendar;
}

function computeStats(days) {
  let total = 0;
  let activeDays = 0;
  let best = null;
  let run = { length: 0, start: null, prevUtc: null };
  let longest = { length: 0, start: null, end: null };

  for (const { date, count } of days) {
    total += count;
    if (count <= 0) {
      run = { length: 0, start: null, prevUtc: null };
      continue;
    }
    activeDays += 1;
    if (!best || count > best.count) best = { date, count };

    const utc = ymdToUtc(date);
    if (run.length > 0 && utc - run.prevUtc === DAY_MS) {
      run.length += 1;
    } else {
      run = { length: 1, start: date };
    }
    run.prevUtc = utc;
    if (run.length > longest.length) {
      longest = { length: run.length, start: run.start, end: date };
    }
  }
  return { total, activeDays, totalDays: days.length, best, longest };
}

function fmtNumber(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtDay(date) {
  const [y, m, d] = date.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

function fmtRange(streak) {
  if (!streak.length) return 'No active days yet';
  const [y1, m1, d1] = streak.start.split('-').map(Number);
  const [y2, m2, d2] = streak.end.split('-').map(Number);
  if (y1 === y2 && m1 === m2) return `${MONTHS[m1 - 1]} ${d1} to ${d2}, ${y1}`;
  if (y1 === y2) return `${MONTHS[m1 - 1]} ${d1} to ${MONTHS[m2 - 1]} ${d2}, ${y1}`;
  return `${MONTHS[m1 - 1]} ${d1}, ${y1} to ${MONTHS[m2 - 1]} ${d2}, ${y2}`;
}

function f(n, digits = 2) {
  const v = Number(n.toFixed(digits));
  return Object.is(v, -0) ? '0' : String(v);
}

function monthGroups(days) {
  const groups = [];
  for (let i = 0; i < days.length; i++) {
    const key = days[i].date.slice(0, 7);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.len += 1;
    else groups.push({ key, start: i, len: 1 });
  }
  return groups;
}

function renderSvg(days, stats) {
  const n = days.length;
  const maxCount = Math.max(...days.map((d) => d.count));
  const sqrtMax = Math.sqrt(maxCount);
  const stepDeg = (360 - GAP_DEG) / Math.max(n, 1);
  const bestIndex = stats.best ? days.findIndex((d) => d.date === stats.best.date) : -1;

  const angleFor = (i) => -90 + GAP_DEG / 2 + (i + 0.5) * stepDeg;
  const point = (i, radius) => {
    const rad = (angleFor(i) * Math.PI) / 180;
    return [CX + radius * Math.cos(rad), CY + radius * Math.sin(rad)];
  };
  const rampColor = (count) => {
    if (maxCount <= 0) return RAMP[0];
    const t = Math.sqrt(count) / sqrtMax;
    for (let i = 0; i < RAMP_CUTS.length; i++) {
      if (t < RAMP_CUTS[i]) return RAMP[i];
    }
    return RAMP[RAMP.length - 1];
  };

  const spokes = [];
  for (let i = 0; i < n; i++) {
    const { date, count } = days[i];
    const isBest = i === bestIndex && count > 0;
    let len;
    let color;
    let width;
    if (count <= 0) {
      len = 4.5;
      color = C.faint;
      width = 1.3;
    } else {
      const t = maxCount <= 1 ? 1 : (Math.sqrt(count) - 1) / (sqrtMax - 1);
      len = L_MIN + (L_MAX - L_MIN) * Math.max(0, Math.min(1, t));
      color = isBest ? C.teal : rampColor(count);
      width = isBest ? 2.8 : 1.9;
    }
    const [x1, y1] = point(i, R_BASE);
    const [x2, y2] = point(i, R_BASE + len);
    const delay = f(i * 2.4, 1);
    spokes.push(
      `<line class="spoke" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" stroke="${color}" stroke-width="${width}" ` +
        `data-date="${date}" data-count="${count}" style="--len:${f(len)}px;animation-delay:${delay}ms"/>`
    );
  }

  // Month labels: full-ish months only (skip short partial boundary months).
  const groups = monthGroups(days);
  let labeled = groups.filter((g) => g.len >= 14);
  if (!labeled.length) labeled = groups;
  const monthLabels = labeled.slice(0, 12).map((g) => {
    const mid = g.start + (g.len - 1) / 2;
    const [x, y] = point(mid, R_LABEL);
    const name = MONTHS[Number(g.key.slice(5, 7)) - 1];
    return `<text x="${f(x)}" y="${f(y + 5)}" text-anchor="middle" class="mono month" font-size="14" font-weight="600" letter-spacing=".8" fill="#9aa5b1">${name}</text>`;
  });

  // Soft radar hand: annular wedge from -34deg to 0deg, pivoting at (CX, CY).
  const radTrail = (-HAND_TRAIL_DEG * Math.PI) / 180;
  const trail = (r) => [CX + r * Math.cos(radTrail), CY + r * Math.sin(radTrail)];
  const [ix, iy] = trail(R_INNER);
  const [ox, oy] = trail(R_OUTER);
  const wedgePath =
    `M ${f(ix)} ${f(iy)} L ${f(ox)} ${f(oy)} ` +
    `A ${R_OUTER} ${R_OUTER} 0 0 1 ${f(CX + R_OUTER)} ${CY} ` +
    `L ${f(CX + R_INNER)} ${CY} A ${R_INNER} ${R_INNER} 0 0 0 ${f(ix)} ${f(iy)} Z`;

  // Centre statistics.
  const totalStr = fmtNumber(stats.total);
  const totalSize = totalStr.length <= 4 ? 48 : totalStr.length === 5 ? 42 : totalStr.length === 6 ? 36 : 30;

  // Right-hand cards.
  const cardX = 552;
  const cardW = 316;
  const cardPad = 20;
  const textX = cardX + cardPad;
  const barX = cardX + cardPad;
  const barW = cardW - cardPad * 2;

  const bestDate = stats.best ? fmtDay(stats.best.date) : 'No active days yet';
  const bestCount = stats.best ? stats.best.count : 0;
  const bestCountStr = fmtNumber(bestCount);
  const bestLabelX = textX + bestCountStr.length * 31 + 10;

  const activePct = stats.totalDays > 0 ? stats.activeDays / stats.totalDays : 0;
  const activeBarW = Math.max(0, Math.min(barW, barW * activePct));
  const activeLabelX = textX + fmtNumber(stats.activeDays).length * 29 + 10;

  const streakStr = fmtNumber(stats.longest.length);
  const streakLabelX = textX + streakStr.length * 29 + 10;
  const streakWord = stats.longest.length === 1 ? 'day' : 'days';

  const css = `
text { -webkit-font-smoothing: antialiased; }
.sans { font-family: ${SANS}; }
.mono { font-family: ${MONO}; }
.panel { fill: ${C.bg}; stroke: ${C.border}; stroke-width: 1; }
.node { fill: ${C.surface}; stroke: ${C.border}; stroke-width: 1.2; }

.spoke {
  stroke-linecap: round;
  stroke-dasharray: var(--len) var(--len);
  stroke-dashoffset: 0;
  animation: grow .55s cubic-bezier(.2, .7, .2, 1) both;
}
@keyframes grow {
  from { stroke-dashoffset: var(--len); }
  to { stroke-dashoffset: 0; }
}

.hand {
  transform-box: view-box;
  transform-origin: ${CX}px ${CY}px;
  animation: sweep 12s linear 1.5s infinite;
}
@keyframes sweep {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .spoke { animation: none !important; stroke-dashoffset: 0 !important; }
  .hand { animation: none !important; transform: none !important; }
}
`;

  const desc =
    `Flat radial contribution dial for the last 12 months. One thin spoke per day, one for each of ${n} days, ` +
    `with length scaled by the square root of the contribution count. ${fmtNumber(stats.total)} contributions in total, ` +
    `${fmtNumber(stats.activeDays)} active days out of ${fmtNumber(stats.totalDays)}, busiest day ${bestDate} with ${fmtNumber(bestCount)} contributions, ` +
    `and a longest streak of ${fmtNumber(stats.longest.length)} ${streakWord}. Amber spokes show active days by intensity; the busiest day is teal.`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="dialTitle dialDesc">
  <title id="dialTitle">Contribution dial: ${fmtNumber(stats.total)} contributions in the last 12 months</title>
  <desc id="dialDesc">${desc}</desc>
  <style><![CDATA[
${css.trim()}
]]></style>
  <defs>
    <linearGradient id="handGrad" gradientUnits="userSpaceOnUse" x1="${CX}" y1="${CY}" x2="${CX + R_OUTER}" y2="${CY}">
      <stop offset="0" stop-color="${C.amber}" stop-opacity="0"/>
      <stop offset=".55" stop-color="${C.amber}" stop-opacity=".04"/>
      <stop offset="1" stop-color="${C.amber}" stop-opacity=".16"/>
    </linearGradient>
  </defs>

  <rect class="panel" x="0.5" y="0.5" width="${WIDTH - 1}" height="${HEIGHT - 1}" rx="14"/>

  <!-- Header -->
  <text x="32" y="36" class="mono" font-size="14.5" font-weight="700" letter-spacing="1.4" fill="${C.amber}">CONTRIBUTION DIAL</text>
  <text x="868" y="36" text-anchor="end" class="mono" font-size="14" letter-spacing=".5" fill="${C.muted}">ONE LINE PER DAY</text>
  <line x1="24" y1="56" x2="876" y2="56" stroke="#21262d" stroke-width="1"/>

  <!-- Dial -->
  <circle cx="${CX}" cy="${CY}" r="91" fill="${C.disc}" stroke="#1d2631" stroke-width="1"/>
  <g data-role="spokes">
    ${spokes.join('\n    ')}
  </g>

  <!-- Soft radar hand -->
  <g class="hand" aria-hidden="true">
    <path d="${wedgePath}" fill="url(#handGrad)"/>
    <line x1="${CX + R_INNER}" y1="${CY}" x2="${CX + R_OUTER - 1}" y2="${CY}" stroke="${C.amber}" stroke-opacity=".55" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="${CX + R_OUTER - 2}" cy="${CY}" r="2.4" fill="${C.amber}" fill-opacity=".8"/>
  </g>

  ${monthLabels.join('\n  ')}

  <!-- Centre total -->
  <text x="${CX}" y="${CY - 8}" text-anchor="middle" class="sans" font-size="${totalSize}" font-weight="700" letter-spacing="-1" fill="${C.text}">${totalStr}</text>
  <text x="${CX}" y="${CY + 20}" text-anchor="middle" class="sans" font-size="16" fill="${C.soft}">contributions</text>
  <text x="${CX}" y="${CY + 44}" text-anchor="middle" class="mono" font-size="14" fill="${C.muted}">last 12 months</text>

  <!-- Busiest day -->
  <rect class="node" x="${cardX}" y="84" width="${cardW}" height="124" rx="12"/>
  <text x="${textX}" y="112" class="mono" font-size="14" font-weight="700" letter-spacing="1.2" fill="${C.teal}">BUSIEST DAY</text>
  <text x="${textX}" y="162" class="sans" font-size="44" font-weight="700" fill="${C.teal}">${bestCountStr}</text>
  <text x="${f(bestLabelX)}" y="158" class="sans" font-size="15" fill="${C.soft}">contributions</text>
  <text x="${textX}" y="190" class="mono" font-size="15" fill="${C.text}">${bestDate}</text>

  <!-- Active days -->
  <rect class="node" x="${cardX}" y="222" width="${cardW}" height="112" rx="12"/>
  <text x="${textX}" y="250" class="mono" font-size="14" font-weight="700" letter-spacing="1.2" fill="${C.amber}">ACTIVE DAYS</text>
  <text x="${textX}" y="300" class="sans" font-size="40" font-weight="700" fill="${C.text}">${fmtNumber(stats.activeDays)}</text>
  <text x="${f(activeLabelX)}" y="296" class="sans" font-size="15" fill="${C.muted}">of ${fmtNumber(stats.totalDays)} days</text>
  <rect x="${barX}" y="310" width="${barW}" height="6" rx="3" fill="#21262d"/>
  <rect x="${barX}" y="310" width="${f(activeBarW)}" height="6" rx="3" fill="${C.amber}" fill-opacity=".85"/>

  <!-- Longest streak -->
  <rect class="node" x="${cardX}" y="348" width="${cardW}" height="132" rx="12"/>
  <text x="${textX}" y="376" class="mono" font-size="14" font-weight="700" letter-spacing="1.2" fill="${C.amber}">LONGEST STREAK</text>
  <text x="${textX}" y="428" class="sans" font-size="40" font-weight="700" fill="${C.text}">${streakStr}</text>
  <text x="${f(streakLabelX)}" y="424" class="sans" font-size="15" fill="${C.muted}">${streakWord}</text>
  <text x="${textX}" y="460" class="mono" font-size="15" fill="${C.muted}">${fmtRange(stats.longest)}</text>
</svg>
`;
}

async function writeAtomicIfChanged(outPath, content) {
  let previous = null;
  try {
    previous = await readFile(outPath, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (previous === content) return false;

  const dir = path.dirname(outPath);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(outPath)}.${process.pid}.tmp`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, outPath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {}
    throw err;
  }
  return true;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`contribution-dial: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    printHelp();
    return;
  }

  let calendar;
  if (opts.input) {
    let raw;
    try {
      const text = await readFile(path.resolve(opts.input), 'utf8');
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`Could not read --input JSON: ${err?.message || err}`);
    }
    calendar = extractInput(raw);
  } else {
    calendar = await fetchContributions();
  }

  const { days, reportedTotal } = calendar;
  const stats = computeStats(days);
  if (reportedTotal !== null && reportedTotal !== stats.total) {
    throw new Error(`Contribution total mismatch: daily counts sum to ${stats.total}, source reports ${reportedTotal}`);
  }

  const svg = renderSvg(days, stats);
  const changed = await writeAtomicIfChanged(opts.out, svg);
  const bytes = Buffer.byteLength(svg, 'utf8');
  const bestText = stats.best ? `${fmtDay(stats.best.date)} (${fmtNumber(stats.best.count)})` : 'none';
  console.log(
    `${changed ? 'Wrote' : 'Unchanged'} ${opts.out} (${bytes} bytes): ${fmtNumber(stats.total)} contributions across ${fmtNumber(stats.totalDays)} days, ` +
      `${fmtNumber(stats.activeDays)} active days, busiest ${bestText}, longest streak ${fmtNumber(stats.longest.length)} ${stats.longest.length === 1 ? 'day' : 'days'}.`
  );
}

main().catch((err) => {
  console.error(`contribution-dial: ${err?.message || err}`);
  process.exitCode = 1;
});
