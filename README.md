<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/a03346d9-6a14-4f70-a39c-ece896495f67

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Cursos y materias (actualización de esquema v2)

Los **cursos** (ej. `5°1°`) se crean una vez, con sus alumnos, y luego se les **asignan materias**. La asistencia se lleva por materia; los alumnos se comparten entre las materias del curso.

Al iniciar, una base anterior se migra sola (cursos con igual nombre y año se unifican y sus alumnos se fusionan por nombre). Antes de migrar se crea una copia completa: `data/attendance.pre-v2-<fecha>.db`.

**Volver a la versión anterior sin perder datos**
1. En la versión nueva: *Respaldo* (descarga el zip).
2. Instalar la versión anterior y usar *Restaurar* con ese zip (el respaldo conserva el formato anterior; los alumnos compartidos se duplican por materia).

**Emergencia** (si la migración falla): detener el servidor y reemplazar `data/attendance.db` por `data/attendance.pre-v2-*.db`. Se pierde lo cargado después de migrar.
