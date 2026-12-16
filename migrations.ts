import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

type DB = InstanceType<typeof Database>;

// Correct a historical month-name typo. Because the month name is used as a
// storage key, existing data must be re-keyed rather than just relabeled.
export const MONTH_FIXES: Record<string, string> = { 'Novembiembre': 'Noviembre' };

const SCHEMA_VERSION = 2;

// Everything here is additive: legacy tables/columns are never dropped or renamed,
// so an older build can still open the file.
export function initSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subjects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS divisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      year INTEGER DEFAULT 2026
    );

    -- Since schema v2 a "course" row is the assignment of a subject to a division.
    CREATE TABLE IF NOT EXISTS courses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      schedule_json TEXT DEFAULT '[]',
      students_json TEXT DEFAULT '[]',
      attendance_json TEXT DEFAULT '{}',
      FOREIGN KEY (subject_id) REFERENCES subjects(id)
    );

    CREATE TABLE IF NOT EXISTS students (
      id TEXT PRIMARY KEY,
      course_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      group_name TEXT
    );

    CREATE TABLE IF NOT EXISTS attendance (
      course_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      day INTEGER NOT NULL,
      student_id TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (course_id, month, day, student_id)
    );

    CREATE INDEX IF NOT EXISTS idx_students_course ON students(course_id);
    CREATE INDEX IF NOT EXISTS idx_attendance_course ON attendance(course_id);
  `);

  // Idempotent column adds (older DBs may predate these columns).
  for (const stmt of [
    'ALTER TABLE courses ADD COLUMN schedule_json TEXT DEFAULT "[]"',
    'ALTER TABLE courses ADD COLUMN year INTEGER DEFAULT 2026',
    'ALTER TABLE courses ADD COLUMN division_id INTEGER',
    'ALTER TABLE students ADD COLUMN division_id INTEGER',
  ]) {
    try { db.exec(stmt); } catch (e) { /* column already exists */ }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_students_division ON students(division_id)');
}

// Expand one legacy course's JSON blobs into the students/attendance tables.
export function importLegacyCourse(db: DB, courseId: number, studentsJson: string, attendanceJson: string) {
  const insStudent = db.prepare('INSERT OR IGNORE INTO students (id, course_id, name, group_name) VALUES (?, ?, ?, ?)');
  const insAtt = db.prepare('INSERT OR IGNORE INTO attendance (course_id, month, day, student_id, status) VALUES (?, ?, ?, ?, ?)');

  for (const s of JSON.parse(studentsJson || '[]')) {
    const id = s.id != null ? String(s.id) : randomUUID();
    insStudent.run(id, courseId, s.name ?? '', s.group ?? null);
  }
  const attendance = JSON.parse(attendanceJson || '{}');
  for (const rawMonth in attendance) {
    const month = MONTH_FIXES[rawMonth] || rawMonth;
    for (const day in attendance[rawMonth]) {
      for (const studentId in attendance[rawMonth][day]) {
        const status = attendance[rawMonth][day][studentId];
        if (status) insAtt.run(courseId, month, Number(day), String(studentId), status);
      }
    }
  }
}

const norm = (s: string) => (s ?? '').trim().toLowerCase();

// v2: group "Subject > Course" rows into shared divisions (same name + year) and
// merge their students by name. Attendance is re-pointed to the surviving student.
// Idempotent: only touches rows whose division_id is still NULL.
export function migrateToDivisions(db: DB) {
  db.transaction(() => {
    const divByKey = new Map<string, number>();
    for (const d of db.prepare('SELECT id, name, year FROM divisions').all() as any[]) {
      divByKey.set(`${norm(d.name)}|${d.year}`, d.id);
    }
    const insDiv = db.prepare('INSERT INTO divisions (name, year) VALUES (?, ?)');
    const setCourseDiv = db.prepare('UPDATE courses SET division_id = ? WHERE id = ?');

    const courses = db.prepare('SELECT id, name, year FROM courses WHERE division_id IS NULL ORDER BY id').all() as any[];
    for (const c of courses) {
      const year = c.year ?? 2026;
      const key = `${norm(c.name)}|${year}`;
      let divId = divByKey.get(key);
      if (divId == null) {
        divId = Number(insDiv.run(c.name.trim(), year).lastInsertRowid);
        divByKey.set(key, divId);
      }
      setCourseDiv.run(divId, c.id);
    }

    // canon[divId][normName] = ids of surviving students, in order of appearance.
    // The k-th homonym of a course maps to the k-th canonical one, so two real
    // students sharing a name inside one course are never merged together.
    const canon = new Map<number, Map<string, string[]>>();
    const moveAtt = db.prepare('UPDATE OR IGNORE attendance SET student_id = ? WHERE course_id = ? AND student_id = ?');
    const delStudent = db.prepare('DELETE FROM students WHERE id = ?');
    const delAtt = db.prepare('DELETE FROM attendance WHERE course_id = ? AND student_id = ?');
    const setStudentDiv = db.prepare('UPDATE students SET division_id = ? WHERE id = ?');

    for (const c of db.prepare('SELECT id, division_id FROM courses ORDER BY id').all() as any[]) {
      const pending = db.prepare('SELECT id, name FROM students WHERE course_id = ? AND division_id IS NULL ORDER BY rowid').all(c.id) as any[];
      if (!pending.length) continue;
      if (!canon.has(c.division_id)) canon.set(c.division_id, new Map());
      const byName = canon.get(c.division_id)!;
      const seen = new Map<string, number>();

      for (const s of pending) {
        const n = norm(s.name);
        const k = seen.get(n) ?? 0;
        seen.set(n, k + 1);
        const list = byName.get(n) ?? [];
        byName.set(n, list);

        if (list[k] && list[k] !== s.id) {
          moveAtt.run(list[k], c.id, s.id);
          // Anything the IGNORE kept (conflicting cell) belongs to the dropped duplicate.
          delAtt.run(c.id, s.id);
          delStudent.run(s.id);
        } else {
          list[k] = s.id;
          setStudentDiv.run(c.division_id, s.id);
        }
      }
    }
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  })();
}

// Full startup sequence. Takes a file copy of the DB before touching a pre-v2
// database that has data, so the previous program version can always be restored.
export function runMigrations(db: DB, dataDir: string) {
  const version = db.pragma('user_version', { simple: true }) as number;

  if (version < SCHEMA_VERSION) {
    const hasCourses = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='courses'").get()
      && db.prepare('SELECT 1 FROM courses LIMIT 1').get();
    if (hasCourses) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = path.join(dataDir, `attendance.pre-v2-${stamp}.db`);
      if (!fs.existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      console.log(`DB backup before migration: ${file}`);
    }
  }

  initSchema(db);

  // v1: legacy JSON blobs -> normalized tables (JSON columns are left untouched).
  if (version < 1) {
    db.transaction(() => {
      for (const c of db.prepare('SELECT id, students_json, attendance_json FROM courses').all() as any[]) {
        importLegacyCourse(db, c.id, c.students_json, c.attendance_json);
      }
      db.pragma('user_version = 1');
    })();
  }

  if (version < SCHEMA_VERSION) migrateToDivisions(db);
}
