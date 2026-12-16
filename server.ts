import express from 'express';
import { createServer as createViteServer } from 'vite';
import Database from 'better-sqlite3';
import path from 'path';
import archiver from 'archiver';
import * as xlsx from 'xlsx';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import multer from 'multer';
import AdmZip from 'adm-zip';
import { runMigrations, migrateToDivisions, importLegacyCourse } from './migrations';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure data directory exists
const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'attendance.db');
const db = new Database(dbPath);

// Schema creation + automatic, backed-up migration (see migrations.ts).
runMigrations(db, dataDir);

// --- Helpers that read the normalized tables back into the API's shape ---
function getCourseStudents(courseId: number | string) {
  // Students belong to the division (general course) and are shared by all its subjects.
  const rows = db.prepare('SELECT id, name, group_name FROM students WHERE division_id = (SELECT division_id FROM courses WHERE id = ?)').all(courseId) as any[];
  return rows.map(r => ({ id: r.id, name: r.name, group: r.group_name || undefined }));
}

function getCourseAttendance(courseId: number | string) {
  const rows = db.prepare('SELECT month, day, student_id, status FROM attendance WHERE course_id = ?').all(courseId) as any[];
  const attendance: Record<string, Record<string, Record<string, string>>> = {};
  for (const r of rows) {
    if (!attendance[r.month]) attendance[r.month] = {};
    if (!attendance[r.month][r.day]) attendance[r.month][r.day] = {};
    attendance[r.month][r.day][r.student_id] = r.status;
  }
  return attendance;
}

// Set (or clear, when status is empty) a single attendance cell.
function setAttendanceCell(courseId: number, month: string, day: number | string, studentId: string, status: string) {
  if (!status) {
    db.prepare('DELETE FROM attendance WHERE course_id = ? AND month = ? AND day = ? AND student_id = ?')
      .run(courseId, month, Number(day), String(studentId));
  } else {
    db.prepare(`INSERT INTO attendance (course_id, month, day, student_id, status) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(course_id, month, day, student_id) DO UPDATE SET status = excluded.status`)
      .run(courseId, month, Number(day), String(studentId), status);
  }
}

async function startServer() {
  const app = express();
  const server = createServer(app);
  const wss = new WebSocketServer({ server });
  const PORT = process.env.PORT || 3000;

  app.use(express.json());

  // WebSocket handling
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      try {
        const message = JSON.parse(data.toString());
        
        if (message.type === 'attendance:update') {
          const { courseId, month, day, studentId, status } = message;

          // Update a single attendance cell in the normalized table
          setAttendanceCell(Number(courseId), month, day, String(studentId), status);

          // Broadcast to all other clients
          wss.clients.forEach((client) => {
            if (client !== ws && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({
                type: 'attendance:updated',
                courseId,
                month,
                day,
                studentId,
                status
              }));
            }
          });
        }
      } catch (e) {
        console.error('WS Error:', e);
      }
    });
  });

  const verifyAdmin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const password = req.headers['x-admin-password'];
    const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
    if (password === adminPassword) {
      next();
    } else {
      res.status(403).json({ error: 'Unauthorized: Incorrect admin password' });
    }
  };

  // API Routes
  app.get('/api/subjects', (req, res) => {
    const subjects = db.prepare('SELECT * FROM subjects').all();
    res.json(subjects);
  });

  app.get('/api/divisions', (req, res) => {
    res.json(db.prepare('SELECT id, name, year FROM divisions ORDER BY year DESC, name').all());
  });

  app.post('/api/divisions', (req, res) => {
    const name = String(req.body.name ?? '').trim();
    if (!name) return res.status(400).json({ error: 'Name required' });
    const year = Number(req.body.year) || 2026;
    const result = db.prepare('INSERT INTO divisions (name, year) VALUES (?, ?)').run(name, year);
    res.json({ id: result.lastInsertRowid, name, year });
  });

  app.get('/api/divisions/:id', (req, res) => {
    const division = db.prepare('SELECT id, name, year FROM divisions WHERE id = ?').get(req.params.id) as any;
    if (!division) return res.status(404).json({ error: 'Division not found' });
    const courses = db.prepare(`SELECT c.id, c.subject_id, s.name AS subject_name FROM courses c
      JOIN subjects s ON s.id = c.subject_id WHERE c.division_id = ? ORDER BY s.name`).all(division.id);
    res.json({ ...division, courses });
  });

  app.delete('/api/divisions/:id', verifyAdmin, (req, res) => {
    const id = req.params.id;
    db.transaction(() => {
      const courseIds = (db.prepare('SELECT id FROM courses WHERE division_id = ?').all(id) as any[]).map(c => c.id);
      const delAtt = db.prepare('DELETE FROM attendance WHERE course_id = ?');
      for (const cid of courseIds) delAtt.run(cid);
      db.prepare('DELETE FROM students WHERE division_id = ?').run(id);
      db.prepare('DELETE FROM courses WHERE division_id = ?').run(id);
      db.prepare('DELETE FROM divisions WHERE id = ?').run(id);
    })();
    res.json({ success: true });
  });

  // Assign a subject (found by name, or created) to a division.
  app.post('/api/divisions/:id/courses', (req, res) => {
    const division = db.prepare('SELECT id, name, year FROM divisions WHERE id = ?').get(req.params.id) as any;
    if (!division) return res.status(404).json({ error: 'Division not found' });
    const subjectName = String(req.body.subjectName ?? '').trim();
    if (!subjectName) return res.status(400).json({ error: 'Subject name required' });

    const result = db.transaction(() => {
      let subject = db.prepare('SELECT id FROM subjects WHERE lower(name) = lower(?)').get(subjectName) as any;
      if (!subject) subject = { id: db.prepare('INSERT INTO subjects (name) VALUES (?)').run(subjectName).lastInsertRowid };
      if (db.prepare('SELECT 1 FROM courses WHERE division_id = ? AND subject_id = ?').get(division.id, subject.id)) return null;
      return db.prepare('INSERT INTO courses (subject_id, name, schedule_json, students_json, attendance_json, year, division_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(subject.id, division.name, JSON.stringify(req.body.schedule || []), '[]', '{}', division.year, division.id);
    })();
    if (!result) return res.status(409).json({ error: 'Subject already assigned to this course' });
    res.json({ id: result.lastInsertRowid });
  });

  // Removes only this subject's assignment and its attendance; the division's students stay.
  app.delete('/api/courses/:id', verifyAdmin, (req, res) => {
    const courseId = req.params.id;
    db.transaction(() => {
      db.prepare('DELETE FROM attendance WHERE course_id = ?').run(courseId);
      db.prepare('DELETE FROM courses WHERE id = ?').run(courseId);
    })();
    res.json({ success: true });
  });

  app.get('/api/courses/:id', (req, res) => {
    const course = db.prepare('SELECT c.*, s.name AS subject_name FROM courses c JOIN subjects s ON s.id = c.subject_id WHERE c.id = ?').get(req.params.id) as any;
    if (course) {
      res.json({
        ...course,
        schedule: JSON.parse(course.schedule_json || '[]'),
        year: course.year ?? 2026,
        students: getCourseStudents(course.id),
        attendance: getCourseAttendance(course.id)
      });
    } else {
      res.status(404).json({ error: 'Course not found' });
    }
  });

  app.post('/api/courses/:id/attendance', (req, res) => {
    const { attendance: incomingAttendance } = req.body;
    const courseId = Number(req.params.id);

    try {
      db.transaction(() => {
        const course = db.prepare('SELECT id FROM courses WHERE id = ?').get(courseId);
        if (!course) {
          throw new Error('Course not found');
        }
        for (const month in incomingAttendance) {
          for (const day in incomingAttendance[month]) {
            for (const studentId in incomingAttendance[month][day]) {
              setAttendanceCell(courseId, month, day, String(studentId), incomingAttendance[month][day][studentId]);
            }
          }
        }
      })();

      // Broadcast the full, current state (rebuilt from the table) to all clients
      const mergedAttendance = getCourseAttendance(courseId);
      wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({
            type: 'attendance:full_update',
            courseId: String(courseId),
            attendance: mergedAttendance
          }));
        }
      });

      res.json({ success: true });
    } catch (error) {
      console.error('Error saving attendance:', error);
      res.status(500).json({ error: 'Failed to save attendance' });
    }
  });

  app.post('/api/courses/:id/students', (req, res, next) => {
    // Only verify admin if students are being removed
    const { students } = req.body;
    const row = db.prepare('SELECT COUNT(*) AS c FROM students WHERE division_id = (SELECT division_id FROM courses WHERE id = ?)').get(req.params.id) as any;
    if (row && students.length < row.c) {
      return verifyAdmin(req, res, next);
    }
    next();
  }, (req, res) => {
    const { students } = req.body;
    const courseId = Number(req.params.id);
    // Sync the students table to the provided list: delete removed ones, upsert
    // the rest. Attendance rows are left untouched (orphans are ignored by the
    // UI, matching the previous JSON behaviour).
    const course = db.prepare('SELECT division_id FROM courses WHERE id = ?').get(courseId) as any;
    if (!course) return res.status(404).json({ error: 'Course not found' });
    const divisionId = course.division_id;
    db.transaction(() => {
      const incomingIds = new Set(students.map((s: any) => String(s.id)));
      const existing = db.prepare('SELECT id FROM students WHERE division_id = ?').all(divisionId) as any[];
      const del = db.prepare('DELETE FROM students WHERE id = ?');
      for (const e of existing) {
        if (!incomingIds.has(String(e.id))) del.run(e.id);
      }
      const up = db.prepare(`INSERT INTO students (id, course_id, division_id, name, group_name) VALUES (?, ?, ?, ?, ?)
                             ON CONFLICT(id) DO UPDATE SET name = excluded.name, group_name = excluded.group_name`);
      for (const s of students) {
        up.run(String(s.id), courseId, divisionId, s.name ?? '', s.group ?? null);
      }
    })();
    res.json({ success: true });
  });

  app.get('/api/backup', (req, res) => {
    const subjects = db.prepare('SELECT * FROM subjects').all();
    const divisions = db.prepare('SELECT * FROM divisions').all() as any[];
    const rawCourses = db.prepare('SELECT * FROM courses').all() as any[];
    const students = db.prepare('SELECT id, course_id, division_id, name, group_name FROM students').all();
    const attendance = db.prepare('SELECT course_id, month, day, student_id, status FROM attendance').all();

    // `courses` keeps the legacy per-course shape (students_json/attendance_json) so the
    // previous program version can restore this file. Shared students are duplicated per
    // course with ids suffixed "@<courseId>", because the old schema needs unique ids.
    // Newer versions restore from the normalized `divisions/students/attendance` instead.
    const courses = rawCourses.map((c: any) => {
      const sfx = (id: string) => `${id}@${c.id}`;
      const att = getCourseAttendance(c.id);
      const legacyAtt: Record<string, Record<string, Record<string, string>>> = {};
      for (const m in att) for (const d in att[m]) for (const sid in att[m][d]) {
        ((legacyAtt[m] ??= {})[d] ??= {})[sfx(sid)] = att[m][d][sid];
      }
      return {
        id: c.id,
        subject_id: c.subject_id,
        division_id: c.division_id,
        name: c.name,
        schedule_json: c.schedule_json || '[]',
        year: c.year ?? 2026,
        students_json: JSON.stringify(getCourseStudents(c.id).map(s => ({ ...s, id: sfx(s.id) }))),
        attendance_json: JSON.stringify(legacyAtt),
      };
    });

    const archive = archiver('zip', {
      zlib: { level: 9 }
    });

    res.attachment('attendance_backup.zip');
    archive.pipe(res);

    archive.append(JSON.stringify({ version: 2, subjects, divisions, courses, students, attendance }, null, 2), { name: 'backup_data.json' });

    for (const course of rawCourses) {
      const subject = (subjects as any[]).find(s => s.id === course.subject_id);
      if (!subject) continue;
      const studentList = getCourseStudents(course.id);
      const attendanceData = getCourseAttendance(course.id);

      const wb = xlsx.utils.book_new();

      const wsData = [['ID', 'Name', 'Group']];
      studentList.forEach((s: any) => {
        wsData.push([s.id, s.name, s.group || '']);
      });
      const ws = xlsx.utils.aoa_to_sheet(wsData);
      xlsx.utils.book_append_sheet(wb, ws, 'Students');

      const studentNames = new Map<string, string>(
        studentList.map((s: any) => [String(s.id), s.name])
      );
      const attData = [['Month', 'Day', 'Student ID', 'Student Name', 'Status']];
      for (const month in attendanceData) {
        for (const day in attendanceData[month]) {
          for (const studentId in attendanceData[month][day]) {
            attData.push([month, day, studentId, studentNames.get(studentId) || '', attendanceData[month][day][studentId]]);
          }
        }
      }
      const wsAtt = xlsx.utils.aoa_to_sheet(attData);
      xlsx.utils.book_append_sheet(wb, wsAtt, 'Attendance');

      const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
      archive.append(buffer, { name: `${course.name}/${subject.name}.xlsx` });
    }

    archive.finalize();
  });

  const upload = multer({ storage: multer.memoryStorage() });

  app.post('/api/restore', verifyAdmin, upload.single('backup'), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    try {
      const zip = new AdmZip(req.file.buffer);
      const zipEntries = zip.getEntries();
      
      let backupDataJson = null;
      
      for (const entry of zipEntries) {
        if (entry.entryName === 'backup_data.json') {
          backupDataJson = entry.getData().toString('utf8');
          break;
        }
      }

      if (backupDataJson) {
        const backup = JSON.parse(backupDataJson);
        const { subjects, courses } = backup;

        db.transaction(() => {
          db.prepare('DELETE FROM attendance').run();
          db.prepare('DELETE FROM students').run();
          db.prepare('DELETE FROM courses').run();
          db.prepare('DELETE FROM divisions').run();
          db.prepare('DELETE FROM subjects').run();

          const insertSubject = db.prepare('INSERT INTO subjects (id, name) VALUES (?, ?)');
          for (const sub of subjects ?? []) insertSubject.run(sub.id, sub.name);

          if (backup.version >= 2) {
            // Current format: restore the normalized tables as they are.
            const insDiv = db.prepare('INSERT INTO divisions (id, name, year) VALUES (?, ?, ?)');
            for (const d of backup.divisions ?? []) insDiv.run(d.id, d.name, d.year ?? 2026);
            const insCourse = db.prepare('INSERT INTO courses (id, subject_id, name, schedule_json, year, division_id) VALUES (?, ?, ?, ?, ?, ?)');
            for (const c of courses ?? []) insCourse.run(c.id, c.subject_id, c.name, c.schedule_json ?? '[]', c.year ?? 2026, c.division_id);
            const insStudent = db.prepare('INSERT INTO students (id, course_id, division_id, name, group_name) VALUES (?, ?, ?, ?, ?)');
            for (const s of backup.students ?? []) insStudent.run(s.id, s.course_id, s.division_id, s.name, s.group_name ?? null);
            const insAtt = db.prepare('INSERT INTO attendance (course_id, month, day, student_id, status) VALUES (?, ?, ?, ?, ?)');
            for (const a of backup.attendance ?? []) insAtt.run(a.course_id, a.month, a.day, a.student_id, a.status);
          } else {
            // Legacy (pre-division) backup: import per-course JSON, then group into divisions.
            const insertCourse = db.prepare('INSERT INTO courses (id, subject_id, name, schedule_json, students_json, attendance_json, year) VALUES (?, ?, ?, ?, ?, ?, ?)');
            for (const c of courses ?? []) {
              const studentsJson = c.students_json ?? '[]';
              const attendanceJson = c.attendance_json ?? '{}';
              insertCourse.run(c.id, c.subject_id, c.name, c.schedule_json ?? '[]', studentsJson, attendanceJson, c.year ?? 2026);
              importLegacyCourse(db, c.id, studentsJson, attendanceJson);
            }
            migrateToDivisions(db);
          }
        })();

        // Broadcast a refresh to all clients to reload their data
        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({ type: 'restore:complete' }));
          }
        });

        return res.json({ success: true });
      } else {
        return res.status(400).json({ error: 'The uploaded file does not contain a valid backup_data.json. Legacy Excel-only backups cannot be restored automatically.' });
      }
    } catch (error: any) {
      console.error('Restore error:', error);
      return res.status(500).json({ error: 'Failed to restore backup: ' + error.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static('dist'));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  server.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
