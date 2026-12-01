import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRecurrenceRule,
  computeNextRecurrenceDueDate,
} from '../src/utils/recurrenceEngine';
import {
  formatItalianDate,
  formatTaskDueDateTime,
  formatTaskScheduleLine,
  normalizeDueTime,
} from '../src/utils/taskHelpers';

test('Formats Italian date and time as GG/MM/AAAA · HH:mm across today, future, overdue, and year boundaries', () => {
  // Today with time
  assert.equal(formatTaskDueDateTime('2026-12-01', '14:30'), '01/12/2026 · 14:30');
  assert.equal(formatTaskDueDateTime('2026-12-01', '09:00'), '01/12/2026 · 09:00');
  assert.equal(formatTaskDueDateTime('2026-12-01', '9:05'), '01/12/2026 · 09:05');

  // Future & year boundary
  assert.equal(formatTaskDueDateTime('2026-12-05', '14:30'), '05/12/2026 · 14:30');
  assert.equal(formatTaskDueDateTime('2026-12-31', '23:59'), '31/12/2026 · 23:59');
  assert.equal(formatTaskDueDateTime('2027-01-18', '18:45'), '18/01/2027 · 18:45');

  // Overdue with and without time
  assert.equal(formatTaskDueDateTime('2026-11-30', '10:15'), '30/11/2026 · 10:15');
  assert.equal(formatTaskDueDateTime('2026-11-30'), '30/11/2026');

  // Leap year
  assert.equal(formatTaskDueDateTime('2024-02-29', '08:00'), '29/02/2024 · 08:00');
});

test('Formats date without time as GG/MM/AAAA without fake 00:00 and omits empty dueDate', () => {
  assert.equal(formatTaskDueDateTime('2026-12-01'), '01/12/2026');
  assert.equal(formatTaskDueDateTime('2026-12-01', undefined), '01/12/2026');
  assert.equal(formatTaskDueDateTime('2026-12-01', ''), '01/12/2026');
  assert.equal(formatTaskDueDateTime('2026-12-01', '   '), '01/12/2026');
  assert.equal(formatTaskDueDateTime('2026-12-01', '99:99'), '01/12/2026');
  assert.equal(
    formatTaskDueDateTime('2026-12-01').includes('00:00'),
    false
  );

  // Tasks without a due date never render empty or fallback date/time
  assert.equal(formatTaskDueDateTime(null), '');
  assert.equal(formatTaskDueDateTime(undefined), '');
  assert.equal(formatTaskDueDateTime(null, '14:30'), '');
  assert.equal(formatTaskScheduleLine(null, '14:30'), 'Nessuna data');
  assert.equal(formatTaskScheduleLine('2026-12-01', '14:30'), '01/12/2026 · 14:30');
  assert.equal(formatTaskScheduleLine('2026-12-01'), '01/12/2026');
});

test('Preserves calendar due dates without UTC day drift and handles local Date/Timestamp inputs', () => {
  // Pure ISO calendar dates must never shift +/- 1 day regardless of TZ offset (e.g. America/Los_Angeles UTC-8)
  assert.equal(formatItalianDate('2026-12-01'), '01/12/2026');
  assert.equal(formatItalianDate('2027-01-01'), '01/01/2027');

  // Local Date & Firestore Timestamp-like object respect local calendar components
  const localDec1 = new Date(2026, 11, 1, 23, 45, 0);
  assert.equal(formatItalianDate(localDec1), '01/12/2026');
  assert.equal(
    formatTaskDueDateTime({ toDate: () => new Date(2027, 0, 18, 18, 45) }, '18:45'),
    '18/01/2027 · 18:45'
  );

  assert.equal(normalizeDueTime('09:30:00'), '09:30');
  assert.equal(normalizeDueTime('24:00'), '');
});

test('Recurring next due dates format accurately across month and year transitions', () => {
  const nextDailyYearEnd = computeNextRecurrenceDueDate(
    '2026-12-31',
    buildRecurrenceRule('daily', { referenceDate: '2026-12-31' })
  );
  assert.equal(nextDailyYearEnd, '2027-01-01');
  assert.equal(
    formatTaskDueDateTime(nextDailyYearEnd, '09:00'),
    '01/01/2027 · 09:00'
  );

  const nextMonthlyClamp = computeNextRecurrenceDueDate(
    '2026-01-31',
    buildRecurrenceRule('monthly', { dayOfMonth: 31, referenceDate: '2026-01-31' })
  );
  assert.equal(nextMonthlyClamp, '2026-02-28');
  assert.equal(formatTaskDueDateTime(nextMonthlyClamp), '28/02/2026');
});
