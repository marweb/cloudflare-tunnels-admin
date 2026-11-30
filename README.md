# Cloudflare Tunnels Admin (v2)

Panel web en español para administrar túneles de Cloudflare como contenedores Docker. Cada túnel corre en su propio contenedor `cloudflare/cloudflared` con `restart: unless-stopped`, así que **Docker lo levanta al reiniciar el servidor aunque el panel esté caído**.

- Crear túneles (túnel en Cloudflare + rutas DNS + YAML + contenedor), editar rutas, iniciar, detener, reiniciar, desplegar y eliminar.
- Auto-arranque por túnel (política de reinicio de Docker), sin systemd ni privilegios.
- Logs en vivo y lista de túneles en tiempo real con Socket.io.
- Interfaz clara/oscura, sin CDNs externos, CSP estricta.

Guía de despliegue (Dokploy, variables, migración desde v1, verificación tras reiniciar): **[DOCKER.md](DOCKER.md)**.
Contrato técnico: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

## Antes de desplegar (resumen)

1. `SESSION_SECRET` de **al menos 32 caracteres** (`openssl rand -hex 32`). Con menos, el panel no arranca en producción.
2. `ADMIN_USERNAME` y `ADMIN_PASSWORD` (o `ADMIN_PASSWORD_HASH`) distintos de los de ejemplo.
3. `DOCKER_GID` = GID del grupo `docker` del host (`getent group docker`).
4. Despliega en el **mismo proyecto de Dokploy** que la versión anterior para reutilizar el volumen de credenciales (`cert.pem`).

## Seguridad

- Ningún comando se construye como texto de shell: `execFile`/`spawn` con listas de argumentos.
- Todo requiere sesión (HTTP y WebSocket), salvo `GET /api/health`. El WebSocket rechaza orígenes de otros sitios, y al cerrar sesión se cortan las conexiones en tiempo real abiertas.
- Token CSRF en cada `POST/PUT/PATCH/DELETE`, cookies `HttpOnly` y `SameSite=Strict`, límite de intentos de inicio de sesión.
- El panel corre como usuario no root, sin `privileged`.
- Un hostname que ya usa otro túnel (o el túnel del sistema) se rechaza; un registro DNS existente solo se sobrescribe si lo confirmas.

## API

Todas las respuestas son JSON (`{success:true, ...}` o `{success:false, error, code}`). Ver la lista completa en [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#api-todas-bajo-sesión-salvo-apihealth-las-respuestas-son-json).

## Desarrollo

Node no está instalado en el host; usa Docker:

```bash
# Pruebas
docker run --rm --user 1000:1000 -e HOME=/tmp -v "$PWD":/app -w /app node:22-bookworm-slim npm test
# Lint
docker run --rm --user 1000:1000 -e HOME=/tmp -v "$PWD":/app -w /app node:22-bookworm-slim npm run lint
```

Las pruebas usan dobles de Docker y de `cloudflared`: nunca tocan los túneles reales.

## Licencia

MIT
