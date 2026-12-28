# Billy Vault Auto — Automatizador Cloud de Tutoriales de Magia

Sistema web y worker en segundo plano diseñado para gestionar, clasificar con IA y subir automáticamente vídeos de tutoriales de magia a la carpeta **`Learn Some Magic`** en Google Drive, preparado para ejecutarse de forma autónoma en **Render.com**.

---

## 1. Arquitectura del sistema

La aplicación separa claramente cada responsabilidad:

1. **Frontend (`src/`)**: Panel minimalista en React + Vite + Tailwind CSS v4 (responsive para móvil, tablet y ordenador).
2. **Backend API (`server.ts`)**: Express 5 con validación de sesión Firebase, protección SSRF, cola persistente y endpoints de automatización (`/api/automation/*`, `/api/source/check`, `/api/worker/*`, `/api/drive/*`, `/api/ai/classify`, `/api/catalog/*`).
3. **Conector modular de origen (`server/connectors/`)**:
   - `bilivaultConnector.ts`: Conector autorizado por Basic Auth contra `BILIVAULT_BASE_URL` (sin eludir autenticación, CAPTCHA ni DRM).
4. **Worker persistente (`server/worker.ts` y `render/worker.ts`)**:
   - Cola persistida en disco (`worker-queue.json`) con recuperación automática tras reinicios (sin perder archivos temporales ya descargados ni bloques parciales `.part.meta`).
   - Descargas reanudables con **Turbo `curl --http2 --parallel` (8× bloques de 2 MiB)**, respaldo Node 8×, `yt-dlp` en Docker o conector remoto de BiliVault.
   - Subidas reanudables de **16 MiB** a Google Drive con recuperación automática por byte (`Range` / HTTP `308`), verificación final por ID y limpieza temporal **solo después de confirmar la subida**.
   - Soporte de **token OAuth offline (`server/driveAuth.ts`)** con renovación automática cada ~55 min para funcionar 24/7 sin mantener tu iPad ni Safari abiertos.
   - Reintentos en **3 pasadas** con backoff exponencial y jitter.
5. **Clasificador IA (`server/classifier.ts`)**: Categorización automática de tutoriales de magia por técnica con Gemini (`@google/genai`) + reglas instantáneas locales por mago y disciplina.
6. **Base de datos**:
   - **Entorno de vista previa**: Firebase Firestore aislado por usuario con reglas desplegadas.
   - **Despliegue en Render**: PostgreSQL mediante `render/schema.sql` y el esquema Drizzle ORM (`render/schema.ts` + `render/drizzle.config.ts`).

---

## 2. Cómo funciona el flujo de automatización

1. El usuario configura una vez la fuente y la frecuencia (desde **cada 15 minutos** hasta **una vez al día**).
2. El programador comprueba periódicamente el estado de la fuente (`GET /api/source/check`) y lanza tareas pendientes o recuperables.
3. Los vídeos nuevos se deduplican por URL canónica antes de entrar en la cola.
4. Cada vídeo se descarga en el servidor (`/data/downloads`), se clasifica y se sube directamente a `Learn Some Magic/<Categoría>/<Subcategoría>/`.
5. Antes de descargar o subir, el servidor verifica si ya existe en Google Drive por `appProperties.bilivaultId`, nombre exacto o etiqueta `[BV...]` para evitar duplicados.
6. Tras verificar los metadatos en Drive, se borra el archivo temporal y el estado pasa a **Completado** (`VERIFIED`).

---

## 3. Limitaciones reales de BiliVault y Render

- **BiliVault no expone una API pública de catálogo**: `GET /api/health` responde con el estado del servicio (`ytdlp`, `ffmpeg`, `active`), mientras que sus rutas de descarga están protegidas con **Basic Auth**. Si `bilivault.onrender.com` devuelve HTTP `401`, el worker activa automáticamente el motor directo **Turbo `curl` HTTP/2 8×** contra los streams públicos HTML5 de Bilibili (o `yt-dlp` en Docker).
- **Ejecución sin iPad / Safari abierto**: El token del navegador (`X-Drive-Token`) caduca al cabo de ~60 min y vive solo en memoria. Para que el servidor siga subiendo vídeos a Google Drive cuando cierras la web o apagas el iPad, **es obligatorio** configurar `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` y `GOOGLE_REFRESH_TOKEN` en el panel **Environment** de Render.
- **Almacenamiento persistente en Render**: `render.yaml` incluye un **Render Disk** de 10 GB montado en `/data` (`DOWNLOAD_DIR=/data/downloads`, `STATE_DIR=/data/state`) en `billy-vault-auto-web`, por lo que el servicio web ya incluye el worker persistente y no pierde las tareas ni los archivos parciales al reiniciarse.

---

## 4. Variables de entorno (`.env.example`)

Configura estas variables únicamente en el panel **Environment** de Render (nunca las subas al repositorio ni las escribas en el código):

| Variable | Uso |
|---|---|
| `GEMINI_API_KEY` | Clasificación automática por técnica de magia |
| `DOWNLOAD_DIR` | Directorio temporal de descargas (`/tmp/downloads`) |
| `STATE_DIR` | Estado persistente del worker (`/tmp/state`) |
| `AUTOMATION_ENABLED` | `true` para activar el ciclo automático en el worker de Render |
| `AUTOMATION_INTERVAL_MINUTES` | Frecuencia en minutos (ej. `60`) |
| `BILIVAULT_BASE_URL` | Instancia origen (`https://bilivault.onrender.com`) |
| `BILIVAULT_USERNAME` | Usuario Basic Auth de tu instancia de BiliVault |
| `BILIVAULT_PASSWORD` | Contraseña Basic Auth de tu instancia de BiliVault |
| `DATABASE_URL` | Cadena PostgreSQL de Render |
| `GOOGLE_CLIENT_ID` | Client ID OAuth para el worker desatendido |
| `GOOGLE_CLIENT_SECRET` | Client Secret OAuth para el worker desatendido |
| `GOOGLE_REFRESH_TOKEN` | Refresh token offline con permiso `https://www.googleapis.com/auth/drive` |
| `DRIVE_ROOT_FOLDER_NAME` | Carpeta destino en Google Drive (`Learn Some Magic`) |

---

## 5. Obtener `GOOGLE_REFRESH_TOKEN` para ejecución 24/7

1. En **Google Cloud Console**, habilita la **Google Drive API**.
2. Crea un cliente **OAuth 2.0 (Aplicación web)** y añade tu URI de redirección autorizada.
3. Solicita autorización con el scope `https://www.googleapis.com/auth/drive`, `access_type=offline` y `prompt=consent`.
4. Intercambia el código de autorización para obtener el `refresh_token`.
5. Guarda `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` y `GOOGLE_REFRESH_TOKEN` en las variables del **Background Worker** en Render. El worker renovará el token de acceso automáticamente cada 45 minutos.

---

## 6. Despliegue en Render.com paso a paso

1. Sube este proyecto a un repositorio privado de GitHub.
2. En **Render**, selecciona **New → Blueprint** y apunta al repositorio (usará `render.yaml` y `Dockerfile`, que ya incluyen **Node.js 22**, **FFmpeg** y **yt-dlp**).
3. Render provisionará:
   - `billy-vault-auto-web` (Web Service con `/api/health`).
   - `billy-vault-auto-worker` (Background Worker ejecutando `npx tsx render/worker.ts`).
   - `billy-vault-auto-db` (PostgreSQL).
4. Rellena las variables secretas (`BILIVAULT_USERNAME`, `BILIVAULT_PASSWORD`, `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`).
5. Aplica el esquema PostgreSQL:
   - Opción SQL directa: `psql "$DATABASE_URL" -f render/schema.sql`
   - Opción Drizzle ORM: instala `npm install drizzle-orm drizzle-kit pg` y ejecuta `npm run db:push`.
6. Abre la URL del servicio web, conecta tu cuenta de Google, vincula la carpeta **`Learn Some Magic`** y pulsa **Activar automatización**.

---

## 7. Pruebas locales

```bash
npm run test:pipeline
npm run lint
npm run build
```
