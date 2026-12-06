process.env.TZ = 'Europe/Paris';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, freeSlots, byUrgency, placeSessions } from './plan.mjs';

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
