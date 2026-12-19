// Builds one calendar (docs/sport.ics) from several fixture sources. No dependencies; needs Node 20+.
// If a source fails or suddenly loses most of its fixtures, the last good copy in data/cache is used.
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const ROOT = new URL('./', import.meta.url);
const NOW = new Date();
const UA = 'SportCalendarBuilder/1.0';
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const KEEP_PAST = 14 * DAY;

// Alerts. iPhone shows at most two per event.
const ALERT = {
  big: ['-P1D', '-PT30M'],       // matches and races: day before, then 30 minutes before
  session: ['-PT30M'],           // qualifying, sprints, darts sessions
  practice: ['-PT15M'],
  allDay: ['-PT6H', 'PT7H'],     // no start time known: 6pm the evening before, then 7am on the day
  quiet: [],
};

const iso = d => new Date(d).toISOString().slice(0, 10);
const read = p => JSON.parse(fs.readFileSync(new URL(p, ROOT), 'utf8'));
const write = (p, s) => fs.writeFileSync(new URL(p, ROOT), s);

async function get(url, type = 'json') {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(40e3) });
      if (r.ok) return await r[type]();
      last = new Error(`HTTP ${r.status} from ${new URL(url).host}`);
      if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
    } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 2000 * (i + 1)));
  }
  throw last;
}
const wiki = title => get(`https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(title)}&action=raw`, 'text');

// Event shape: { id, sport, title, start (ISO time, or YYYY-MM-DD for all day), mins | endDay, where, note, alerts }

// --- Rugby: World Rugby's fixture service (clubs and internationals) -------------------------------
async function rugby() {
  const out = [];
  const from = iso(NOW - KEEP_PAST), to = iso(+NOW + 400 * DAY);
  for (let page = 0, pages = 1; page < pages; page++) {
    const j = await get(`https://api.wr-rims-prod.pulselive.com/rugby/v3/match?startDate=${from}&endDate=${to}&sort=asc&pageSize=100&page=${page}`);
    pages = j.pageInfo.numPages;
    for (const m of j.content) {
      const names = m.teams.map(t => t?.name ?? 'TBC');
      const saints = m.sport === 'MRU' && names.includes('Northampton Saints');
      const england = ['MRU', 'WRU'].includes(m.sport) && names.includes('England');
      if (!saints && !england) continue;
      if (/cancel|postpon/i.test(m.events?.[0]?.eventStatus?.eventStatusName ?? '') || m.status === 'C' || m.status === 'P') continue;
      const women = m.sport === 'WRU';
      const t = new Date(m.time.millis);
      // Kick-offs that aren't set yet come through as midnight.
      const local = new Date(m.time.millis + (m.time.gmtOffset ?? 0) * HOUR);
      const midnight = d => d.getUTCHours() === 0 && d.getUTCMinutes() === 0;
      const tbc = midnight(t) || midnight(local);
      const comp = m.competition.replace(/\s+\d{4}$/, '').trim();
      const teams = names.map(n => (n === 'Northampton Saints' ? 'Saints' : n)).join(' v ');
      const where = [m.venue?.name, m.venue?.city].filter(Boolean).join(', ').replace(/\s*\|.*$/, '');
      out.push({
        id: `rugby-${m.matchId}`, sport: saints ? 'Northampton Saints' : women ? 'England Rugby (Women)' : 'England Rugby (Men)',
        title: `🏉 ${teams}${women ? ' (Women)' : ''}${tbc ? ' – date & time TBC' : ''}`,
        start: tbc ? m.time.label : t.toISOString(), mins: 120, where,
        note: comp + (tbc ? '\nKick-off not confirmed. The match may move to another day that weekend.' : ''),
        alerts: tbc ? 'allDay' : 'big',
      });
    }
  }
  return out;
}

// --- F1 -------------------------------------------------------------------------------------------
const F1 = {
  fp1: ['Practice 1', 60, 'practice'], fp2: ['Practice 2', 60, 'practice'], fp3: ['Practice 3', 60, 'practice'],
  sprintQualifying: ['Sprint Qualifying', 45, 'session'], sprint: ['Sprint', 60, 'session'],
  qualifying: ['Qualifying', 60, 'session'], gp: ['RACE', 120, 'big'],
};
async function f1() {
  const out = [];
  for (const y of [NOW.getUTCFullYear(), NOW.getUTCFullYear() + 1]) {
    let j;
    try { j = await get(`https://raw.githubusercontent.com/sportstimes/f1/main/_db/f1/${y}.json`); }
    catch (e) { if (/404/.test(e.message)) continue; throw e; }
    for (const r of j.races) {
      if (r.canceled) continue;
      for (const [k, when] of Object.entries(r.sessions)) {
        const [label, mins, alerts] = F1[k] ?? [k, 60, 'session'];
        out.push({
          id: `f1-${y}-${r.slug}-${k}`, sport: 'F1', title: `🏎️ F1 ${r.name} GP: ${label}${r.tbc ? ' (TBC)' : ''}`,
          start: new Date(when).toISOString(), mins, where: r.location, note: `Round ${r.round} of ${j.races.length}`, alerts,
        });
      }
    }
  }
  return out;
}

// --- Wikipedia-based sources ----------------------------------------------------------------------
const plain = s => s.replace(/<ref[^>]*\/>|<ref.*?<\/ref>/gs, '').replace(/\{\{[^{}]*\}\}/g, '')
  .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/'''?/g, '').trim();
const ukDate = s => { const d = new Date(`${s} UTC`); if (isNaN(d)) throw new Error(`bad date "${s}"`); return iso(d); };

const FE_TIMES = { 1: '2027-01-16T21:05:00Z' }; // published start times, by round (used only if the date still matches)
async function formulaE() {
  const text = await wiki('2026–27 Formula E World Championship');
  const table = text.slice(text.indexOf('!E-Prix')).split('\n|}')[0].split('\n');
  const out = []; let name, circuit;
  for (const line of table) {
    const race = line.match(/\[\[([^\]|]*ePrix)(?:\|([^\]]*))?\]\]/);
    const date = line.match(/^\|.*?(\d{1,2} [A-Z][a-z]+ 20\d\d)/);
    if (race) { name = race[2] ?? race[1]; circuit = null; }
    else if (date && name) {
      const day = ukDate(date[1]), round = out.length + 1;
      const timed = FE_TIMES[round]?.startsWith(day) ? FE_TIMES[round] : null;
      out.push({
        id: `fe-s13-r${round}`, sport: 'Formula E', title: `⚡ Formula E ${name.replace(/ ePrix$/, ' E-Prix')}${timed ? '' : ' – time TBC'}`,
        start: timed ?? day, mins: 75, where: circuit ?? '',
        note: `Round ${round}` + (timed ? '' : '\nStart time not published yet.' + (/Sanya|Shanghai|Tokyo/.test(name) ? ' Likely to be early morning, UK time.' : '')),
        alerts: timed ? 'big' : 'allDay',
      });
    } else if (/\[\[/.test(line) && name && !circuit) circuit = plain(line.replace(/^\|\s*(rowspan="?\d+"?\s*\|)?/, ''));
  }
  return out;
}

// Only this player's darts matches go in the calendar.
const DARTS_PLAYER = 'Luke Littler';
const dartsRound = n => n <= 64 ? 'round 1' : n <= 96 ? 'round 2' : n <= 112 ? 'round 3' : n <= 120 ? 'round 4' : n <= 124 ? 'quarter-final' : n <= 126 ? 'semi-final' : 'FINAL';
async function darts() {
  const text = await wiki('2027 PDC World Darts Championship');
  const player = cell => {
    const flag = cell.match(/\{\{PDCFlag\|([^|}]+)([^}]*)\}\}/);
    if (flag) return { name: flag[1].trim(), won: /\|b=1/.test(flag[2]) };
    return { name: plain(cell.replace(/^\s*(rowspan|colspan|style)=[^|]*\|/, '')).replace(/\s+\d+\.\d+$/, '').trim(), won: /'''/.test(cell) };
  };
  const sessions = [];
  for (const d of text.split(/\{\{hidden begin/).slice(1)) {
    const day = d.match(/title=\w+, (\d{1,2} \w+ 20\d\d)/)?.[1];
    if (!day) continue;
    for (const s of d.split("|+ '''").slice(1)) {
      const h = s.match(/^(Afternoon|Evening) session \((\d\d:\d\d)/);
      if (!h) continue;
      const rows = s.split('\n').filter(l => /^\|\s*'''\d+'''/.test(l)).map(l => {
        const cells = l.split('||');
        const rest = cells.slice(1).filter((c, i) => i > 0 || !/^\s*(rowspan="?\d+"?\s*\|\s*)?(\d|QF|SF|F)\s*$/i.test(c));
        return { no: +cells[0].match(/\d+/)[0], a: player(rest[0] ?? ''), b: player(rest[2] ?? '') };
      });
      sessions.push({ date: ukDate(day), part: h[1].toLowerCase(), time: h[2], rows });
    }
  }
  const all = sessions.flatMap(s => s.rows);
  if (all.length < 100) throw new Error(`darts schedule not readable (${all.length} matches found)`);
  const mine = r => [r.a.name, r.b.name].includes(DARTS_PLAYER);
  // Out if he lost a match, or if a whole round's line-up is known and he isn't in it.
  const rounds = [...new Set(all.map(r => dartsRound(r.no)))].map(name => all.filter(r => dartsRound(r.no) === name));
  const out = all.some(r => mine(r) && (r.a.name === DARTS_PLAYER ? r.b.won : r.a.won))
    || rounds.some(rs => rs.every(r => r.a.name && r.b.name) && !rs.some(mine));
  const surname = DARTS_PLAYER.split(' ').at(-1), nth = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'];
  const events = [];
  for (const s of sessions) {
    const late = { '2027-01-02': '7.30pm', '2027-01-03': '8pm' }[s.date];
    const base = { sport: 'World Darts Championship', start: `${s.date}T${s.time}:00.000Z`, mins: 240, where: 'Alexandra Palace, London', alerts: 'big' }; // GMT all tournament
    const row = s.rows.find(mine), round = dartsRound(s.rows[0].no);
    if (row) {
      const other = (row.a.name === DARTS_PLAYER ? row.b.name : row.a.name) || 'TBC';
      events.push({
        ...base, id: `darts-2027-m${row.no}`, title: `🎯 ${surname} v ${other} (World Darts ${dartsRound(row.no)})`,
        note: [s.rows.length > 1 && `${nth[s.rows.indexOf(row)]} of ${s.rows.length} matches in the ${s.part} session, which starts at ${s.time}.`, late && `Some listings say ${late}.`].filter(Boolean).join('\n'),
      });
    } else if (!out && ['semi-final', 'FINAL'].includes(round) && s.rows.some(r => !r.a.name || !r.b.name)) {
      // Semi-finals and final each have one session, so the slot is known before the players are.
      events.push({
        ...base, id: `darts-2027-m${s.rows[0].no}`, title: `🎯 World Darts ${round === 'FINAL' ? 'FINAL' : 'semi-finals'} – if ${surname} gets through`,
        note: [`This disappears if ${surname} is knocked out.`, late && `Some listings say ${late}.`].filter(Boolean).join('\n'),
      });
    }
  }
  return events;
}

async function football() {
  const pages = await Promise.all([wiki("2027 FIFA Women's World Cup Group B"), wiki("2027 FIFA Women's World Cup")]);
  const out = new Map();
  for (const box of pages.join('\n').split(/Football box\s*\|/).slice(1)) {
    const f = k => box.match(new RegExp(`^\\|\\s*${k}\\s*=\\s*(.*)$`, 'm'))?.[1] ?? '';
    const code = s => s.match(/\|([A-Z]{3})\}\}/)?.[1];
    const sides = [code(f('team1')), code(f('team2'))];
    const d = f('date').match(/(20\d\d)\|(\d+)\|(\d+)/), t = f('time').match(/(\d+):(\d\d)/);
    if (!sides.includes('ENG') || !d) continue;
    const day = `${d[1]}-${d[2].padStart(2, '0')}-${d[3].padStart(2, '0')}`;
    const label = f('score').match(/#([^|\]]+?) vs ([^|\]]+)\|/);
    const teams = label ? `${label[1]} v ${label[2]}` : sides.map(s => (s === 'ENG' ? 'England' : s ?? 'TBC')).join(' v ');
    // Every 2027 host city is three hours behind UTC.
    out.set(day, {
      id: `wwc2027-${day}`, sport: 'England Football (World Cup)', title: `⚽ ${teams} (Women's World Cup)`,
      start: t ? new Date(Date.UTC(+d[1], d[2] - 1, +d[3], +t[1] + 3, +t[2])).toISOString() : day, mins: 120,
      where: plain(f('stadium')), note: 'Provisional kick-off time', alerts: t ? 'big' : 'allDay',
    });
  }
  return [...out.values()];
}

// --- Entered by hand ------------------------------------------------------------------------------
async function manual() {
  const m = read('data/manual.json'), out = [], s = m.snooker;
  const last = s.finalDays.at(-1);
  for (let d = Date.parse(s.firstDay), n = 1; d <= Date.parse(last); d += DAY, n++) {
    const day = iso(d), final = s.finalDays.includes(day), ends = n === 1 || final;
    out.push({
      id: `snooker-${day.slice(0, 4)}-day${n}`, sport: s.name,
      title: `🎱 World Snooker: ${final ? `FINAL, day ${s.finalDays.indexOf(day) + 1}` : `Day ${n}`}`,
      start: day, endDay: day, where: s.venue,
      note: 'Session times not published yet. Recent years used 10am, 2.30pm and 7pm, with 1pm and 7pm for the final.', alerts: ends ? 'allDay' : 'morning',
    });
  }
  for (const e of m.events) out.push({
    id: e.id, sport: /Winter/.test(e.title) ? 'Winter Olympics' : /Olympics/.test(e.title) ? 'Olympics' : 'England Football (World Cup)',
    title: `${e.emoji} ${e.title}`, start: e.start, endDay: e.end, where: e.where, note: e.note ?? '', alerts: e.quiet ? 'quiet' : 'allDay',
  });
  return out;
}
ALERT.morning = ['PT7H'];

// --- Calendar file --------------------------------------------------------------------------------
const esc = s => s.replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function fold(line) { // 75 bytes per line, never splitting a character
  const out = []; let cur = '', n = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (n + b > 74) { out.push(cur); cur = ' '; n = 1; }
    cur += ch; n += b;
  }
  return [...out, cur].join('\r\n');
}
const stamp = d => new Date(d).toISOString().replace(/[-:]|\.\d{3}/g, '');
const allDay = e => e.start.length === 10;
const endOf = e => allDay(e) ? Date.parse(e.endDay ?? e.start) + DAY : Date.parse(e.start) + e.mins * MIN;

function ics(events) {
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//My Sport//Sport Calendar//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'NAME:My Sport', 'X-WR-CALNAME:My Sport', 'REFRESH-INTERVAL;VALUE=DURATION:PT3H', 'X-PUBLISHED-TTL:PT3H'];
  for (const e of events) {
    // DTSTAMP follows the event's content, so the file only changes when a fixture does.
    const h = parseInt(createHash('sha1').update(JSON.stringify(e)).digest('hex').slice(0, 6), 16);
    L.push('BEGIN:VEVENT', `UID:${e.id}@my-sport`, `DTSTAMP:${stamp(Date.UTC(2026, 11, 1) + (h % 86400) * 1000)}`);
    if (allDay(e)) L.push(`DTSTART;VALUE=DATE:${e.start.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${iso(endOf(e)).replace(/-/g, '')}`, 'TRANSP:TRANSPARENT');
    else L.push(`DTSTART:${stamp(e.start)}`, `DTEND:${stamp(endOf(e))}`);
    L.push(`SUMMARY:${esc(e.title)}`);
    if (e.where) L.push(`LOCATION:${esc(e.where)}`);
    if (e.note) L.push(`DESCRIPTION:${esc(e.note)}`);
    for (const a of ALERT[e.alerts]) L.push('BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER:${a}`, `DESCRIPTION:${esc(e.title)}`, 'END:VALARM');
    L.push('END:VEVENT');
  }
  return [...L, 'END:VCALENDAR'].map(fold).join('\r\n') + '\r\n';
}

// --- Web page -------------------------------------------------------------------------------------
const html = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function page(events) {
  const uk = (d, o) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', ...o }).format(new Date(d));
  const ukDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(d)); // YYYY-MM-DD
  const sports = [...new Set(events.map(e => e.sport))];
  const alertText = { big: 'Day before + 30 min', session: '30 min', practice: '15 min', allDay: '6pm day before + 7am', morning: '7am on the day', quiet: 'None' };
  let month = '', rows = '';
  for (const e of events) {
    const m = uk(e.start, { month: 'long', year: 'numeric' });
    if (m !== month) { month = m; rows += `<h2>${m}</h2>`; }
    const when = allDay(e) ? (e.endDay && e.endDay !== e.start ? `to ${uk(e.endDay, { day: 'numeric', month: 'short' })}` : 'All day') : uk(e.start, { hour: '2-digit', minute: '2-digit' });
    rows += `<div class="e" data-s="${html(e.sport)}"><div class="d"><b>${uk(e.start, { weekday: 'short', day: 'numeric' })}</b><span>${when}</span></div><div><b>${html(e.title)}</b><span>${html([e.where, e.note.split('\n')[0]].filter(Boolean).join(' · '))}</span></div><div class="a">🔔 ${alertText[e.alerts]}</div></div>`;
  }
  // The calendar view is drawn in the browser from this list.
  const data = JSON.stringify(events.map(e => ({
    s: e.sport, t: e.title, d: allDay(e) ? e.start : ukDay(e.start), e: allDay(e) && e.endDay !== e.start ? e.endDay : undefined,
    tm: allDay(e) ? '' : uk(e.start, { hour: '2-digit', minute: '2-digit' }), w: e.where, n: e.note, a: alertText[e.alerts],
  }))).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>My Sport</title><style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--ink:#1b1c1e;--dim:#62656b;--line:#e2e2de;--go:#0b6b45}
@media(prefers-color-scheme:dark){:root{--bg:#141517;--card:#1d1f22;--ink:#eeeeec;--dim:#a2a5ab;--line:#303236;--go:#5cc99a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.45 -apple-system,"Segoe UI",sans-serif}main{max-width:760px;margin:auto;padding:24px 16px 60px}body.cal main{max-width:1180px}
h1{margin:0;font-size:30px}p{color:var(--dim);margin:6px 0 16px}h2{font-size:17px;margin:28px 0 8px}
a.sub{display:inline-block;background:var(--go);color:var(--card);padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:600;margin-bottom:16px}
select,button{font:inherit;color:var(--ink)}select,.nav button{padding:9px 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);max-width:100%}button{cursor:pointer}button:disabled{opacity:.4;cursor:default}
.bar{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--card)}.seg button{padding:9px 16px;border:0;background:none}.seg button[aria-pressed=true]{background:var(--go);color:var(--card);font-weight:600}
.e{display:grid;grid-template-columns:76px 1fr auto;gap:12px;background:var(--card);border-bottom:1px solid var(--line);padding:11px 14px}.e span{display:block;color:var(--dim);font-size:14px}.a{color:var(--dim);font-size:13px;text-align:right;max-width:130px}
.nav{display:flex;align-items:center;gap:8px;margin:22px 0 10px}.nav h2{margin:0 auto 0 0;font-size:21px}
.grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border-top:1px solid var(--line);border-left:1px solid var(--line)}.grid>*{border-right:1px solid var(--line);border-bottom:1px solid var(--line)}
.wd{padding:6px 8px;font-size:13px;font-weight:600;color:var(--dim);background:var(--card)}.day{min-height:108px;padding:5px;background:var(--card)}.day.off{background:none}.day.past .n,.day.past .chip{opacity:.5}
.n{display:inline-block;min-width:24px;height:24px;line-height:24px;text-align:center;border-radius:12px;font-size:13px;color:var(--dim)}.today .n{background:var(--go);color:var(--card);font-weight:700}
.chip{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;width:100%;margin-top:3px;padding:3px 6px;border:0;border-radius:5px;background:var(--bg);text-align:left;font-size:12.5px;line-height:1.35;overflow:hidden}.chip b{margin-right:5px;color:var(--dim)}.chip:hover,.chip:focus-visible{outline:2px solid var(--go)}
#empty{margin-top:14px}#empty button{padding:0;border:0;background:none;color:var(--go);text-decoration:underline}
dialog{width:calc(100% - 32px);max-width:440px;padding:20px;border:1px solid var(--line);border-radius:12px;background:var(--card);color:var(--ink)}dialog::backdrop{background:rgba(0,0,0,.45)}dialog h3{margin:0 0 10px;font-size:19px}dialog p{margin:5px 0;color:var(--ink);white-space:pre-line}dialog .dim{color:var(--dim)}dialog form{margin-top:16px;text-align:right}dialog form button{padding:8px 16px;border-radius:8px;border:1px solid var(--line);background:var(--bg)}
@media(max-width:700px){.day{min-height:72px;padding:3px}.chip{padding:2px 3px;font-size:11px;-webkit-line-clamp:1;word-break:break-all}.chip b{display:none}.wd{padding:4px;font-size:11px}}
@media(max-width:560px){.e{grid-template-columns:66px 1fr}.a{grid-column:2;text-align:left;max-width:none}}[hidden]{display:none!important}</style></head><body><main>
<h1>My Sport</h1><p>${events.length} events in one calendar. All times are UK time.</p>
<a class="sub" id="sub" hidden>Add to iPhone Calendar</a>
<div class="bar"><div class="seg" role="group" aria-label="View"><button type="button" id="vl" aria-pressed="true">List</button><button type="button" id="vc" aria-pressed="false">Calendar</button></div><select id="f" aria-label="Filter by sport"><option value="">All sports (${events.length})</option>${sports.map(s => `<option value="${html(s)}">${html(s)} (${events.filter(e => e.sport === s).length})</option>`).join('')}</select></div>
<div id="list">${rows}</div>
<div id="cal" hidden><div class="nav"><h2 id="mt"></h2><button type="button" id="now">Today</button><button type="button" id="prev" aria-label="Previous month">‹</button><button type="button" id="next" aria-label="Next month">›</button></div><div class="grid" id="grid"></div><p id="empty" hidden></p></div>
<dialog id="dlg"><h3 id="dt"></h3><p id="dw"></p><p id="dp" class="dim"></p><p id="dn" class="dim"></p><p id="da" class="dim"></p><form method="dialog"><button>Close</button></form></dialog>
</main><script type="application/json" id="data">${data}</script><script>
const $=id=>document.getElementById(id),EV=JSON.parse($('data').textContent);
if(location.protocol==='https:'){$('sub').href=new URL('sport.ics',location.href).href.replace('https:','webcal:');$('sub').hidden=false}
const el=(tag,cls,text)=>{const x=document.createElement(tag);if(cls)x.className=cls;if(text!==undefined)x.textContent=text;return x};
const iso=t=>new Date(t).toISOString().slice(0,10),long=(k,o)=>new Date(k+'T00:00Z').toLocaleDateString('en-GB',Object.assign({timeZone:'UTC'},o));
const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London'}).format(new Date());
let ym=today.slice(0,7),byDay={};
function index(){byDay={};for(const e of EV){if($('f').value&&e.s!==$('f').value)continue;for(let t=Date.parse(e.d),end=Date.parse(e.e||e.d);t<=end;t+=864e5)(byDay[iso(t)]=byDay[iso(t)]||[]).push(e)}}
function show(e){$('dt').textContent=e.t;$('dw').textContent=long(e.d,{weekday:'long',day:'numeric',month:'long',year:'numeric'})+(e.e?' to '+long(e.e,{day:'numeric',month:'long'}):e.tm?', '+e.tm:', all day');
  for(const [id,v] of [['dp',e.w],['dn',e.n],['da','🔔 Alerts: '+e.a]]){$(id).textContent=v;$(id).hidden=!v}$('dlg').showModal()}
function go(m){ym=m;draw()}
function shift(by){const p=ym.split('-');go(iso(Date.UTC(+p[0],p[1]-1+by,1)).slice(0,7))}
function draw(){const p=ym.split('-'),first=new Date(Date.UTC(+p[0],p[1]-1,1)),days=new Date(Date.UTC(+p[0],+p[1],0)).getUTCDate(),lead=(first.getUTCDay()+6)%7,g=$('grid');
  $('mt').textContent=long(ym+'-01',{month:'long',year:'numeric'});g.replaceChildren();
  for(const w of ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'])g.append(el('div','wd',w));
  let any=false;
  for(let i=0;i<Math.ceil((lead+days)/7)*7;i++){const n=i-lead+1,c=el('div','day');
    if(n<1||n>days)c.classList.add('off');else{const k=ym+'-'+String(n).padStart(2,'0');if(k===today)c.classList.add('today');if(k<today)c.classList.add('past');c.append(el('span','n',n));
      for(const e of byDay[k]||[]){any=true;const b=el('button','chip');b.type='button';if(e.tm)b.append(el('b','',e.tm));b.append(e.t);b.title=(e.tm?e.tm+' ':'')+e.t;b.onclick=()=>show(e);c.append(b)}}
    g.append(c)}
  const keys=Object.keys(byDay).sort(),upcoming=keys.find(k=>k.slice(0,7)>ym),last=keys.length?keys[keys.length-1].slice(0,7):ym;
  $('prev').disabled=ym<=today.slice(0,7);$('next').disabled=ym>=last;
  const note=$('empty');note.hidden=any;note.replaceChildren('Nothing this month. ');
  if(!any&&upcoming){const b=el('button','','Go to the next event, in '+long(upcoming.slice(0,7)+'-01',{month:'long',year:'numeric'}));b.type='button';b.onclick=()=>go(upcoming.slice(0,7));note.append(b)}}
function view(v){const cal=v==='cal';document.body.classList.toggle('cal',cal);$('list').hidden=cal;$('cal').hidden=!cal;$('vl').setAttribute('aria-pressed',!cal);$('vc').setAttribute('aria-pressed',cal);try{localStorage.setItem('view',v)}catch(e){}}
$('vl').onclick=()=>view('list');$('vc').onclick=()=>view('cal');$('prev').onclick=()=>shift(-1);$('next').onclick=()=>shift(1);$('now').onclick=()=>go(today.slice(0,7));
$('dlg').onclick=e=>{if(e.target===$('dlg'))$('dlg').close()};
$('f').onchange=()=>{const v=$('f').value;document.querySelectorAll('.e').forEach(e=>e.hidden=v&&e.dataset.s!==v);document.querySelectorAll('#list h2').forEach(h=>{let n=h.nextElementSibling,s=false;while(n&&n.className==='e'){s=s||!n.hidden;n=n.nextElementSibling}h.hidden=!s});index();draw()};
index();draw();let saved='list';try{saved=localStorage.getItem('view')||'list'}catch(e){}view(saved);
</script></body></html>`;
}

// --- Run ------------------------------------------------------------------------------------------
const sources = { rugby, f1, formulaE, darts, football, manual };
const future = list => list.filter(e => endOf(e) > +NOW).length;
const status = {}, all = []; let failed = false;
fs.mkdirSync(new URL('data/cache/', ROOT), { recursive: true });
fs.mkdirSync(new URL('docs/', ROOT), { recursive: true });
for (const [name, fn] of Object.entries(sources)) {
  const file = `data/cache/${name}.json`;
  const old = fs.existsSync(new URL(file, ROOT)) ? read(file) : [];
  let list;
  try {
    list = await fn();
    const was = future(old), is = future(list);
    if (was >= 4 && is < was / 2) throw new Error(`only ${is} upcoming events, was ${was}`);
    if (!list.length && !old.length) throw new Error('no events found');
    write(file, JSON.stringify(list, null, 1) + '\n');
    status[name] = `ok (${is} upcoming)`;
  } catch (e) {
    list = old; failed = true;
    status[name] = `FAILED, using last good copy: ${e.message}`;
  }
  all.push(...list);
}
const events = [...new Map(all.map(e => [e.id, e])).values()].filter(e => endOf(e) > NOW - KEEP_PAST)
  .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.id.localeCompare(b.id));
write('docs/sport.ics', ics(events));
write('docs/index.html', page(events.filter(e => endOf(e) > +NOW)));
write('data/status.json', JSON.stringify({ checked: NOW.toISOString(), events: events.length, sources: status }, null, 2) + '\n');
console.log(status, events.length, 'events');
if (failed && process.argv.includes('--strict')) process.exitCode = 1;
