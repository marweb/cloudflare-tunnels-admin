# Despliegue con Docker y Dokploy (v2)

La v2 del panel corre como un contenedor **sin privilegios** (usuario `node`, uid 1000, sin `privileged`, sin systemd y sin sudo). Cada túnel corre en **su propio contenedor** `cloudflare/cloudflared` llamado `cftunnel-<nombre>`, con la política de reinicio `unless-stopped`. Docker levanta esos contenedores al arrancar el servidor **aunque el panel esté caído**: el auto-arranque ya no depende del panel ni de systemd.

## Lista de comprobación antes de desplegar

1. **Regenera `SESSION_SECRET`.** En producción el panel exige al menos 32 caracteres y **no arranca** si no los tiene (se queda reiniciándose). Genera uno nuevo con:
   ```bash
   openssl rand -hex 32
   ```
   y pégalo en Dokploy > Environment. No se relaja esta validación.
2. **Revisa `ADMIN_USERNAME` y `ADMIN_PASSWORD`** (o `ADMIN_PASSWORD_HASH`). No pueden ser los valores de ejemplo.
3. **`DOCKER_GID`** debe ser el GID del grupo `docker` del host (`getent group docker`, normalmente `984`). Sin él, el panel no puede usar `/var/run/docker.sock`.
4. **Despliega en el MISMO proyecto de Dokploy que la versión anterior.** Actualiza el proyecto existente y cambia su rama; no crees un proyecto nuevo. El volumen de credenciales se llama `<proyecto>_cloudflared_credentials`: un proyecto nuevo crea un volumen **vacío** (sin `cert.pem`), los túneles nuevos recibirían ese volumen vacío y además chocaría el `container_name` con el panel actual.
   - Para confirmar qué volumen usa hoy el panel:
     ```bash
     docker inspect cloudflare-tunnel-admin \
       --format '{{range .Mounts}}{{if eq .Destination "/home/appuser/.cloudflared"}}{{.Name}}{{end}}{{end}}'
     ```
   - Opcional: fija ese nombre en `CREDENTIALS_VOLUME` (Dokploy > Environment) para no depender de la autodetección.
   - Si al arrancar el log dice `No hay cert.pem en /home/appuser/.cloudflared`, el panel tiene un volumen equivocado o vacío.
5. **No uses `privileged`** ni montes `/etc/systemd/system` ni `/var/log`: la v2 no los necesita.

## Variables de entorno

| Variable | Valor por defecto | Notas |
|---|---|---|
| `NODE_ENV` | `production` | |
| `PORT` | `3033` | |
| `HOST` | `0.0.0.0` | |
| `ADMIN_USERNAME` | — | obligatorio |
| `ADMIN_PASSWORD` o `ADMIN_PASSWORD_HASH` | — | uno obligatorio; el hash es bcrypt (en compose/Dokploy escribe cada `$` como `$$`) |
| `SESSION_SECRET` | — | obligatorio, **mínimo 32 caracteres** (`openssl rand -hex 32`) |
| `COOKIE_SECURE` | `auto` | `auto` = cookie Secure si la petición llega por HTTPS |
| `TRUST_PROXY` | `loopback` | valor de `trust proxy` de Express |
| `ALLOWED_ORIGINS` | (vacío) | orígenes extra (`https://host[:puerto]`, separados por comas) que pueden abrir el WebSocket; el mismo host siempre está permitido |
| `CONFIG_DIR` | `/etc/cloudflared` | YAML de cada túnel |
| `CREDENTIALS_DIR` | `/home/appuser/.cloudflared` | `cert.pem` y `<uuid>.json` dentro del panel |
| `CREDENTIALS_VOLUME` | (autodetectado) | volumen Docker con las credenciales; vacío = se toma del contenedor `PANEL_CONTAINER_NAME` |
| `PANEL_CONTAINER_NAME` | `cloudflare-tunnel-admin` | `container_name` del compose; no lo cambies |
| `CLOUDFLARED_IMAGE` | `cloudflare/cloudflared:2026.11.2` | imagen de los contenedores de túnel |
| `CLOUDFLARED_BIN` | `cloudflared` | |
| `TUNNEL_UID` | `1000:1000` | usuario de los contenedores de túnel |
| `SYSTEM_CONFIG` | `config.yml` | túnel del sistema (`cloudflared.service` del host): solo lectura |
| `DOCKER_GID` | `984` | GID del grupo `docker` del host (lo usa el compose) |
| `LOG_LEVEL` | `info` | |

Consulta `.env.example` para una plantilla comentada.

## Pasos en Dokploy

1. Abre el proyecto existente del panel (el mismo que usa hoy el contenedor `cloudflare-tunnel-admin`).
2. En **General**, cambia la rama a la de la v2.
3. En **Environment**, revisa la lista de comprobación de arriba (sobre todo `SESSION_SECRET` y `DOCKER_GID`).
4. Pulsa **Deploy**. Dokploy usa `docker-compose.yml`:
   - `network_mode: host` (el panel y los túneles llegan a `localhost:PUERTO`)
   - `group_add: ["${DOCKER_GID:-984}"]`
   - montajes: `/var/run/docker.sock`, `/etc/cloudflared:/etc/cloudflared` y el volumen `cloudflared_credentials` en `/home/appuser/.cloudflared`
   - `restart: unless-stopped`, así que el panel también arranca con el servidor
5. Comprueba que el panel responde: `curl -fsS http://localhost:3033/api/health` debe devolver `{"ok":true}`.

## Qué hace el panel con los túneles que ya existen

Al arrancar, el reconciliador:

- **Adopta** los contenedores `cftunnel-*` existentes con la etiqueta `cf-tunnels-admin.managed=true`, **sin recrearlos ni reiniciarlos**.
- Si un YAML de `CONFIG_DIR` estaba marcado como habilitado en el antiguo `tunnel-state.json` y no tiene contenedor, crea su contenedor con auto-arranque activado y lo inicia.
- Nunca borra ni detiene nada, y registra en el log lo que hizo.

El túnel del sistema (`config.yml`, servicio `cloudflared` del host) se muestra en solo lectura y nunca se gestiona. Sus hostnames, y los de cualquier otro túnel, no se pueden asignar a un túnel nuevo: el panel responde `El hostname X ya lo usa ...`.

## Auto-arranque tras reiniciar el servidor

- **Auto-arranque activado** = política `unless-stopped`; **desactivado** = política `no`. Cambiarlo no recrea el contenedor.
- Importante: con `unless-stopped`, un túnel que **detuviste a mano** desde el panel no arranca al reiniciar el servidor hasta que lo vuelvas a iniciar. El panel lo indica en la tarjeta con "Detenido manualmente".

Para verificarlo después de un reinicio:

```bash
# Política de reinicio de cada túnel (unless-stopped = auto-arranque activado)
docker ps -a --filter label=cf-tunnels-admin.managed=true \
  --format '{{.Names}}' | xargs -r docker inspect -f '{{.Name}} {{.HostConfig.RestartPolicy.Name}} {{.State.Status}}'

# Estado del panel
docker inspect -f '{{.HostConfig.RestartPolicy.Name}} {{.State.Status}}' cloudflare-tunnel-admin
```

Una prueba completa es `sudo reboot` y, al volver, repetir los comandos: los túneles con `unless-stopped` deben estar `running` aunque el panel tarde en arrancar.

## Rutas DNS

- Al crear un túnel o añadir hostnames, el panel crea las rutas DNS con `cloudflared tunnel route dns`.
- Si ya existe un registro DNS para ese hostname que apunta a otro sitio, **no se sobrescribe**: la interfaz pide confirmación antes de reemplazarlo.
- Al quitar hostnames o eliminar un túnel, los registros DNS **no se borran** (el CLI no lo permite): el panel muestra la lista de registros que debes borrar a mano en Cloudflare.

## Imagen

- Multi-stage `node:22-bookworm-slim` con `npm ci --omit=dev`.
- Copia el binario `cloudflared` y el **paquete de certificados raíz** (`/etc/ssl/certs/ca-certificates.crt`) desde `cloudflare/cloudflared:2026.11.2`. Sin ese paquete, todas las llamadas de `cloudflared` a la API fallan con `x509: certificate signed by unknown authority`.
- `HEALTHCHECK` contra `/api/health`.

Para construirla localmente:

```bash
docker build -t cf-tunnels-admin:local .
docker run --rm --entrypoint cloudflared cf-tunnels-admin:local --version
docker image rm cf-tunnels-admin:local
```

## Problemas comunes

| Síntoma | Causa y solución |
|---|---|
| El panel se reinicia en bucle y el log dice `SESSION_SECRET debe tener al menos 32 caracteres` | Regenera `SESSION_SECRET` con `openssl rand -hex 32` |
| `dockerOk: false` en `/api/system` | `DOCKER_GID` no coincide con el grupo `docker` del host, o falta el montaje del socket |
| `No hay cert.pem ...` al arrancar | Volumen de credenciales vacío o equivocado: despliega en el proyecto original o define `CREDENTIALS_VOLUME` |
| `No se encontró el volumen de credenciales` al crear un túnel | Define `CREDENTIALS_VOLUME` o mantén `container_name: cloudflare-tunnel-admin` |
| Un túnel no volvió tras reiniciar | Revisa su política (comando de arriba); si fue detenido a mano, inícialo una vez |

## Copias de seguridad

```bash
# YAML de los túneles
sudo tar czf cloudflared-config-$(date +%F).tgz /etc/cloudflared
# Credenciales (cert.pem y <uuid>.json) del volumen
docker run --rm -v <volumen_de_credenciales>:/data:ro -v "$PWD":/backup busybox \
  tar czf /backup/cloudflared-credentials-$(date +%F).tgz -C /data .
```

Guarda estas copias fuera del repositorio: contienen secretos.
