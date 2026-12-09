// Replanning de 2h : décale les séances non faites (contrôles proches d'abord), puis écrit le récap du matin.
// Lancé par .github/workflows/replan.yml avec TZ=Europe/Paris.
import { readFile } from 'node:fs/promises';
import { createSign } from 'node:crypto';
import { parseIcs, freeSlots, byUrgency, placeSessions, subjectQueues, dayKey, workedMinutes } from './plan.mjs';

const MIN = 60_000;
const DAY = 86_400_000;
// Le cron GitHub part souvent avec plusieurs heures de retard : on accepte de 2h à minuit.
// La récap du jour (has_recap) garantit un seul passage par jour.
const RUN_FROM_HOUR = 2;
const RUN_UNTIL_HOUR = 24;
const MAX_MOVES = 5; // au-delà, la séance n'est plus déplacée : à revoir avec Claude
const AI_MODEL = 'openai/gpt-4.1-mini';

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Variable manquante : ${name}`);
  return value;
};
const durMin = (s) => (new Date(s.ends_at) - new Date(s.starts_at)) / MIN;
const fmtWhen = (d) => d.toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtHours = (min) => `${Math.floor(min / 60)}h${String(Math.round(min % 60)).padStart(2, '0')}`;

/* ---------- Supabase ---------- */

async function rpc(fn, args) {
  const key = env('SUPABASE_SERVICE_KEY');
  const headers = {
    apikey: key,
    'Content-Type': 'application/json',
    ...(key.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}), // ancienne clé service_role (JWT)
  };
  const res = await fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${fn} ${res.status} : ${text}`);
  return text ? JSON.parse(text) : null;
}

/* ---------- Google Calendar (compte de service, sans dépendance) ---------- */

async function googleToken() {
  const key = JSON.parse(env('GOOGLE_SA_KEY'));
  const iat = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp: iat + 3600,
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
  });
  if (!res.ok) throw new Error(`Google OAuth ${res.status} : ${await res.text()}`);
  return (await res.json()).access_token;
}

async function gcal(token, path, init = {}) {
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env('CALENDAR_ID'))}${path}`;
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  if (!res.ok) throw new Error(`Google Calendar ${res.status} : ${await res.text()}`);
  return res.json();
}

async function busyFromCalendar(token, from, to) {
  const query = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', maxResults: '2500' });
  const { items = [] } = await gcal(token, `/events?${query}`);
  return items
    .filter((e) => e.start?.dateTime && e.transparency !== 'transparent' && e.status !== 'cancelled')
    .map((e) => ({ eventId: e.id, start: new Date(e.start.dateTime), end: new Date(e.end.dateTime) }));
}

// Agendas perso (sport, rendez-vous…) partagés avec le compte de service en « disponibilité seulement ».
async function busyFromOtherCalendars(token, from, to) {
  const ids = (process.env.BUSY_CALENDAR_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (!ids.length) return { busy: [], unreadable: 0 };
  const res = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: ids.map((id) => ({ id })) }),
  });
  if (!res.ok) throw new Error(`Google freeBusy ${res.status} : ${await res.text()}`);
  const { calendars = {} } = await res.json();
  // Un agenda perso illisible ne bloque pas le replanning : on l'ignore et la récap le signale.
  const cals = Object.values(calendars);
  const unreadable = cals.filter((cal) => cal.errors?.length).length;
  if (unreadable) console.warn(`${unreadable} agenda(s) de BUSY_CALENDAR_IDS illisible(s) : partage-les avec le compte de service`);
  const busy = cals.flatMap((cal) => (cal.errors?.length ? [] : cal.busy ?? [])
    .map((b) => ({ start: new Date(b.start), end: new Date(b.end) })));
  return { busy, unreadable };
}

async function busyFromIcs(url, from, to) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Emploi du temps ${res.status}`);
  return parseIcs(await res.text()).filter((e) => e.end > from && e.start < to);
}

/* ---------- Récap ---------- */

function buildFacts({ now, state, moved, unplaced, dropped, unreadable }) {
  const names = Object.fromEntries(state.subjects.map((s) => [s.id, s.name]));
  const label = (s) => `${names[s.subject_id] ?? s.subject_id} — ${s.title}`;
  const yesterday = dayKey(new Date(+now - DAY));
  const ofYesterday = state.sessions.filter((s) => dayKey(new Date(s.starts_at)) === yesterday);
  const doneY = ofYesterday.filter((s) => s.done);
  // Séances ratées hier puis déplacées : toujours comptées comme prévues hier.
  const missY = (state.misses ?? []).filter((m) => m.day === yesterday);
  // Temps réel : 🍅 + temps validé hors minuteur (même règle que le site).
  const workedY = workedMinutes(state, new Set([yesterday]));
  const workedWeek = workedMinutes(state, new Set(Array.from({ length: 7 }, (_, i) => dayKey(new Date(+now - (i + 1) * DAY)))));
  const newTimes = Object.fromEntries(moved.map(({ s, p }) => [s.id, p.start]));
  const today = state.sessions
    .map((s) => ({ ...s, start: newTimes[s.id] ?? new Date(s.starts_at) }))
    .filter((s) => !s.done && dayKey(s.start) === dayKey(now))
    .sort((a, b) => a.start - b.start);
  const exams = state.exams
    .filter((e) => new Date(e.starts_at) > now && new Date(e.starts_at) < new Date(+now + 14 * DAY))
    .map((e) => `• ${e.title} : J-${Math.round((new Date(e.starts_at) - now) / DAY)} (${fmtWhen(new Date(e.starts_at))})`);
  const lines = [
    `Hier : ${doneY.length}/${ofYesterday.length + missY.length} séances faites, ${fmtHours(workedY)} travaillées sur ${fmtHours(ofYesterday.reduce((a, s) => a + durMin(s), 0) + missY.reduce((a, m) => a + m.minutes, 0))} prévues.`,
    `7 derniers jours : ${fmtHours(workedWeek)} de révision.`,
    moved.length ? `Séances déplacées :\n${moved.map(({ s, p }) => `• ${label(s)} → ${fmtWhen(p.start)}`).join('\n')}` : 'Aucune séance à déplacer.',
    unplaced.length ? `Sans créneau libre (à replanifier avec Claude) :\n${unplaced.map((s) => `• ${label(s)}`).join('\n')}` : '',
    dropped.length ? `Abandonnées (contrôle passé ou déjà trop décalées) :\n${dropped.map((s) => `• ${label(s)}`).join('\n')}` : '',
    today.length ? `Au programme aujourd'hui :\n${today.map((s) => `• ${s.start.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} ${label(s)}`).join('\n')}` : "Rien de prévu aujourd'hui.",
    exams.length ? `Contrôles à venir :\n${exams.join('\n')}` : '',
    unreadable ? `Attention : ${unreadable} agenda(s) perso non partagé(s) avec le compte de service, leurs créneaux (sport…) n'ont pas été évités.` : '',
  ];
  return lines.filter(Boolean).join('\n\n');
}

async function aiRecap(facts) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) return null;
  try {
    const res = await fetch('https://models.github.ai/inference/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: AI_MODEL,
        temperature: 0.6,
        messages: [
          {
            role: 'system',
            content: "Tu es le coach de révision d'un étudiant ingénieur. Écris son récap du matin en français, en le tutoyant, "
              + '80 à 140 mots, ton chaleureux et direct. Ordre : une phrase sur hier, ce qui a été déplacé, la priorité du jour, '
              + "le prochain contrôle. N'invente aucun chiffre ni aucune séance : utilise seulement les faits fournis. Pas de titre ni de markdown.",
          },
          { role: 'user', content: facts },
        ],
      }),
    });
    if (!res.ok) {
      console.warn(`GitHub Models ${res.status} : ${await res.text()}`);
      return null;
    }
    const json = await res.json();
    return json.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.warn('GitHub Models indisponible :', err.message);
    return null;
  }
}

/* ---------- Programme ---------- */

async function main() {
  const now = new Date();
  const force = process.env.FORCE === '1';
  const hour = now.getHours();
  if (!force && (hour < RUN_FROM_HOUR || hour >= RUN_UNTIL_HOUR)) {
    console.log(`Il est ${hour}h à Paris : rien à faire.`);
    return;
  }
  const today = dayKey(now);
  const state = await rpc('bureau_admin_state', { p_day: today });
  if (state.has_recap && !force) {
    console.log("Récap déjà faite aujourd'hui.");
    return;
  }

  const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
  const horizon = new Date(+now + config.horizonDays * DAY);

  const late = state.sessions.filter((s) => !s.done && new Date(s.ends_at) < now);
  const examPassed = (s) => state.exams.some((e) => e.subject_id === s.subject_id
    && new Date(e.starts_at) > new Date(s.starts_at) && new Date(e.starts_at) < now);
  const dropped = late.filter((s) => examPassed(s) || s.moved_count >= MAX_MOVES);
  const missed = byUrgency(late.filter((s) => !dropped.includes(s)), state.exams, now);
  // Toute la matière est replanifiée dans l'ordre (le TD raté passe avant les suivants), avant son contrôle.
  const queue = subjectQueues({ late: missed, sessions: state.sessions, exams: state.exams, now });
  const isLate = new Set(missed.map((s) => s.id));
  const doneEarly = state.sessions.filter((s) => s.done && new Date(s.starts_at) >= now);

  const token = await googleToken();
  const [classes, events, personal] = await Promise.all([
    busyFromIcs(env('EDT_ICS_URL'), now, horizon),
    busyFromCalendar(token, now, horizon),
    busyFromOtherCalendars(token, now, horizon),
  ]);

  // La veille d'un contrôle, la limite de révision par jour passe à maxDailyMinEveOfExam.
  const maxByDay = Object.fromEntries(state.exams
    .map((e) => [dayKey(new Date(+new Date(e.starts_at) - DAY)), config.maxDailyMinEveOfExam ?? config.maxDailyMin]));
  // Les séances replacées et celles faites en avance libèrent leur créneau.
  const plan = () => {
    const moving = queue;
    const freed = [...moving, ...doneEarly];
    const freedIds = new Set(freed.map((s) => s.id));
    const freedEvents = new Set(freed.map((s) => s.gcal_event_id).filter(Boolean));
    const plannedByDay = state.sessions
      .filter((s) => new Date(s.starts_at) >= now && !freedIds.has(s.id))
      .reduce((acc, s) => {
        const key = dayKey(new Date(s.starts_at));
        return { ...acc, [key]: (acc[key] ?? 0) + durMin(s) };
      }, {});
    const busy = [...classes, ...events.filter((e) => !freedEvents.has(e.eventId)), ...personal.busy];
    return placeSessions({
      sessions: moving.map((s) => ({ ...s, durationMin: durMin(s) })),
      slots: freeSlots({ from: now, to: horizon, windows: config.windows, busy, bufferMin: config.bufferMin }),
      plannedByDay,
      maxDailyMin: config.maxDailyMin,
      maxByDay,
      gapMin: config.gapMin,
    });
  };
  // ponytail: une passe ; ce qui ne tient pas avant le contrôle part dans la récap « sans créneau »
  // (à trancher avec Claude), garder son ancien créneau casserait l'ordre de la matière.
  const { placed, unplaced } = plan();
  const changed = placed.filter((p) => +p.start !== +new Date(queue.find((s) => s.id === p.id).starts_at));
  // Séance faite en avance : ramenée au moment où elle a été cochée (agenda et tendances au bon jour).
  const early = state.sessions
    .filter((s) => s.done && s.done_at && dayKey(new Date(s.done_at)) < dayKey(new Date(s.starts_at)))
    .map((s) => ({ s, p: { start: new Date(+new Date(s.done_at) - durMin(s) * MIN), end: new Date(s.done_at) } }));

  if (process.env.DRY_RUN === '1') {
    const label = (s) => `${s.title} (${fmtWhen(new Date(s.starts_at))})`;
    console.log(`Essai à blanc, rien n'est modifié.\n${changed.map((p) => `• ${label(queue.find((s) => s.id === p.id))} → ${fmtWhen(p.start)}`).join('\n')}`
      + `\nFaites en avance, ramenées au jour réel :\n${early.map(({ s, p }) => `• ${label(s)} → ${fmtWhen(p.start)}`).join('\n') || '• aucune'}`
      + `\nSans créneau avant le contrôle :\n${unplaced.map((s) => `• ${label(s)}`).join('\n') || '• aucune'}`);
    return;
  }

  const moveEvent = async ({ s, p }) => {
    if (!s.gcal_event_id) return;
    await gcal(token, `/events/${encodeURIComponent(s.gcal_event_id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ start: { dateTime: p.start.toISOString() }, end: { dateTime: p.end.toISOString() } }),
    });
  };
  const moved = [];
  const failed = [];
  for (const p of changed) {
    const s = queue.find((x) => x.id === p.id);
    try {
      await moveEvent({ s, p });
      moved.push({ s, p });
    } catch (err) {
      console.error(`Déplacement impossible pour « ${s.title} » :`, err.message);
      failed.push(s);
    }
  }
  const pulled = [];
  for (const m of early) {
    try {
      await moveEvent(m);
      pulled.push(m);
    } catch (err) {
      console.error(`Retour au jour réel impossible pour « ${m.s.title} » :`, err.message);
    }
  }

  const facts = buildFacts({ now, state, moved, unplaced: [...unplaced, ...failed], dropped, unreadable: personal.unreadable });
  const recap = (await aiRecap(facts)) ?? facts;
  await rpc('bureau_admin_apply', {
    // bump : seules les séances ratées comptent pour MAX_MOVES, pas celles décalées pour garder l'ordre.
    p_moves: [...moved, ...pulled].map(({ s, p }) => ({ id: s.id, starts_at: p.start.toISOString(), ends_at: p.end.toISOString(), bump: isLate.has(s.id) })),
    p_day: today,
    p_recap: recap,
  });
  console.log(`${moved.length} séance(s) déplacée(s), ${unplaced.length + failed.length} sans créneau.\n\n${recap}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
