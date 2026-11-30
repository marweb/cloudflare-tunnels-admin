# Cloudflare Tunnels Admin v2 — Arquitectura y contrato

Este documento es el contrato compartido de la v2. Todo el código debe cumplirlo.

## Objetivos
1. **Seguridad**: ningún comando de shell construido con strings; todo autenticado (HTTP y WebSocket); sin `privileged`, sin `sudo`, sin terminal bash web.
2. **Auto-arranque real**: cada túnel corre en su propio contenedor `cloudflare/cloudflared` con `restart: unless-stopped`. Docker lo levanta al arrancar el servidor aunque el panel esté caído.
3. **Performance**: sin recargas de página, caché corta, eventos en vivo por Socket.io.
4. **UI premium** en español, modo claro/oscuro, sin CDNs externos.

## Stack
- Node.js 22, CommonJS, Express 4.21+, EJS, Socket.io 4, `dockerode`, `yaml`, `helmet`, `express-rate-limit`, `express-session` + `memorystore`.
- Pruebas: `node:test` + `supertest` (`npm test`). Lint: ESLint flat config (`npm run lint`).
- Node NO está instalado en el host. Ejecuta todo con Docker, por ejemplo:
  `docker run --rm --user 1000:1000 -e HOME=/tmp -v "$PWD":/app -w /app node:22-bookworm-slim npm test`

## Estructura
```
src/
  server.js            # entrada: carga config, crea app + socket, arranca reconciler, listen
  app.js               # createApp(deps) -> express app (inyectable para tests)
  config.js            # lee y valida env; en production aborta si faltan secretos o son los de ejemplo
  lib/validation.js    # validadores puros (nombre, hostname, servicio, puerto, ingress)
  lib/exec.js          # runFile(cmd, args[], opts) con execFile/spawn, timeout, sin shell
  lib/logger.js        # logger con niveles (LOG_LEVEL), sin volcar secretos ni sesiones
  middleware/auth.js   # sesión, login (timing-safe), requireAuth (HTML redirige, /api -> 401 JSON)
  middleware/csrf.js   # token por sesión; header X-CSRF-Token en todo POST/PUT/PATCH/DELETE
  middleware/security.js # helmet + CSP estricta (sin inline scripts), rate limit
  middleware/errors.js # 404/500 JSON para /api, vista para HTML; nunca expone stack
  services/cloudflaredCli.js # wrapper del binario cloudflared (create, list, info, route dns, delete, version)
  services/dockerRuntime.js  # contenedores de túnel vía dockerode
  services/tunnelConfig.js   # lee/escribe /etc/cloudflared/<Nombre>.yml de forma atómica
  services/tunnelService.js  # orquesta todo; única fuente de verdad para rutas
  services/reconciler.js     # al arrancar: adopta y migra
  routes/auth.js  routes/api.js  routes/pages.js
  realtime/socket.js   # auth Socket.io con la sesión, logs en vivo, eventos
views/  public/  test/
```
Se eliminan: `app.js` raíz, `controllers/`, `utils/` (systemd, terminal, tunnelAutoStart, tunnelStateManager, docker, config, cloudflared), `docker-start.sh`, `test-static.js`, `systemd/`, `scripts/fix-ping-group-range.sh`, `docs/PING_GROUP_RANGE_FIX.md`, `docs/TUNNEL_AUTO_START.md`, `docker-compose.container-mode.yml`.

## Variables de entorno
| Var | Default | Notas |
|---|---|---|
| `NODE_ENV` | production | |
| `PORT` | 3033 | |
| `HOST` | 0.0.0.0 | |
| `ADMIN_USERNAME` | — | obligatorio |
| `ADMIN_PASSWORD` o `ADMIN_PASSWORD_HASH` | — | uno obligatorio; hash bcrypt (`bcryptjs`) opcional |
| `SESSION_SECRET` | — | obligatorio, mínimo 32 caracteres, rechazar `your-secret-key-here` |
| `COOKIE_SECURE` | auto | `auto` = secure si la petición llega por HTTPS (`trust proxy` activado) |
| `ALLOWED_ORIGINS` | (vacío) | orígenes extra (`https://host[:puerto]`, separados por comas) que pueden abrir el WebSocket. El mismo host (`Host` o `X-Forwarded-Host`) siempre está permitido; cualquier otro `Origin` se rechaza |
| `CONFIG_DIR` | /etc/cloudflared | |
| `CREDENTIALS_DIR` | /home/appuser/.cloudflared | dentro del contenedor del panel (cert.pem + `<uuid>.json`) |
| `CREDENTIALS_VOLUME` | (autodetectado) | nombre del volumen Docker con las credenciales; se monta en los contenedores de túnel. Si está vacío: inspecciona el contenedor `PANEL_CONTAINER_NAME` y toma el volumen montado en `CREDENTIALS_DIR`. Si tampoco hay, error claro al crear contenedores |
| `PANEL_CONTAINER_NAME` | cloudflare-tunnel-admin | `container_name` del compose; no cambiarlo |
| `CLOUDFLARED_IMAGE` | cloudflare/cloudflared:2026.11.2 | |
| `CLOUDFLARED_BIN` | cloudflared | |
| `TUNNEL_UID` | 1000:1000 | usuario de los contenedores de túnel |
| `SYSTEM_CONFIG` | config.yml | archivo de `CONFIG_DIR` del túnel del sistema (`cloudflared.service` del host): se lista en solo lectura y nunca se gestiona |
| `LOG_LEVEL` | info | |

## Contenedores de túnel (contrato con producción)
Ya existen en producción con exactamente este esquema y el reconciler debe **adoptarlos sin recrearlos**:
- nombre: `cftunnel-<nombre en minúsculas>`
- labels: `cf-tunnels-admin.managed=true`, `cf-tunnels-admin.tunnel=<Nombre original>`
- imagen `CLOUDFLARED_IMAGE`, `--network host`, `--user TUNNEL_UID`, `RestartPolicy` `unless-stopped` (auto-arranque ON) o `no` (OFF)
- mounts: `CONFIG_DIR/<Nombre>.yml` → `/etc/cloudflared/config.yml:ro`; volumen `CREDENTIALS_VOLUME` → `/home/appuser/.cloudflared:ro`
- cmd: `tunnel --no-autoupdate --config /etc/cloudflared/config.yml run`
- El YAML de cada túnel tiene `tunnel: <uuid>`, `credentials-file: /home/appuser/.cloudflared/<uuid>.json` e `ingress:` terminando en `- service: http_status:404`.
- Cambiar el auto-arranque = `container.update({RestartPolicy})`, sin recrear el contenedor. Cambiar el ingress = reescribir el YAML y reiniciar el contenedor.

## Reconciler (al arrancar, idempotente)
1. Lista los YAML de `CONFIG_DIR` (excepto `SYSTEM_CONFIG` y `tunnel-state.json`) y los contenedores con label managed.
2. Si un YAML tiene `tunnel-state.json` con `enabled: true` y no tiene contenedor → crea el contenedor (auto-arranque ON) y lo arranca.
3. Nunca borra ni detiene nada. Registra lo que hizo.

## API (todas bajo sesión, salvo `/api/health`; las respuestas son JSON)
Éxito `{success:true, ...}`; error `{success:false, error:"mensaje en español", code:"CODIGO"}`.
- `GET /api/health` (público) → `{ok:true}`
- `GET /api/system` → `{panelVersion, cloudflaredVersion, image, authenticated (existe cert.pem), dockerOk, systemTunnel:{name, hostnames[], running}}`
- `GET /api/tunnels` → `{tunnels:[Tunnel]}`
- `GET /api/tunnels/:name` → `{tunnel}`
- `POST /api/tunnels` body `{name, ingress:[{hostname, service}], autoStart:true, overwriteDns?:false}` → crea el túnel en Cloudflare, añade las rutas DNS, escribe el YAML, crea el contenedor y lo arranca si autoStart. Responde `{tunnel, dns:[{hostname, created, overwritten}]}`
- `PUT /api/tunnels/:name/ingress` body `{ingress:[...], overwriteDns?:false}` → rutas DNS para los hostnames nuevos + YAML + restart (solo si el contenedor está en marcha). Responde `{tunnel, dns, pendingDns:[hostnames quitados]}`
- Hostnames: un hostname que ya usa otro túnel gestionado o el túnel del sistema (`SYSTEM_CONFIG`) se rechaza con 409 `HOSTNAME_IN_USE` antes de tocar Cloudflare. Si ya existe un registro DNS que apunta a otro destino, NO se sobrescribe: 409 `DNS_RECORD_EXISTS` con `hostname`; la UI pide confirmación y reenvía con `overwriteDns:true` (al crear, el túnel recién creado se revierte antes de responder)
- `POST /api/tunnels/:name/start|stop|restart`
- `POST /api/tunnels/:name/autostart` body `{enabled:boolean}`
- `POST /api/tunnels/:name/deploy` → crea el contenedor de un YAML sin contenedor
- `DELETE /api/tunnels/:name` body `{confirm:"<name>"}` → borra el contenedor, el túnel en Cloudflare (`cloudflared tunnel delete -f`), el YAML y las credenciales `<uuid>.json`. Las rutas DNS se informan como pendientes de borrar a mano (el CLI no las borra).
- `GET /api/tunnels/:name/logs?lines=200` (máximo 2000) → `{logs:"..."}`

`Tunnel = {name, uuid, ingress:[{hostname, service}], hostnames:[], status:'running'|'stopped'|'restarting'|'not_deployed'|'error', autoStart, containerId, startedAt, restartCount, connections (número o null), system:false}`

Socket.io (exige sesión; `io.use` comparte el middleware de sesión y rechaza si no hay `authenticated`):
- cliente → `logs:subscribe {name}`, `logs:unsubscribe {name}`
- servidor → `logs:line {name, line}`, `tunnels:update {tunnels}` (a partir de eventos de Docker con debounce de 500 ms), `logs:error {name, error, code}`. `code: 'LOGS_ENDED'` = el contenedor se detuvo o reinició y la transmisión terminó; el cliente puede volver a suscribirse
- `allowRequest` rechaza handshakes cuyo `Origin` no coincide con el host (CORS no aplica a WebSocket) ni está en `ALLOWED_ORIGINS`
- `POST /auth/logout` desconecta los sockets de esa sesión; una comprobación periódica (60 s) desconecta los sockets cuya sesión expiró, y cada `logs:subscribe` recarga la sesión antes de abrir el flujo
- Un solo `io.on('connection')`, registrado una vez en `realtime/socket.js`.

Auth: `GET /login`, `POST /auth/login` JSON `{username,password}` con `X-CSRF-Token`, `POST /auth/logout`. La sesión se regenera al hacer login. Rate limit de 10 intentos cada 15 min por IP. El token CSRF va en `<meta name="csrf-token">` del layout.
Sesiones anónimas (solo llevan el token CSRF): duran 30 min y pasan a 12 h al iniciar sesión; `GET /login` y `GET /auth/csrf` tienen un límite de 60 peticiones/min por IP; las páginas 404/error no crean sesión; el store en memoria tiene un máximo de 10 000 sesiones.
Estáticos: `.mjs/.js/.css` se sirven con `Cache-Control: no-cache` (revalidación por ETag) para que los módulos nunca mezclen versiones tras un redeploy; el resto, `max-age` 1 h.

## Validación (`lib/validation.js`)
- nombre de túnel: `^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$` (los existentes usan mayúsculas: BLExample, EVapi…)
- hostname: FQDN en minúsculas o mayúsculas, etiquetas de 1 a 63 caracteres, al menos un punto, máximo 253
- service: `http(s)://host[:puerto][/ruta]`, `tcp://host:puerto`, `ssh://host:puerto`, `unix:/ruta` o `http_status:NNN`
- ingress: 1 a 50 reglas, hostnames únicos
- Toda ruta de archivo se construye con `path.join(CONFIG_DIR, nombre + '.yml')` DESPUÉS de validar el nombre, y se comprueba que siga dentro de `CONFIG_DIR`.

## Contenedor del panel
- `Dockerfile` multi-stage: `node:22-bookworm-slim`, `npm ci --omit=dev`, `COPY --from=cloudflare/cloudflared:2026.11.2 /usr/local/bin/cloudflared /usr/local/bin/cloudflared` y también `/etc/ssl/certs/ca-certificates.crt` (la imagen slim no trae CA; sin ellas `cloudflared` falla con x509), usuario no root uid 1000 (`node`), `HEALTHCHECK` contra `/api/health`. Sin sudo y sin systemd.
- `.dockerignore` excluye `.env`, `.git`, `node_modules`, `test`.
- `docker-compose.yml` (lo usa Dokploy):
  - `env_file: [{path: .env, required: false}]`
  - `network_mode: host` (necesario para que los túneles y el panel lleguen a `localhost:PUERTO`)
  - `group_add: ["${DOCKER_GID:-984}"]`
  - mounts: `/var/run/docker.sock`, `/etc/cloudflared:/etc/cloudflared`, volumen de credenciales en `/home/appuser/.cloudflared`
  - `container_name: cloudflare-tunnel-admin`; volumen `cloudflared_credentials` SIN `name:` fijo (Dokploy lo nombra `<proyecto>_cloudflared_credentials`, y así se conservan las credenciales actuales)
  - `restart: unless-stopped`
  - SIN `privileged`, sin `/var/log`, sin systemctl, sin `/etc/systemd/system`.
