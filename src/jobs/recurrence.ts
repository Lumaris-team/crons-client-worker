// Daily recurrence maintenance: recomputes `next_date` on repeat_tasks /
// repeat_events — the nearest occurrence day (UTC) that is not in done_dates.
//
// Runs ONCE per day (wired into the 02:00 cron). Repeat rows no longer carry
// is_done: each occurrence is tracked individually, so there is nothing to
// uncheck — only the pointer to the next pending occurrence needs to advance
// as days pass (a missed occurrence simply stops being "next").
//
// Occurrence model (UTC dates — consistent with remind_date ISO storage):
//   daily   → every day is a new occurrence
//   weekly  → additional_data.recurrence.days[] (getUTCDay 0=dim), fallback:
//             the anchor's weekday — one or several days per week
//   monthly → recurrence.dom (single) or recurrence.doms[] (several days of
//             month), fallback: anchor's day-of-month
//   yearly  → recurrence.month + recurrence.day, fallback: anchor's date
//   custom  → anchor day only (free-text schedule, no engine)

const REPEAT_TABLES = ["repeat_tasks", "repeat_events"];
const HORIZON_DAYS = 366 * 5;
// done_dates accumule une entrée par occurrence cochée — on taille au-delà
// de 30 jours (rétention corbeille). Sans danger : nextPendingDate ne
// scanne jamais avant le plancher UTC d'hier, donc une occurrence vieille
// de plus de 30 jours ne peut pas « ressortir » comme à faire.
const DONE_RETENTION_DAYS = 30;

function parseRecurrence(row) {
  try {
    const ad = JSON.parse(row.additional_data || "{}");
    return ad?.recurrence && typeof ad.recurrence === "object" && !Array.isArray(ad.recurrence) ? ad.recurrence : null;
  } catch {
    return null;
  }
}

function recRule(row) {
  const rec = parseRecurrence(row);
  const freq = rec?.freq || row.frequency || "custom";
  const anchor = row.remind_date ? new Date(row.remind_date) : null;
  return {
    rec,
    freq,
    anchor: anchor && !isNaN(anchor.getTime()) ? anchor : null,
    includeRanges: parsePeriodRanges(row.periods),
    excludeRanges: parsePeriodRanges(row.excludes_periods),
  };
}

function parsePeriodRanges(value) {
  let entries = value;
  if (typeof entries === "string") {
    try { entries = JSON.parse(entries); } catch { return []; }
  }
  if (!Array.isArray(entries)) return [];
  const ranges = [];
  for (const entry of entries) {
    let start = "", end = "";
    if (Array.isArray(entry)) [start, end] = entry.map(String);
    else if (entry && typeof entry === "object") {
      start = String(entry.start ?? entry.from ?? entry.start_date ?? "");
      end = String(entry.end ?? entry.to ?? entry.end_date ?? "");
    } else {
      const match = String(entry ?? "").match(/^(\d{4}-\d{2}-\d{2})\s*(?:→|->|–|—|\.\.)\s*(\d{4}-\d{2}-\d{2})$/);
      if (match) [, start, end] = match;
    }
    const valid = (day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(`${day}T00:00:00Z`)) && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
    if (!valid(start) || !valid(end)) continue;
    ranges.push(start <= end ? { start, end } : { start: end, end: start });
  }
  return ranges;
}

function dateInRanges(day, ranges) {
  return ranges.some(({ start, end }) => day >= start && day <= end);
}

function ymdUTC(d) { return d.toISOString().slice(0, 10); }

// ---------- Jours fériés français (calculés — miroir web/iOS) ----------
function easterSunday(y: number) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}
const FR_HOLIDAY_FIXED = new Set(["1-1", "5-1", "5-8", "7-14", "8-15", "11-1", "11-11", "12-25"]);
function isFrenchHoliday(y: number, m: number, d: number) {
  if (FR_HOLIDAY_FIXED.has(`${m}-${d}`)) return true;
  const e = easterSunday(y);
  const easter = Date.UTC(y, e.month - 1, e.day);
  for (const off of [0, 1, 39, 50]) { // Pâques, Lundi de Pâques, Ascension, Lundi de Pentecôte
    const t = new Date(easter + off * 86400000);
    if (t.getUTCMonth() + 1 === m && t.getUTCDate() === d) return true;
  }
  return false;
}

// Exclusions additional_data.recurrence.skip — mêmes règles que le web :
// weekend / jours fériés français / course_days (weekdays getUTCDay).
function skipExcluded(rec, ds) {
  const skip = rec?.skip;
  if (!skip || typeof skip !== "object") return false;
  const wd = new Date(`${ds}T00:00:00Z`).getUTCDay();
  if (skip.weekend && (wd === 0 || wd === 6)) return true;
  if (skip.holidays) {
    const [y, m, d] = ds.split("-").map(Number);
    if (isFrenchHoliday(y, m, d)) return true;
  }
  const cd = Array.isArray(skip.course_days) ? skip.course_days.map(Number) : [];
  return cd.length > 0 && cd.includes(wd);
}

function isOccDay(rule, ds) {
  const { rec, freq, anchor } = rule;
  let match = false;
  if (freq === "custom" || !freq) {
    match = !!anchor && ymdUTC(anchor) === ds;
  } else if (!anchor) {
    match = freq === "daily";
  } else {
    const d = new Date(`${ds}T00:00:00Z`);
    const a = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
    if (d.getTime() >= a) {
      if (freq === "daily") match = true;
      else if (freq === "weekly") {
        const days = Array.isArray(rec?.days) && rec.days.length ? rec.days.map(Number) : [anchor.getUTCDay()];
        match = days.includes(d.getUTCDay());
      } else if (freq === "monthly") {
        const doms = Array.isArray(rec?.doms) && rec.doms.length ? rec.doms.map(Number)
          : [rec?.dom || anchor.getUTCDate()];
        const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
        match = doms.some((dom) => d.getUTCDate() === Math.min(dom, dim));
      } else if (freq === "yearly") {
        const mo = rec?.month || anchor.getUTCMonth() + 1;
        const dy = rec?.day || anchor.getUTCDate();
        const dim = new Date(Date.UTC(d.getUTCFullYear(), mo, 0)).getUTCDate();
        match = d.getUTCMonth() + 1 === mo && d.getUTCDate() === Math.min(dy, dim);
      }
    }
  }
  if (!match) return false;
  const { includeRanges = [], excludeRanges = [] } = rule;
  if (includeRanges.length && !dateInRanges(ds, includeRanges)) return false;
  if (dateInRanges(ds, excludeRanges)) return false;
  return !skipExcluded(rec, ds);
}

function parseDoneDates(v) {
  try {
    const arr = JSON.parse(v || "[]");
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch { return new Set(); }
}

export function nextPendingDate(row, doneSet, from) {
  const rule = recRule(row);
  if (rule.freq === "custom" || !rule.freq) {
    if (!rule.anchor) return null;
    const ad = ymdUTC(rule.anchor);
    return ad >= from && !doneSet.has(ad) && isOccDay(rule, ad) ? ad : null;
  }
  const start = new Date(`${from}T00:00:00Z`);
  const limit = new Date(start.getTime() + HORIZON_DAYS * 86400000);
  for (let d = new Date(start); d <= limit; d.setUTCDate(d.getUTCDate() + 1)) {
    const ds = ymdUTC(d);
    if (!doneSet.has(ds) && isOccDay(rule, ds)) return ds;
  }
  return null;
}

export async function resetRecurringTasks(env) {
  if (!env.TIMETABLE) return { skipped: "TIMETABLE binding missing" };
  const db = env.TIMETABLE;

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  // UTC default for older clients. List and toggle use the caller’s local date.
  const floorKey = ymdUTC(today);
  const doneCutoff = ymdUTC(new Date(Date.now() - DONE_RETENTION_DAYS * 86400000));

  const results = {};
  for (const table of REPEAT_TABLES) {
    let rows = [];
    try {
      const res = await db
        .prepare(`SELECT task_id, frequency, remind_date, additional_data, periods, excludes_periods, done_dates, next_date FROM ${table}`)
        .all();
      rows = res?.results || [];
    } catch {
      results[table] = { skipped: "table missing" };
      continue;
    }

    let updated = 0;
    let pruned = 0;
    const stmts = [];
    for (const row of rows) {
      const doneSet = parseDoneDates(row.done_dates);
      const next = nextPendingDate(row, doneSet, floorKey);
      // Taille des occurrences cochées vieilles de plus de 30 jours.
      const kept = [...doneSet].filter((d) => d >= doneCutoff).sort();
      const doneChanged = kept.length !== doneSet.size;
      if (doneChanged) pruned += doneSet.size - kept.length;
      if ((row.next_date || null) !== next || doneChanged) {
        stmts.push(
          db.prepare(`UPDATE ${table} SET next_date = ?, done_dates = ? WHERE task_id = ? AND done_dates IS ? AND additional_data IS ? AND remind_date IS ? AND frequency IS ? AND periods IS ? AND excludes_periods IS ?`)
            .bind(next, JSON.stringify(kept), Number(row.task_id), row.done_dates ?? null, row.additional_data ?? null, row.remind_date ?? null, row.frequency ?? null, row.periods ?? null, row.excludes_periods ?? null)
        );
        updated++;
      }
    }
    for (let i = 0; i < stmts.length; i += 100) {
      await db.batch(stmts.slice(i, i + 100));
    }
    results[table] = { rows: rows.length, next_date_updated: updated, done_dates_pruned: pruned };
  }

  return { date: floorKey, tables: results };
}
