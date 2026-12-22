import { nextPendingDate } from '../src/jobs/recurrence.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

function next(from, recurrence, completed = []) {
  const row = {remind_date:'2024-01-01',additional_data:JSON.stringify({recurrence})};
  return nextPendingDate(row,new Set(completed),from);
}

test('fixed and moving French holidays use month-day order', () => {
  const rec = {freq:'daily',skip:{holidays:true}};
  assert.equal(next('2026-07-14',rec),'2026-07-15');
  assert.equal(next('2026-05-08',rec),'2026-05-09');
  assert.equal(next('2026-08-05',rec),'2026-08-05');
  assert.equal(next('2026-04-06',rec),'2026-04-07');
  assert.equal(next('2026-12-25',rec),'2026-12-26');
});

test('weekends, class days and completed dates combine with holidays', () => {
  const rec = {freq:'daily',skip:{weekend:true,holidays:true,course_days:[1]}};
  assert.equal(next('2026-05-01',rec,['2026-05-05']),'2026-05-06');
});

test('end of month, leap years and Sunday recurrence', () => {
  assert.equal(next('2028-02-01',{freq:'monthly',dom:31}),'2028-02-29');
  assert.equal(next('2027-01-01',{freq:'yearly',month:2,day:29}),'2027-02-28');
  assert.equal(next('2026-05-01',{freq:'weekly',days:[0]}),'2026-05-03');
});
