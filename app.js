'use strict';

// Clé publique : elle ne donne accès qu'aux fonctions protégées par ton code.
const SUPABASE_URL = 'https://uniummzjbmoyiaodarzi.supabase.co';
const SUPABASE_KEY = 'sb_publishable_qmqV_2JILR7ZX25XMPOyrg_490e540H';
const PIN_KEY = 'bureau.pin';
const OLD_POMO_KEY = 'bureau.pomo';
const PENDING_KEY = 'bureau.focus.pending';
const MIN = 60_000;
const DAY = 86_400_000;
// Durées du minuteur (minutes), réglables et gardées sur cet appareil.
const DURATIONS_KEY = 'bureau.pomo.durations';
const DEFAULT_DURATIONS = { focus: 25, short: 5, long: 15 };
const DURATION_MAX = { focus: 120, short: 60, long: 60 };
const LONG_EVERY = 4;
// Lien depuis l'agenda : ?seance=<id> affiche le jour de cette séance (suit les déplacements de 2h).
const FOCUS_ID = new URLSearchParams(location.search).get('seance');
const RING = 2 * Math.PI * 52;
const APPLE = { blue: '#007aff', green: '#34c759', gray: '#e5e5ea', label: '#1d1d1f', secondary: '#6e6e73', grid: 'rgba(60,60,67,.12)' };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dayKey = (d) => d.toLocaleDateString('sv-SE');
const fmtTime = (d) => d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const fmtDay = (d) => d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtHours = (min) => {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h${m ? String(m).padStart(2, '0') : ''}` : `${m} min`;
};
const durMin = (s) => (new Date(s.ends_at) - new Date(s.starts_at)) / MIN;
const workedMin = (s) => (s.done ? s.actual_min ?? durMin(s) : 0);
const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const sum = (xs, f) => xs.reduce((acc, x) => acc + f(x), 0);

let state = null;
const charts = {};

const focusList = () => state?.focus ?? [];
const focusOf = (id) => sum(focusList().filter((f) => f.session_id === id), (f) => f.minutes);
// Temps de travail d'un jour : tous ses 🍅 (séances ou libres), plus le temps validé
// au-delà des 🍅 d'une séance (travail fait sans minuteur), compté au jour où elle a été cochée.
function workedOn(day) {
  const key = dayKey(day);
  const pomos = sum(focusList().filter((f) => f.day === key), (f) => f.minutes);
  const extra = sum(state.sessions.filter((s) => s.done && dayKey(new Date(s.done_at ?? s.starts_at)) === key),
    (s) => Math.max(0, workedMin(s) - focusOf(s.id)));
  return pomos + extra;
}

/* ---------- Données ---------- */

async function rpc(fn, args) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { message: text }; }
  if (!res.ok) {
    const err = new Error(body?.message ?? `Erreur ${res.status}`);
    err.code = body?.code;
    throw err;
  }
  return body;
}

async function askPin() {
  const hasPin = await rpc('bureau_has_pin', {});
  $('gate-title').textContent = hasPin ? 'Entre ton code' : 'Choisis ton code';
  $('gate-help').textContent = hasPin
    ? 'Il reste mémorisé sur cet appareil.'
    : 'Première visite : choisis un code de 6 caractères minimum. Il protège tes données.';
  $('gate-pin').autocomplete = hasPin ? 'current-password' : 'new-password';
  $('gate').addEventListener('cancel', (e) => e.preventDefault());
  $('gate').showModal();
  return new Promise((resolve) => {
    $('gate-form').onsubmit = async (e) => {
      e.preventDefault();
      const pin = $('gate-pin').value;
      try {
        if (!hasPin) await rpc('bureau_set_pin', { p_pin: pin });
        const data = await rpc('bureau_dashboard', { p_pin: pin });
        localStorage.setItem(PIN_KEY, pin);
        $('gate').close();
        resolve(data);
      } catch (err) {
        $('gate-error').textContent = err.message;
      }
    };
  });
}

async function load() {
  const pin = localStorage.getItem(PIN_KEY);
  try {
    state = pin ? await rpc('bureau_dashboard', { p_pin: pin }) : await askPin();
  } catch (err) {
    if (err.code !== '28P01') throw err;
    localStorage.removeItem(PIN_KEY);
    state = await askPin();
  }
  localStorage.removeItem(OLD_POMO_KEY);
  await flushPending();
  render();
}

/* ---------- Rendu ---------- */

// Jour affiché : celui de la séance ouverte depuis l'agenda (?seance=), sinon aujourd'hui.
const focusSession = () => state.sessions.find((s) => s.id === FOCUS_ID);

function render() {
  const now = new Date();
  const subjects = new Map(state.subjects.map((s) => [s.id, s]));
  const viewDay = focusSession() ? new Date(focusSession().starts_at) : now;
  renderHeader(now);
  renderExams(now, subjects);
  renderKpis(now);
  renderSessions(now, viewDay, subjects);
  renderPomoOptions(now, viewDay, subjects);
  renderCharts(now, subjects);
}

function renderHeader(now) {
  const h = now.getHours();
  $('greeting').textContent = `${h < 12 ? 'Bonjour' : h < 18 ? 'Bon après-midi' : 'Bonsoir'} Matthéo`;
  $('today-label').textContent = now.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  if (state.recap) {
    $('recap-body').textContent = state.recap.body;
    $('recap-title').textContent = `Récap du ${fmtDay(new Date(`${state.recap.day}T12:00:00`))}`;
  }
}

function daysUntil(now, date) {
  return Math.round((startOfDay(date) - startOfDay(now)) / DAY);
}

function renderExams(now, subjects) {
  const upcoming = state.exams.filter((e) => new Date(e.starts_at) > now);
  const label = (n) => (n === 0 ? "Aujourd'hui" : n === 1 ? 'Demain' : `J-${n}`);
  const next = upcoming[0];
  if (next) {
    const d = new Date(next.starts_at);
    $('next-exam').innerHTML = `<span class="big">${label(daysUntil(now, d))}</span>
      <span class="what">${esc(next.title)}</span>${fmtDay(d)} · ${fmtTime(d)}`;
  }
  $('exam-list').innerHTML = upcoming.length
    ? upcoming.map((e) => {
      const d = new Date(e.starts_at);
      const color = subjects.get(e.subject_id)?.color;
      return `<li class="exam" style="--c:${esc(color)}"><span class="j">${label(daysUntil(now, d))}</span>
        <b>${esc(e.title)}</b><span class="muted small">${fmtDay(d)} · ${fmtTime(d)}</span></li>`;
    }).join('')
    : '<li class="empty">Aucun contrôle prévu. Donne-les à Claude avec /planning.</li>';
}

// ponytail: anneau plafonné à 100 %, pas de second tour comme sur l'Apple Watch.
function setRing(id, fraction) {
  const ring = $(id);
  const length = 2 * Math.PI * ring.r.baseVal.value;
  const filled = length * Math.min(1, Math.max(0, fraction || 0));
  ring.style.strokeDasharray = `${filled} ${length}`;
}

function renderKpis(now) {
  const today = startOfDay(now);
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  const all = state.sessions;
  const target = sum(state.subjects, (s) => s.weekly_target_min);
  const weekMin = sum(Array.from({ length: 7 }, (_, i) => addDays(monday, i)), workedOn);
  $('kpi-week').textContent = fmtHours(weekMin);
  $('kpi-week-sub').textContent = ` / ${fmtHours(target)}`;
  setRing('ring-week', target ? weekMin / target : 0);

  // Séances dues sur 7 jours : finies ou déjà cochées, plus celles ratées puis déplacées (comptées non faites).
  const weekAgo = addDays(now, -7);
  const past7 = all.filter((s) => (s.done || new Date(s.ends_at) <= now) && new Date(s.starts_at) > weekAgo);
  const missed7 = (state.misses ?? []).filter((m) => m.day > dayKey(weekAgo)).length;
  const done7 = past7.filter((s) => s.done).length;
  const due7 = past7.length + missed7;
  $('kpi-rate').textContent = due7 ? `${Math.round((100 * done7) / due7)} %` : '—';
  $('kpi-rate-sub').textContent = ` ${done7}/${due7}`;
  setRing('ring-rate', due7 ? done7 / due7 : 0);

  const doneDays = new Set(all.filter((s) => s.done).map((s) => dayKey(new Date(s.starts_at))));
  let day = doneDays.has(dayKey(today)) ? today : addDays(today, -1);
  let streak = 0;
  while (doneDays.has(dayKey(day))) { streak += 1; day = addDays(day, -1); }
  $('kpi-streak').textContent = streak === 1 ? '1 jour' : `${streak} jours`;

  const todays = all.filter((s) => dayKey(new Date(s.starts_at)) === dayKey(today));
  const todayDone = workedOn(today);
  const todayPlanned = sum(todays, durMin);
  $('kpi-today').textContent = fmtHours(todayDone);
  $('kpi-today-sub').textContent = ` / ${fmtHours(todayPlanned)}`;
  setRing('ring-today', todayPlanned ? todayDone / todayPlanned : 0);
}

function sessionItem(s, subjects, showDay) {
  const subject = subjects.get(s.subject_id);
  const start = new Date(s.starts_at);
  const tasks = (s.tasks ?? []).map((t) => `<li>${esc(t)}</li>`).join('');
  return `<li class="session${s.done ? ' done' : ''}" data-id="${esc(s.id)}" style="--c:${esc(subject?.color)}">
    <input type="checkbox" ${s.done ? 'checked' : ''} aria-label="Marquer « ${esc(s.title)} » comme faite">
    <div>
      <div class="s-title">${esc(s.title)}</div>
      <div class="s-meta">${esc(subject?.name)}${s.objective ? ` · ${esc(s.objective)}` : ''}</div>
      ${tasks ? `<ul class="s-tasks">${tasks}</ul>` : ''}
    </div>
    <div class="s-right">${showDay ? `${fmtDay(start)}<br>` : ''}${fmtTime(start)} – ${fmtTime(new Date(s.ends_at))}
      ${s.pomodoros ? `<br>${s.pomodoros} 🍅${s.focus_min ? ` de ${s.focus_min} min` : ''}` : ''}${s.done && s.actual_min != null ? `<br>Fait en ${fmtHours(s.actual_min)}` : ''}</div>
  </li>`;
}

let focusShown = false;

function renderSessions(now, viewDay, subjects) {
  const focus = focusSession();
  const isToday = dayKey(viewDay) === dayKey(now);
  $('h-today').textContent = isToday ? 'Séances du jour' : `Séances du ${fmtDay(viewDay)}`;
  $('today-hint').innerHTML = isToday ? "Coche quand c'est fait" : '<a href="./">Revenir à aujourd\'hui</a>';
  const todays = state.sessions.filter((s) => dayKey(new Date(s.starts_at)) === dayKey(viewDay));
  const late = state.sessions.filter((s) => !s.done
    && new Date(s.ends_at) < startOfDay(now) && new Date(s.starts_at) > addDays(now, -7));
  $('today-list').innerHTML = todays.length
    ? todays.map((s) => sessionItem(s, subjects, false)).join('')
    : '<li class="empty">Rien de prévu aujourd\'hui. Profite ou lance /planning 😉</li>';
  $('late-wrap').hidden = !late.length;
  $('late-list').innerHTML = late.map((s) => sessionItem(s, subjects, true)).join('');
  if (focus && !focusShown) {
    focusShown = true;
    requestAnimationFrame(() => document.querySelector(`[data-id="${CSS.escape(focus.id)}"]`)?.scrollIntoView({ block: 'center' }));
  }
}

function askMinutes(session) {
  const dialog = $('done-dialog');
  $('done-title').textContent = session.title;
  $('done-minutes').value = focusOf(session.id) || Math.round(durMin(session));
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok' ? Number($('done-minutes').value) : null);
    }, { once: true });
  });
}

async function setDone(id, done) {
  const session = state.sessions.find((s) => s.id === id);
  if (!session) return;
  const minutes = done ? await askMinutes(session) : null;
  if (done && minutes === null) { render(); return; }
  try {
    await rpc('bureau_mark', { p_pin: localStorage.getItem(PIN_KEY), p_id: id, p_done: done, p_minutes: minutes });
    state = { ...state, sessions: state.sessions.map((s) => (s.id === id ? { ...s, done, actual_min: minutes } : s)) };
    toast(done ? 'Bravo, séance validée ✅' : 'Séance remise à faire');
  } catch (err) {
    toast(`Échec : ${err.message}`);
  }
  render();
}

/* ---------- Graphiques ---------- */

function drawChart(id, config) {
  charts[id]?.destroy();
  charts[id] = new Chart($(id), config);
}

function renderCharts(now, subjects) {
  if (!window.Chart) return;
  Object.assign(Chart.defaults.font, { family: '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif', size: 12 });
  Chart.defaults.color = APPLE.secondary;
  Object.assign(Chart.defaults.plugins.legend.labels, { usePointStyle: true, pointStyle: 'circle', boxWidth: 7, boxHeight: 7 });
  Object.assign(Chart.defaults.plugins.tooltip, {
    backgroundColor: 'rgba(255,255,255,.97)', titleColor: APPLE.label, bodyColor: APPLE.label,
    borderColor: APPLE.grid, borderWidth: 1, cornerRadius: 10, padding: 10, boxPadding: 4, usePointStyle: true,
  });
  const grid = { color: APPLE.grid, drawTicks: false };
  const border = { display: false };

  const days = Array.from({ length: 14 }, (_, i) => addDays(startOfDay(now), i - 13));
  // Séance faite en avance : cochée avant son jour prévu d'origine. Elle reste « prévue » à ce jour-là
  // (même si le replanning l'a ramenée au jour où elle a été faite) et compte en bonus le jour où elle a été faite.
  const doneDay = (s) => (s.done && s.done_at ? dayKey(new Date(s.done_at)) : null);
  const isEarly = (s) => Boolean(doneDay(s) && s.planned_on && doneDay(s) < s.planned_on);
  const slotDay = (s) => (isEarly(s) ? s.planned_on : dayKey(new Date(s.starts_at)));
  // Premier jour suivi : le jour prévu de la plus ancienne séance.
  const appStart = state.sessions.reduce((min, s) => {
    const k = s.planned_on ?? dayKey(new Date(s.starts_at));
    return k < min ? k : min;
  }, dayKey(now));
  const perDay = days.map((d) => {
    const key = dayKey(d);
    const list = state.sessions.filter((s) => slotDay(s) === key);
    // Une séance ratée puis déplacée reste comptée « prévue, non faite » à son jour d'origine.
    const misses = (state.misses ?? []).filter((m) => m.day === key);
    const due = list.filter((s) => !isEarly(s) && (s.done || new Date(s.ends_at) <= now));
    const ahead = state.sessions.filter((s) => isEarly(s) && doneDay(s) === key).length;
    const dueCount = due.length + misses.length;
    const doneCount = due.filter((s) => s.done).length + ahead;
    return {
      label: d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric' }),
      planned: (sum(list, durMin) + sum(misses, (m) => m.minutes)) / 60,
      done: workedOn(d) / 60,
      // Pas de point avant le début de l'app ; rien de prévu = 100 % ; plafonné à 100 % (l'avance aide à l'atteindre).
      rate: key < appStart ? null : dueCount ? Math.min(100, Math.round((100 * doneCount) / dueCount)) : 100,
      doneCount,
      dueCount,
    };
  });

  drawChart('chart-hours', {
    type: 'bar',
    data: {
      labels: perDay.map((d) => d.label),
      datasets: [
        // Barres côte à côte : prévu (gris) puis fait (bleu).
        { label: 'Prévu', data: perDay.map((d) => d.planned), backgroundColor: APPLE.gray, borderRadius: 6 },
        { label: 'Fait', data: perDay.map((d) => d.done), backgroundColor: APPLE.blue, borderRadius: 6 },
      ],
    },
    options: {
      maintainAspectRatio: false,
      datasets: { bar: { barPercentage: 0.85, categoryPercentage: 0.7 } },
      scales: { y: { position: 'right', grid, border, ticks: { callback: (v) => `${v}h` } }, x: { grid: { display: false }, border } },
    },
  });

  drawChart('chart-rate', {
    type: 'line',
    data: {
      labels: perDay.map((d) => d.label),
      datasets: [{
        label: 'Réalisation', data: perDay.map((d) => d.rate), borderColor: APPLE.green, borderWidth: 2.5,
        backgroundColor: 'rgba(52,199,89,.12)', fill: true, tension: 0.35, spanGaps: true,
        pointRadius: 3, pointBackgroundColor: '#fff', pointBorderColor: APPLE.green,
      }],
    },
    options: {
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { afterLabel: (ctx) => `${perDay[ctx.dataIndex].doneCount}/${perDay[ctx.dataIndex].dueCount} séances` } },
      },
      scales: { y: { position: 'right', min: 0, max: 100, grid, border, ticks: { callback: (v) => `${v} %` } }, x: { grid: { display: false }, border } },
    },
  });

  const first = state.sessions[0] ? new Date(state.sessions[0].starts_at) : now;
  const weeks = Math.max(1, (now - first) / (7 * DAY));
  const subs = [...subjects.values()];
  drawChart('chart-subjects', {
    type: 'bar',
    data: {
      labels: subs.map((s) => s.name),
      datasets: [
        { label: 'Moyenne', data: subs.map((s) => sum(state.sessions.filter((x) => x.subject_id === s.id), workedMin) / 60 / weeks), backgroundColor: subs.map((s) => s.color), borderRadius: 6 },
        { label: 'Objectif', data: subs.map((s) => s.weekly_target_min / 60), backgroundColor: subs.map((s) => `${s.color}33`), borderRadius: 6 },
      ],
    },
    options: { indexAxis: 'y', maintainAspectRatio: false, scales: { x: { grid, border, ticks: { callback: (v) => `${v}h` } }, y: { grid: { display: false }, border } } },
  });

  const recent = state.sessions.filter((s) => new Date(s.starts_at) > addDays(now, -30));
  const split = subs.map((s) => ({ s, min: sum(recent.filter((x) => x.subject_id === s.id), workedMin) })).filter((x) => x.min > 0);
  drawChart('chart-split', {
    type: 'doughnut',
    data: split.length
      ? { labels: split.map((x) => x.s.name), datasets: [{ data: split.map((x) => Math.round(x.min / 6) / 10), backgroundColor: split.map((x) => x.s.color), borderWidth: 0, spacing: 2, borderRadius: 4 }] }
      : { labels: ['Rien encore'], datasets: [{ data: [1], backgroundColor: [APPLE.gray], borderWidth: 0 }] },
    options: { maintainAspectRatio: false, cutout: '72%', plugins: { legend: { position: 'right' } } },
  });
}

/* ---------- Pomodoro ---------- */

const LABELS = { focus: 'Concentration', short: 'Pause courte', long: 'Pause longue' };
function loadDurations() {
  const saved = JSON.parse(localStorage.getItem(DURATIONS_KEY) || '{}');
  const valid = (k) => Number.isInteger(saved[k]) && saved[k] >= 1 && saved[k] <= DURATION_MAX[k];
  return Object.fromEntries(Object.keys(DEFAULT_DURATIONS).map((k) => [k, valid(k) ? saved[k] : DEFAULT_DURATIONS[k]]));
}
let durations = loadDurations();
const pomo = { mode: 'focus', total: durations.focus * 60, left: durations.focus * 60, endAt: null, timer: null, focusCount: 0 };

// 🍅 non envoyés (hors ligne) : gardés ici et renvoyés au prochain chargement.
const pending = () => JSON.parse(localStorage.getItem(PENDING_KEY) || '[]');
const sendFocus = (f) => rpc('bureau_log_focus', { p_pin: localStorage.getItem(PIN_KEY), p_session_id: f.session_id, p_day: f.day, p_minutes: f.minutes });

async function flushPending() {
  const left = [];
  for (const f of pending()) {
    try {
      await sendFocus(f);
      state = { ...state, focus: [...focusList(), f] };
    } catch (err) {
      if (!err.code) left.push(f); // réseau : on réessaiera ; refus du serveur : abandon
    }
  }
  localStorage.setItem(PENDING_KEY, JSON.stringify(left));
}

async function logFocus(sessionId, minutes) {
  const entry = { session_id: sessionId || null, day: dayKey(new Date()), minutes };
  state = { ...state, focus: [...focusList(), entry] };
  render();
  try {
    await sendFocus(entry);
  } catch (err) {
    if (err.code) { toast(`🍅 non enregistré : ${err.message}`); return; }
    localStorage.setItem(PENDING_KEY, JSON.stringify([...pending(), entry]));
    toast('Hors ligne : 🍅 gardé, envoyé au prochain chargement');
  }
}

// Séances proposées : celles du jour affiché, d'aujourd'hui et les retards, pour pouvoir s'avancer.
function renderPomoOptions(now, viewDay, subjects) {
  const select = $('pomo-session');
  const current = select.value;
  const days = new Set([dayKey(now), dayKey(viewDay)]);
  const lateFrom = addDays(now, -7);
  const options = state.sessions.filter((s) => !s.done && (days.has(dayKey(new Date(s.starts_at)))
    || (new Date(s.ends_at) < startOfDay(now) && new Date(s.starts_at) > lateFrom)));
  const label = (s) => {
    const d = new Date(s.starts_at);
    return `${dayKey(d) === dayKey(now) ? '' : `${fmtDay(d)} `}${fmtTime(d)} · ${esc(subjects.get(s.subject_id)?.name)} — ${esc(s.title)}`;
  };
  select.innerHTML = '<option value="">Séance libre</option>'
    + options.map((s) => `<option value="${esc(s.id)}">${label(s)}</option>`).join('');
  const focus = focusSession();
  const preferred = current || (focus && !focus.done ? focus.id : '');
  select.value = options.some((s) => s.id === preferred) ? preferred : '';
  renderPomo();
}

function renderPomo() {
  const mm = String(Math.floor(pomo.left / 60)).padStart(2, '0');
  const ss = String(pomo.left % 60).padStart(2, '0');
  $('pomo-time').textContent = `${mm}:${ss}`;
  $('pomo-mode').textContent = LABELS[pomo.mode];
  $('ring').style.strokeDashoffset = String(RING * (1 - pomo.left / pomo.total));
  const running = Boolean(pomo.timer);
  $('pomo-toggle').textContent = running ? 'Pause' : pomo.left < pomo.total ? 'Reprendre' : 'Démarrer';
  $('pomo-toggle').classList.toggle('running', running);
  document.querySelector('.pomo').classList.toggle('break', pomo.mode !== 'focus');
  document.title = pomo.timer ? `${mm}:${ss} · ${LABELS[pomo.mode]}` : 'Bureau de Matthéo';
  const session = state?.sessions.find((s) => s.id === $('pomo-session').value);
  const today = dayKey(new Date());
  const todayCount = focusList().filter((f) => f.day === today && !f.manual).length;
  $('pomo-count').textContent = session
    ? `🍅 ${focusList().filter((f) => f.session_id === session.id && !f.manual).length} / ${session.pomodoros || '?'}`
    : `🍅 ${todayCount} aujourd'hui`;
}

// Durées en vigueur : celles de la séance choisie si elle en a (focus_min, break_min), sinon celles de l'appareil.
function activeDurations() {
  const s = state?.sessions.find((x) => x.id === $('pomo-session').value);
  if (!s?.focus_min) return durations;
  const pause = s.break_min ?? durations.short;
  return { focus: s.focus_min, short: pause, long: s.break_min ?? durations.long };
}

function setMode(mode) {
  clearInterval(pomo.timer);
  const min = activeDurations()[mode];
  Object.assign(pomo, { mode, total: min * 60, left: min * 60, timer: null, endAt: null });
  renderPomo();
}

function beep() {
  try {
    const ctx = new AudioContext();
    [0, 0.25, 0.5].forEach((t, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = [660, 880, 990][i];
      gain.gain.setValueAtTime(0.2, ctx.currentTime + t);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + t);
      osc.stop(ctx.currentTime + t + 0.25);
    });
  } catch (err) {
    console.warn('Son indisponible', err);
  }
}

function finishPhase(counted) {
  if (pomo.mode === 'focus' && counted) {
    pomo.focusCount += 1;
    logFocus($('pomo-session').value, Math.round((pomo.total - pomo.left) / 60) || activeDurations().focus);
  }
  if (counted) beep();
  const next = pomo.mode !== 'focus' ? 'focus' : pomo.focusCount % LONG_EVERY === 0 ? 'long' : 'short';
  setMode(activeDurations()[next] ? next : 'focus'); // pause à 0 : on enchaîne
}

// Minuteur au repos : il prend tout de suite les durées de la séance choisie.
function onPomoSessionChange() {
  if (!pomo.timer && pomo.left === pomo.total) setMode('focus'); else renderPomo();
}

function togglePomo() {
  if (pomo.timer) {
    clearInterval(pomo.timer);
    pomo.timer = null;
  } else {
    pomo.endAt = Date.now() + pomo.left * 1000;
    pomo.timer = setInterval(() => {
      pomo.left = Math.max(0, Math.round((pomo.endAt - Date.now()) / 1000));
      if (pomo.left === 0) finishPhase(true); else renderPomo();
    }, 500);
  }
  renderPomo();
}

function fillDurations() {
  for (const k of Object.keys(durations)) $(`dur-${k}`).value = durations[k];
}

// Nouvelle durée : appliquée tout de suite si le minuteur de cette phase n'a pas démarré.
function onDurationChange(e) {
  const k = e.target.id.replace('dur-', '');
  const v = Math.round(Number(e.target.value));
  if (!(v >= 1 && v <= DURATION_MAX[k])) { fillDurations(); toast(`Entre 1 et ${DURATION_MAX[k]} min`); return; }
  durations = { ...durations, [k]: v };
  localStorage.setItem(DURATIONS_KEY, JSON.stringify(durations));
  if (!pomo.timer && pomo.left === pomo.total) setMode(pomo.mode);
}

/* ---------- Temps saisi à la main ---------- */

// Le jour choisi devient ce total : l'écart est enregistré comme ligne « manuelle » (positive ou négative).
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const dayOf = (key) => new Date(`${key}T12:00`);

function fillTimeDialog() {
  const current = Math.round(workedOn(dayOf($('time-day').value)));
  $('time-current').textContent = `Déjà compté ce jour : ${fmtHours(current)} (🍅 et séances validées).`;
  $('time-total').value = hhmm(Math.min(current, 23 * 60 + 55));
}

function openTimeDialog() {
  const dialog = $('time-dialog');
  $('time-day').max = dayKey(new Date());
  $('time-day').min = dayKey(addDays(new Date(), -60));
  $('time-day').value = dayKey(new Date());
  fillTimeDialog();
  dialog.returnValue = '';
  dialog.showModal();
}

async function saveTime() {
  if ($('time-dialog').returnValue !== 'ok') return;
  const day = $('time-day').value;
  const [h, m] = $('time-total').value.split(':').map(Number);
  const delta = h * 60 + m - Math.round(workedOn(dayOf(day)));
  if (!delta) return;
  const entry = { session_id: null, day, minutes: delta, manual: true };
  const before = state;
  state = { ...state, focus: [...focusList(), entry] };
  render();
  try {
    await rpc('bureau_adjust_day', { p_pin: localStorage.getItem(PIN_KEY), p_day: day, p_minutes: delta });
    toast(`${fmtDay(dayOf(day))} : ${fmtHours(h * 60 + m)} enregistrées`);
  } catch (err) {
    state = before;
    render();
    toast(`Non enregistré : ${err.message}`);
  }
}

/* ---------- Divers ---------- */

let toastTimer = null;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2600);
}

function onListChange(e) {
  const li = e.target.closest('.session');
  if (li && e.target.type === 'checkbox') setDone(li.dataset.id, e.target.checked);
}

// Clic sur une séance à faire : elle est choisie dans le minuteur.
function onListClick(e) {
  const li = e.target.closest('.session');
  if (!li || li.classList.contains('done') || e.target.type === 'checkbox') return;
  const select = $('pomo-session');
  if (![...select.options].some((o) => o.value === li.dataset.id)) return;
  select.value = li.dataset.id;
  onPomoSessionChange();
  $('h-timer').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

$('today-list').addEventListener('change', onListChange);
$('late-list').addEventListener('change', onListChange);
$('pomo-toggle').addEventListener('click', togglePomo);
$('pomo-reset').addEventListener('click', () => setMode(pomo.mode));
$('pomo-skip').addEventListener('click', () => finishPhase(false));
$('pomo-session').addEventListener('change', onPomoSessionChange);
$('today-list').addEventListener('click', onListClick);
$('late-list').addEventListener('click', onListClick);
$('time-open').addEventListener('click', openTimeDialog);
['focus', 'short', 'long'].forEach((k) => $(`dur-${k}`).addEventListener('change', onDurationChange));
fillDurations();
$('time-day').addEventListener('change', fillTimeDialog);
$('time-dialog').addEventListener('close', saveTime);
$('refresh').addEventListener('click', () => load().then(() => toast('À jour')).catch((err) => toast(err.message)));

load().catch((err) => {
  console.error(err);
  $('recap-body').textContent = `Impossible de charger les données : ${err.message}`;
});
