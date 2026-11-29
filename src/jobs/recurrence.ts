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
  return { rec, freq, anchor: anchor && !isNaN(anchor.getTime()) ? anchor : null };
}

function ymdUTC(d) { return d.toISOString().slice(0, 10); }

function isOccDay(rule, ds) {
  const { rec, freq, anchor } = rule;
  if (freq === "custom" || !freq) return !!anchor && ymdUTC(anchor) === ds;
  if (!anchor) return freq === "daily";
  const d = new Date(`${ds}T00:00:00Z`);
  const a = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
  if (d.getTime() < a) return false;
  if (freq === "daily") return true;
  if (freq === "weekly") {
    const days = Array.isArray(rec?.days) && rec.days.length ? rec.days.map(Number) : [anchor.getUTCDay()];
    return days.includes(d.getUTCDay());
  }
  if (freq === "monthly") {
    const doms = Array.isArray(rec?.doms) && rec.doms.length ? rec.doms.map(Number)
      : [rec?.dom || anchor.getUTCDate()];
    const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return doms.some((dom) => d.getUTCDate() === Math.min(dom, dim));
  }
  if (freq === "yearly") {
    const mo = rec?.month || anchor.getUTCMonth() + 1;
    const dy = rec?.day || anchor.getUTCDate();
    const dim = new Date(Date.UTC(d.getUTCFullYear(), mo, 0)).getUTCDate();
    return d.getUTCMonth() + 1 === mo && d.getUTCDate() === Math.min(dy, dim);
  }
  return false;
}

function parseDoneDates(v) {
  try {
    const arr = JSON.parse(v || "[]");
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch { return new Set(); }
}

function nextPendingDate(row, doneSet, from) {
  const rule = recRule(row);
  if (rule.freq === "custom" || !rule.freq) {
    if (!rule.anchor) return null;
    const ad = ymdUTC(rule.anchor);
    return ad >= from && !doneSet.has(ad) ? ad : null;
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
  // 1-day floor: users up to UTC+14 are already on "tomorrow" while UTC is
  // still on today — the pointer must never sit in a day the client has
  // already passed. Toggle requests recompute with the client's local day.
  const floorKey = ymdUTC(new Date(today.getTime() - 86400000));

  const results = {};
  for (const table of REPEAT_TABLES) {
    let rows = [];
    try {
      const res = await db
        .prepare(`SELECT task_id, frequency, remind_date, additional_data, done_dates FROM ${table}`)
        .all();
      rows = res?.results || [];
    } catch {
      results[table] = { skipped: "table missing" };
      continue;
    }

    let updated = 0;
    const stmts = [];
    for (const row of rows) {
      const next = nextPendingDate(row, parseDoneDates(row.done_dates), floorKey);
      if ((row.next_date || null) !== next) {
        stmts.push(
          db.prepare(`UPDATE ${table} SET next_date = ? WHERE task_id = ?`).bind(next, Number(row.task_id))
        );
        updated++;
      }
    }
    for (let i = 0; i < stmts.length; i += 100) {
      await db.batch(stmts.slice(i, i + 100));
    }
    results[table] = { rows: rows.length, next_date_updated: updated };
  }

  return { date: floorKey, tables: results };
}
