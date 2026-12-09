process.env.TZ = 'Europe/Paris';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, freeSlots, byUrgency, placeSessions, subjectQueues, workedMinutes } from './plan.mjs';

const d = (s) => new Date(s);
const hhmm = (x) => x.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const WINDOWS = { 1: [['08:00', '21:30']] };

test('parseIcs lit UTC, heure locale et lignes repliées, ignore la journée entière', () => {
  const ics = [
    'BEGIN:VEVENT', 'DTSTART:20261207T090000Z', 'DTEND:20261207T110000Z', 'SUMMARY:Algo', ' rithmique C14', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTSTART;TZID=Europe/Paris:20261208T140000', 'DTEND;TZID=Europe/Paris:20261208T160000', 'SUMMARY:TD', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20261225', 'DTEND;VALUE=DATE:20261226', 'SUMMARY:Noël', 'END:VEVENT',
  ].join('\r\n');
  const events = parseIcs(ics);
  assert.equal(events.length, 2);
  assert.equal(events[0].summary, 'Algorithmique C14');
  assert.equal(hhmm(events[0].start), '10:00');
  assert.equal(hhmm(events[1].start), '14:00');
});

test('freeSlots retire les cours avec une marge de 15 min', () => {
  const slots = freeSlots({
    from: d('2026-12-07T00:00:00+01:00'),
    to: d('2026-12-08T00:00:00+01:00'),
    windows: WINDOWS,
    busy: [
      { start: d('2026-12-07T13:00:00+01:00'), end: d('2026-12-07T15:00:00+01:00') },
      { start: d('2026-12-07T10:00:00+01:00'), end: d('2026-12-07T12:00:00+01:00') },
    ],
    bufferMin: 15,
  });
  assert.deepEqual(slots.map((s) => `${hhmm(s.start)}-${hhmm(s.end)}`), ['08:00-09:45', '12:15-12:45', '15:15-21:30']);
});

test('byUrgency met la matière au contrôle le plus proche en premier', () => {
  const now = d('2026-12-07T02:00:00+01:00');
  const sessions = [
    { id: 'a', subject_id: 'algo', starts_at: '2026-12-05T10:00:00+01:00' },
    { id: 'v', subject_id: 'vision3d', starts_at: '2026-12-06T10:00:00+01:00' },
    { id: 'm', subject_id: 'meca', starts_at: '2026-12-06T14:00:00+01:00' },
  ];
  const exams = [
    { subject_id: 'vision3d', starts_at: '2026-12-15T17:00:00+01:00' },
    { subject_id: 'meca', starts_at: '2026-12-12T08:00:00+01:00' },
    { subject_id: 'algo', starts_at: '2026-12-01T08:00:00+01:00' },
  ];
  assert.deepEqual(byUrgency(sessions, exams, now).map((s) => s.id), ['m', 'v', 'a']);
});

test('placeSessions respecte la limite par jour, la pause entre séances et signale ce qui ne rentre pas', () => {
  const slots = [
    { start: d('2026-12-07T08:00:00+01:00'), end: d('2026-12-07T12:00:00+01:00') },
    { start: d('2026-12-08T08:00:00+01:00'), end: d('2026-12-08T09:00:00+01:00') },
  ];
  const { placed, unplaced } = placeSessions({
    sessions: [{ id: 'a', durationMin: 90 }, { id: 'b', durationMin: 60 }, { id: 'c', durationMin: 90 }],
    slots,
    plannedByDay: { '2026-12-07': 60 },
    maxDailyMin: 240,
    gapMin: 10,
  });
  assert.deepEqual(placed.map((p) => `${p.id} ${p.start.toISOString()}`), [
    'a 2026-12-07T07:00:00.000Z',
    'b 2026-12-07T08:40:00.000Z',
    // c (90 min) dépasserait 240 min le 7 et ne tient pas dans l'heure du 8
  ]);
  assert.deepEqual(unplaced.map((s) => s.id), ['c']);
  assert.equal(slots.length, 2, 'les créneaux reçus ne sont pas modifiés');
});

test('subjectQueues met la séance ratée avant les suivantes de la matière, jusqu\'au contrôle', () => {
  const now = d('2026-12-08T09:00:00+01:00');
  const s = (id, subject_id, starts_at, done = false) => ({ id, subject_id, starts_at, done });
  const queue = subjectQueues({
    late: [s('td4', 'meca', '2026-12-07T17:30:00+01:00')],
    sessions: [
      s('td5', 'meca', '2026-12-08T17:30:00+01:00'),
      s('fait', 'meca', '2026-12-09T17:30:00+01:00', true),
      s('apres', 'meca', '2026-12-13T10:00:00+01:00'),
      s('algebre', 'vision3d', '2026-12-08T14:00:00+01:00'),
    ],
    exams: [{ subject_id: 'meca', starts_at: '2026-12-12T08:00:00+01:00' }],
    now,
  });
  assert.deepEqual(queue.map((q) => q.id), ['td4', 'td5']);
  assert.equal(queue[0].deadline.toISOString(), '2026-12-12T07:00:00.000Z');
});

test('placeSessions garde l\'ordre d\'une matière et ne dépasse jamais le contrôle', () => {
  const slots = [
    { start: d('2026-12-08T08:00:00+01:00'), end: d('2026-12-08T09:00:00+01:00') },
    { start: d('2026-12-08T14:00:00+01:00'), end: d('2026-12-08T18:00:00+01:00') },
    { start: d('2026-12-13T14:00:00+01:00'), end: d('2026-12-13T18:00:00+01:00') },
  ];
  const deadline = d('2026-12-12T08:00:00+01:00');
  const { placed, unplaced } = placeSessions({
    sessions: [
      { id: 'td4', subject_id: 'meca', durationMin: 90, deadline },
      { id: 'td5', subject_id: 'meca', durationMin: 45, deadline },
      { id: 'td6', subject_id: 'meca', durationMin: 120, deadline },
    ],
    slots,
    plannedByDay: {},
    maxDailyMin: 240,
    gapMin: 10,
  });
  // td5 tiendrait à 8h, mais il doit suivre td4 (14h-15h30).
  assert.deepEqual(placed.map((p) => `${p.id} ${hhmm(p.start)}`), ['td4 14:00', 'td5 15:40']);
  // td6 ne tient plus le 8 (240 min max) et le 13 est après le contrôle.
  assert.deepEqual(unplaced.map((s) => s.id), ['td6']);
});

test('workedMinutes compte tous les pomodoros du jour et le temps validé hors minuteur, sans doublon', () => {
  const sessions = [
    { id: 'a', done: true, actual_min: 60, starts_at: '2026-12-08T16:15:00Z', ends_at: '2026-12-08T17:45:00Z' }, // sans 🍅
    { id: 'b', done: true, actual_min: 125, starts_at: '2026-12-08T17:55:00Z', ends_at: '2026-12-08T19:40:00Z' }, // 100 min de 🍅
    { id: 'c', done: false, actual_min: null, starts_at: '2026-12-09T16:15:00Z', ends_at: '2026-12-09T18:15:00Z' }, // avancée la veille
  ];
  const f = (session_id, day) => ({ session_id, day, minutes: 25 });
  const focus = [f('b', '2026-12-08'), f('b', '2026-12-08'), f('b', '2026-12-08'), f('b', '2026-12-08'),
    f('c', '2026-12-08'), f('c', '2026-12-08'), f(null, '2026-12-08'), f(null, '2026-12-07')];
  // 8 déc. : 7 🍅 (175) + 60 de « a » + 25 de « b » au-delà de ses 🍅 = 260
  assert.equal(workedMinutes({ sessions, focus }, new Set(['2026-12-08'])), 260);
  assert.equal(workedMinutes({ sessions, focus }, new Set(['2026-12-07', '2026-12-08'])), 285);
  assert.equal(workedMinutes({ sessions }, new Set(['2026-12-08'])), 185);
});
