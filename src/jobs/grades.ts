// Hourly grade watch: diffs the ÉcoleDirecte grade feed against `ed_marks`
// rows with source='ed' in the school_data D1 and pushes a native
// notification (APNs/FCM) when new grades appear.
//
// ed_marks doubles as the detection store requested for Lumaris: every ED
// grade is mirrored there with source='ed', is_new=1 on first sight and a
// stable signature (same format as EDnewgrades' makeNoteId). Manual entries
// use source='manual' and are never touched by this job.
//
// First run seeds silently (is_new=0) so the whole history doesn't spam.

import { sendPush, pushConfigured } from "../push.js";

const PERIODS = ["trimestre1", "trimestre2", "trimestre3", "semestre1", "semestre2", "examen_blanc", "annee"];
const PERIOD_LABELS: Record<string, string> = {
  trimestre1: "Trimestre 1",
  trimestre2: "Trimestre 2",
  trimestre3: "Trimestre 3",
  semestre1: "Semestre 1",
  semestre2: "Semestre 2",
  examen_blanc: "Examen blanc",
  annee: "Année",
};

let marksReady = false;
async function ensureMarksTable(db) {
  if (marksReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ed_marks (
    mark_id INTEGER NOT NULL,
    periode TEXT NOT NULL,
    matiere TEXT NOT NULL,
    titre TEXT,
    note TEXT NOT NULL,
    note_sur TEXT NOT NULL,
    coefficient TEXT,
    non_significatif BOOLEAN NOT NULL DEFAULT 0,
    date TEXT,
    date_saisie TEXT,
    classe_moyenne TEXT,
    classe_min TEXT,
    classe_max TEXT,
    commentaire TEXT,
    source TEXT,
    is_new BOOLEAN,
    signature TEXT
  )`).run();
  // Columns added after the table first shipped — ALTER is idempotent-ish:
  // ignore "duplicate column" errors.
  for (const col of ["source TEXT", "is_new BOOLEAN", "signature TEXT"]) {
    try { await db.prepare(`ALTER TABLE ed_marks ADD COLUMN ${col}`).run(); } catch { /* exists */ }
  }
  marksReady = true;
}

function norm(v: any): string {
  return String(v ?? "").trim();
}

// Same identity as ed-client-worker's EDnewgrades makeNoteId.
function makeNoteId(periode: string, matiere: string, note: any): string {
  return [
    norm(periode), norm(matiere), norm(note?.dateSaisie), norm(note?.date),
    norm(note?.titre), norm(note?.note), norm(note?.noteSur),
    norm(note?.coefficient), norm(note?.min), norm(note?.max),
    norm(note?.significatif), norm(note?.moyenne),
  ].join("||");
}

function truthy(v: any): number {
  return v === true || v === 1 || ["1", "true", "oui"].includes(String(v ?? "").trim().toLowerCase()) ? 1 : 0;
}

interface FlatNote {
  periode: string;
  matiere: string;
  note: any;
  signature: string;
}

function flattenGrades(grades: any): FlatNote[] {
  const out: FlatNote[] = [];
  if (!grades || typeof grades !== "object") return out;
  for (const periode of PERIODS) {
    const matieres = grades[periode];
    if (!matieres || typeof matieres !== "object") continue;
    for (const [matiere, notes] of Object.entries<any>(matieres)) {
      if (!Array.isArray(notes)) continue;
      for (const note of notes) {
        out.push({ periode, matiere, note, signature: makeNoteId(periode, matiere, note) });
      }
    }
  }
  return out;
}

async function nextMarkId(db): Promise<number> {
  const row = await db.prepare("SELECT COALESCE(MAX(mark_id), 0) + 1 AS id FROM ed_marks").first();
  return Number(row?.id) || 1;
}

export async function checkGrades(env) {
  if (!env.ED_CLIENT) return { skipped: "ED_CLIENT binding missing" };
  if (!env.SCHOOL_DATA) return { skipped: "SCHOOL_DATA binding missing" };
  if (!env.TIMETABLE) return { skipped: "TIMETABLE binding missing" };

  const res = await env.ED_CLIENT.fetch("https://ed.internal/grades", {
    headers: { filter: "true" },
  });
  const grades = await res.json().catch(() => null);

  if (grades?._mirror) return { skipped:"offline mirror" };
  if (grades?.qcm_required) return { skipped: "qcm_required" };
  if (!grades || typeof grades !== "object" || grades.error) {
    return { error: grades?.error || "invalid grades payload" };
  }

  const flat = flattenGrades(grades);
  if (flat.length === 0) return { skipped: "no grades in feed" };

  const db = env.SCHOOL_DATA;
  await ensureMarksTable(db);

  // Purge rows whose period key the current scheme no longer emits.
  const validPeriods = Object.keys(grades).filter((k) =>
    /^(?:trimestre|semestre)\d+$|^examen_blanc$|^annee$/.test(k));
  if (validPeriods.length) {
    const ph = validPeriods.map(() => "?").join(",");
    await db.prepare(`DELETE FROM ed_marks WHERE source = 'ed' AND periode NOT IN (${ph})`)
      .bind(...validPeriods).run();
  }

  const { results: seenRows } = await db
    .prepare("SELECT signature FROM ed_marks WHERE source = 'ed' AND signature IS NOT NULL")
    .all();
  const seen = new Set<string>((seenRows || []).map((r: any) => String(r.signature)));
  const seeding = seen.size === 0;

  const fresh = flat.filter((f) => !seen.has(f.signature));
  if (fresh.length === 0) return { checked: flat.length, new: 0 };

  // Mirror new grades into ed_marks — is_new=1 only outside seed mode.
  let markId = await nextMarkId(db);
  const now = new Date().toISOString().slice(0, 10);
  const statements = fresh.map((f) => {
    const n = f.note || {};
    const id = markId++;
    return db.prepare(
      `INSERT INTO ed_marks
         (mark_id, periode, matiere, titre, note, note_sur, coefficient,
          non_significatif, date, date_saisie, classe_moyenne, classe_min,
          classe_max, source, is_new, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ed', ?, ?)`
    ).bind(
      id, f.periode, f.matiere, norm(n.titre) || null,
      norm(n.note) || "?", norm(n.noteSur) || "20", norm(n.coefficient) || "1",
      truthy(n.significatif), norm(n.date) || null, norm(n.dateSaisie) || now,
      norm(n.moyenne) || null, norm(n.min) || null, norm(n.max) || null,
      seeding ? 0 : 1, f.signature
    );
  });
  for (let i = 0; i < statements.length; i += 100) {
    await db.batch(statements.slice(i, i + 100));
  }

  if (seeding) {
    return { seeded: fresh.length, total: flat.length };
  }

  // ---- Push notification ----
  let push: any = { skipped: "push not configured" };
  if (pushConfigured(env)) {
    const { results: tokens } = await env.TIMETABLE.prepare(
      "SELECT platform, push_token FROM device_tokens WHERE disabled = 0"
    ).all();
    if ((tokens || []).length === 0) {
      push = { skipped: "no registered devices" };
    } else {
      const lines = fresh.slice(0, 8).map((f) => {
        const n = f.note || {};
        const score = `${norm(n.note) || "?"}/${norm(n.noteSur) || "20"}`;
        const title = norm(n.titre) ? ` — ${norm(n.titre)}` : "";
        return `${f.matiere} : ${score}${title} (${PERIOD_LABELS[f.periode] || f.periode})`;
      });
      if (fresh.length > 8) lines.push(`… et ${fresh.length - 8} autre${fresh.length - 8 > 1 ? "s" : ""}`);
      const count = fresh.length;
      push = await sendPush(env, tokens as any, {
        title: count === 1 ? "Nouvelle note" : `${count} nouvelles notes`,
        body: lines.join("\n"),
        click: "lumaris://notes",
      });
      // Disable tokens APNs/FCM reported as dead.
      if (push.invalid?.length) {
        const ph = push.invalid.map(() => "?").join(",");
        await env.TIMETABLE.prepare(
          `UPDATE device_tokens SET disabled = 1, last_seen = ? WHERE push_token IN (${ph})`
        ).bind(new Date().toISOString(), ...push.invalid).run();
      }
    }
  }

  return { checked: flat.length, inserted: fresh.length, push };
}
