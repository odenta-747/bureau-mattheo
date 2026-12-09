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
 * File de chaque matière en retard : séances ratées puis séances futures non faites avant son
 * prochain contrôle, dans l'ordre d'origine (le TD4 raté reste avant le TD5), avec ce contrôle pour échéance.
 * Sans contrôle à venir, seules les séances ratées sont replacées.
 * @template {{ id: string, subject_id: string, starts_at: string, done: boolean }} S
 * @param {{ late: S[], sessions: S[], exams: { subject_id: string, starts_at: string }[], now: Date }} p
 * @returns {Array<S & { deadline: Date | undefined }>} matières dans l'ordre de `late`
 */
export function subjectQueues({ late, sessions, exams, now }) {
  const byStart = (a, b) => new Date(a.starts_at) - new Date(b.starts_at);
  const subjects = [...new Set(late.map((s) => s.subject_id))];
  return subjects.flatMap((subject) => {
    const deadline = exams
      .filter((e) => e.subject_id === subject && new Date(e.starts_at) > now)
      .map((e) => new Date(e.starts_at))
      .sort((a, b) => a - b)[0];
    const upcoming = deadline ? sessions.filter((s) => s.subject_id === subject && !s.done
      && new Date(s.starts_at) >= now && new Date(s.starts_at) < deadline) : [];
    return [...late.filter((s) => s.subject_id === subject), ...upcoming]
      .sort(byStart)
      .map((s) => ({ ...s, deadline }));
  });
}

/**
 * Place chaque séance (dans l'ordre donné) dans le premier créneau libre assez long,
 * sans dépasser `maxDailyMin` de révision par jour ni son `deadline`.
 * Les séances d'une même matière restent dans l'ordre : chacune commence après la précédente.
 * `maxByDay` remplace `maxDailyMin` certains jours (veille de contrôle).
 * @param {{ sessions: { id: string, subject_id?: string, durationMin: number, deadline?: Date }[], slots: Interval[],
 *   plannedByDay: Record<string, number>, maxDailyMin: number, maxByDay?: Record<string, number>, gapMin?: number }} p
 */
export function placeSessions({ sessions, slots, plannedByDay, maxDailyMin, maxByDay = {}, gapMin = 10 }) {
  let free = slots.map((s) => ({ ...s }));
  let used = { ...plannedByDay };
  let after = {}; // fin de la dernière séance placée, par matière
  const placed = [];
  const unplaced = [];
  for (const s of sessions) {
    const dur = s.durationMin * MIN;
    const startIn = (f) => later(f.start, after[s.subject_id] ?? f.start);
    const i = free.findIndex((f) => {
      const end = +startIn(f) + dur;
      return end <= +f.end && (!s.deadline || end <= +s.deadline)
        && (used[dayKey(f.start)] ?? 0) + s.durationMin <= (maxByDay[dayKey(f.start)] ?? maxDailyMin);
    });
    if (i < 0) { unplaced.push(s); continue; }
    const slot = free[i];
    const start = startIn(slot);
    const end = new Date(+start + dur);
    placed.push({ id: s.id, start, end });
    used = { ...used, [dayKey(start)]: (used[dayKey(start)] ?? 0) + s.durationMin };
    after = { ...after, [s.subject_id]: end };
    const before = { start: slot.start, end: new Date(+start - gapMin * MIN) };
    const rest = { start: new Date(+end + gapMin * MIN), end: slot.end };
    free = [...free.slice(0, i), ...[before, rest].filter((f) => f.start < f.end), ...free.slice(i + 1)];
  }
  return { placed, unplaced };
}

// Temps de travail sur des jours ('YYYY-MM-DD') : tous les 🍅 de ces jours (séances ou libres),
// plus le temps validé au-delà des 🍅 d'une séance (travail sans minuteur), compté au jour où elle a été cochée.
// Même règle que workedOn() dans app.js.
export function workedMinutes({ sessions, focus = [] }, days) {
  const pomosOf = (id) => focus.filter((f) => f.session_id === id).reduce((a, f) => a + f.minutes, 0);
  const pomos = focus.filter((f) => days.has(f.day)).reduce((a, f) => a + f.minutes, 0);
  const extra = sessions
    .filter((s) => s.done && days.has(dayKey(new Date(s.done_at ?? s.starts_at))))
    .reduce((a, s) => a + Math.max(0, (s.actual_min ?? (new Date(s.ends_at) - new Date(s.starts_at)) / 60_000) - pomosOf(s.id)), 0);
  return pomos + extra;
}
