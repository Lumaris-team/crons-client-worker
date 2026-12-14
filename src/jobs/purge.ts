// Hourly archive: moves non-recurring tasks and events whose remind_date is
// more than 7 days in the past INTO the trash tables — they are not deleted
// here. The 30-day retention is handled separately by purgeTrash (midnight
// cron) on trashed_at.
//
// Scope: tasks → trash_tasks, events → trash_events.
// Recurring rows are preserved: repeat_tasks / repeat_events are never
// touched, and rows inside the trash tables that still carry a real
// frequency (daily/weekly/monthly/yearly) are kept so they can be restored
// as repeats. "custom" counts as one-shot (free-text schedule, no engine).

const LIVE_TABLES = { tasks: "trash_tasks", events: "trash_events" };
const RETENTION_DAYS = 7;

// Frequencies that mean "this row repeats" — everything else is one-shot.
const RECURRING_FREQUENCIES = ["daily", "weekly", "monthly", "yearly"];

const q = (name) => `"${name}"`;

async function tableColumns(db, table) {
  try {
    const { results } = await db.prepare(`PRAGMA table_info(${table})`).all();
    return new Set((results || []).map((r) => r.name));
  } catch {
    return new Set();
  }
}

// remind_date older than the cutoff, one-shot rows only. `cols` decides
// whether a frequency clause exists at all (legacy tables may lack it).
// NOTE: the cutoff "?" precedes the frequency placeholders in the SQL text.
function whereClause(cols) {
  const recurringClause = cols.has("frequency")
    ? `AND (frequency IS NULL OR frequency = '' OR frequency NOT IN (${RECURRING_FREQUENCIES.map(() => "?").join(",")}))`
    : "";
  return {
    sql: `substr(remind_date, 1, 10) != ''
            AND substr(remind_date, 1, 10) < ?
            ${recurringClause}`,
    binds: cols.has("frequency") ? [...RECURRING_FREQUENCIES] : [],
  };
}

async function archiveTable(db, table, trash) {
  const liveCols = await tableColumns(db, table);
  const trashCols = await tableColumns(db, trash);
  if (liveCols.size === 0 || trashCols.size === 0) {
    return { skipped: "table missing" };
  }
  if (!liveCols.has("remind_date") || !trashCols.has("remind_date")) {
    return { skipped: "no remind_date column" };
  }

  // Only columns present on BOTH sides can be copied — trash tables may
  // lag behind (e.g. learn_method never existed there).
  const common = [...liveCols].filter((c) => trashCols.has(c));
  if (!common.includes("task_id")) {
    return { skipped: "no task_id column" };
  }

  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400e3)
    .toISOString()
    .slice(0, 10); // YYYY-MM-DD — remind_date is stored as ISO

  const where = whereClause(liveCols);
  // whereClause returns binds in RECURRING_FREQUENCIES order for the NOT IN
  // list; the cutoff ? comes first in the SQL text.
  const whereBinds = [cutoff, ...where.binds];

  const colList = common.map(q).join(", ");
  const nowIso = new Date().toISOString();

  // INSERT … SELECT + DELETE in one batch = atomic move to the bin.
  const [ins] = await db.batch([
    db.prepare(
      `INSERT INTO ${trash} (${colList}${trashCols.has("trashed_at") ? ', "trashed_at"' : ""})
       SELECT ${colList}${trashCols.has("trashed_at") ? ", ?" : ""}
       FROM ${table} WHERE ${where.sql}`
    ).bind(...(trashCols.has("trashed_at") ? [nowIso, ...whereBinds] : whereBinds)),
    db.prepare(`DELETE FROM ${table} WHERE ${where.sql}`).bind(...whereBinds),
  ]);

  return { archived: ins?.meta?.changes ?? 0 };
}

export async function purgeOldTasks(env) {
  if (!env.TIMETABLE) return { skipped: "TIMETABLE binding missing" };
  const db = env.TIMETABLE;

  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400e3)
    .toISOString()
    .slice(0, 10);

  const results = {};
  for (const [table, trash] of Object.entries(LIVE_TABLES)) {
    results[table] = await archiveTable(db, table, trash).catch((e) => ({ error: e?.message || "archive failed" }));
  }

  return { retention_days: RETENTION_DAYS, cutoff, tables: results };
}
