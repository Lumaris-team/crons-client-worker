// Daily trash purge: permanently deletes rows that have been in the bin for
// more than 30 days — trash_tasks / trash_events (timetable D1) and
// trash_chapters (subjects_data D1). Runs at midnight via the "0 0 * * *"
// cron trigger; trashed_at is stamped by main-client-worker on every move.
//
// Rows with trashed_at NULL (legacy, pre-column) are kept — the worker
// backfills them on first touch, and the next run picks them up.

const RETENTION_DAYS = 30;

async function purgeTable(db, table) {
  try {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400e3).toISOString();
    const res = await db
      .prepare(`DELETE FROM ${table} WHERE trashed_at IS NOT NULL AND trashed_at < ?`)
      .bind(cutoff)
      .run();
    return { deleted: res?.meta?.changes ?? 0 };
  } catch (e) {
    return { error: e?.message || "purge failed" };
  }
}

export async function purgeTrash(env) {
  const out: any = { retention_days: RETENTION_DAYS };

  if (env.TIMETABLE) {
    for (const table of ["trash_tasks", "trash_events"]) {
      out[table] = await purgeTable(env.TIMETABLE, table);
    }
  } else {
    out.timetable = { skipped: "TIMETABLE binding missing" };
  }

  if (env.SUBJECTS_DATA) {
    out.trash_chapters = await purgeTable(env.SUBJECTS_DATA, "trash_chapters");
  } else {
    out.subjects_data = { skipped: "SUBJECTS_DATA binding missing" };
  }

  if (env.SCHOOL_DATA) {
    try {
      const result = await env.SCHOOL_DATA.prepare(
        "DELETE FROM ed_imports WHERE datetime(created_at) IS NULL OR datetime(created_at) <= datetime('now','-7 days') OR id < (SELECT MAX(id) FROM ed_imports)"
      ).run();
      out.ed_imports = {deleted:result?.meta?.changes || 0};
    } catch { out.ed_imports = {error:"snapshot_cleanup_unavailable"}; }
  }
  return out;
}
