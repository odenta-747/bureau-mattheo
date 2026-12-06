// Logique pure du replanning (aucun réseau). Les fenêtres horaires sont en heure locale :
// lancer avec TZ=Europe/Paris.

const MIN = 60_000;

/** @typedef {{ start: Date, end: Date }} Interval */

/** Date locale au format AAAA-MM-JJ. @param {Date} d @returns {string} */
export const dayKey = (d) => d.toLocaleDateString('sv-SE');

const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const at = (day, hhmm) => { const [h, m] = hhmm.split(':').map(Number); const x = new Date(day); x.setHours(h, m, 0, 0); return x; };
const later = (a, b) => (a > b ? a : b);
const earlier = (a, b) => (a < b ? a : b);

/**
 * Événements datés d'un flux iCal. Les événements « journée entière » sont ignorés.
 * @param {string} text @returns {Array<Interval & { summary: string }>}
 */
export function parseIcs(text) {
  const unfolded = text.replace(/\r?\n[ \t]/g, '');
  return unfolded.split('BEGIN:VEVENT').slice(1)
    .map((ev) => ({
      start: icsDate(ev, 'DTSTART'),
      end: icsDate(ev, 'DTEND'),
      summary: (ev.match(/^SUMMARY[^:]*:(.*)$/m)?.[1] ?? '').trim(),
    }))
    .filter((e) => e.start && e.end);
}

function icsDate(ev, key) {
  const m = ev.match(new RegExp(`^${key}[^:\\n]*:(\\d{8})(?:T(\\d{6})(Z)?)?`, 'm'));
  if (!m || !m[2]) return null;
  const [, d, t, z] = m;
  const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`;
  return new Date(z ? `${iso}Z` : iso);
}

/**
 * Créneaux libres dans les fenêtres de travail, entre `from` et `to`, hors `busy` (élargis de `bufferMin`).
 * @param {{ from: Date, to: Date, windows: Record<string, string[][]>, busy: Interval[], bufferMin?: number }} p
 * @returns {Interval[]}
 */
export function freeSlots({ from, to, windows, busy, bufferMin = 0 }) {
  const padded = busy
    .map((b) => ({ start: new Date(+b.start - bufferMin * MIN), end: new Date(+b.end + bufferMin * MIN) }))
    .sort((a, b) => a.start - b.start);
  const slots = [];
  for (let day = startOfDay(from); day < to; day = addDays(day, 1)) {
    for (const [ws, we] of windows[String(day.getDay())] ?? []) {
      let cursor = later(at(day, ws), from);
      const end = earlier(at(day, we), to);
      for (const b of padded) {
        if (b.end <= cursor || b.start >= end) continue;
        if (b.start > cursor) slots.push({ start: cursor, end: b.start });
        cursor = later(cursor, b.end);
      }
      if (cursor < end) slots.push({ start: cursor, end });
    }
  }
  return slots;
}

/**
 * Trie les séances : matière au contrôle le plus proche d'abord, puis date d'origine.
 * @template {{ subject_id: string, starts_at: string }} S
 * @param {S[]} sessions @param {{ subject_id: string, starts_at: string }[]} exams @param {Date} now @returns {S[]}
 */
export function byUrgency(sessions, exams, now) {
  const nextExam = (subject) => Math.min(Infinity, ...exams
    .filter((e) => e.subject_id === subject && new Date(e.starts_at) > now)
    .map((e) => +new Date(e.starts_at)));
  return [...sessions].sort((a, b) => nextExam(a.subject_id) - nextExam(b.subject_id)
    || new Date(a.starts_at) - new Date(b.starts_at));
}

/**
 * Place chaque séance (dans l'ordre donné) dans le premier créneau libre assez long,
 * sans dépasser `maxDailyMin` de révision par jour.
 * @param {{ sessions: { id: string, durationMin: number }[], slots: Interval[],
 *   plannedByDay: Record<string, number>, maxDailyMin: number, gapMin?: number }} p
 */
export function placeSessions({ sessions, slots, plannedByDay, maxDailyMin, gapMin = 10 }) {
  // ponytail: premier créneau libre, sans repousser les séances futures ; ajouter un « bump » des
  // séances non urgentes si des contrôles se retrouvent souvent sans révision avant.
  let free = slots.map((s) => ({ ...s }));
  let used = { ...plannedByDay };
  const placed = [];
  const unplaced = [];
  for (const s of sessions) {
    const dur = s.durationMin * MIN;
    const i = free.findIndex((f) => f.end - f.start >= dur
      && (used[dayKey(f.start)] ?? 0) + s.durationMin <= maxDailyMin);
    if (i < 0) { unplaced.push(s); continue; }
    const start = free[i].start;
    const end = new Date(+start + dur);
    placed.push({ id: s.id, start, end });
    used = { ...used, [dayKey(start)]: (used[dayKey(start)] ?? 0) + s.durationMin };
    const rest = { start: new Date(+end + gapMin * MIN), end: free[i].end };
    free = [...free.slice(0, i), ...(rest.start < rest.end ? [rest] : []), ...free.slice(i + 1)];
  }
  return { placed, unplaced };
}
