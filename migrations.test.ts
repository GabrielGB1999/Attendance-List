import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema, migrateToDivisions } from './migrations';

function legacyDb() {
  const db = new Database(':memory:');
  initSchema(db);
  db.exec(`
    INSERT INTO subjects (id, name) VALUES (1, 'Mate'), (2, 'Historia');
    INSERT INTO courses (id, subject_id, name, year) VALUES (1, 1, '5°1°', 2026), (2, 2, '5°1° ', 2026), (3, 1, '6°', 2026);
    INSERT INTO students (id, course_id, name) VALUES
      ('a1', 1, 'Ana'), ('b1', 1, 'Beto'),
      ('a2', 2, 'ana'), ('c2', 2, 'Carla'),
      ('j1', 3, 'Juan'), ('j2', 3, 'Juan');
    INSERT INTO attendance VALUES (1, 'Marzo', 1, 'a1', 'P'), (2, 'Marzo', 1, 'a2', 'A'), (3, 'Marzo', 1, 'j2', 'T');
  `);
  return db;
}

describe('migrateToDivisions', () => {
  it('merges same-name courses into one division and re-points attendance', () => {
    const db = legacyDb();
    migrateToDivisions(db);

    expect(db.prepare('SELECT COUNT(*) c FROM divisions').get()).toEqual({ c: 2 });
    const div = (id: number) => (db.prepare('SELECT division_id d FROM courses WHERE id = ?').get(id) as any).d;
    expect(div(1)).toBe(div(2));
    expect(div(3)).not.toBe(div(1));

    // Ana/ana merged -> 3 students in 5°1°
    expect(db.prepare('SELECT COUNT(*) c FROM students WHERE division_id = ?').get(div(1))).toEqual({ c: 3 });
    // Historia's attendance now points at the surviving Ana, and Mate's is untouched
    expect(db.prepare("SELECT status FROM attendance WHERE course_id = 2 AND student_id = 'a1'").get()).toEqual({ status: 'A' });
    expect(db.prepare("SELECT status FROM attendance WHERE course_id = 1 AND student_id = 'a1'").get()).toEqual({ status: 'P' });
    expect(db.pragma('user_version', { simple: true })).toBe(2);
  });

  it('does not merge homonyms inside the same course', () => {
    const db = legacyDb();
    migrateToDivisions(db);
    expect(db.prepare("SELECT COUNT(*) c FROM students WHERE name = 'Juan'").get()).toEqual({ c: 2 });
    expect(db.prepare("SELECT status FROM attendance WHERE student_id = 'j2'").get()).toEqual({ status: 'T' });
  });

  it('is idempotent', () => {
    const db = legacyDb();
    migrateToDivisions(db);
    migrateToDivisions(db);
    expect(db.prepare('SELECT COUNT(*) c FROM divisions').get()).toEqual({ c: 2 });
    expect(db.prepare('SELECT COUNT(*) c FROM students').get()).toEqual({ c: 5 });
  });
});
