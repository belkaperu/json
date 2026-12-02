# json — Agenda combinada (lector-agendas)

Este repositorio mantiene `agenda_combinada.json`, el archivo que consume la app (`app.apk`)
desde:

```
https://raw.githubusercontent.com/belkaperu/json/main/agenda_combinada.json
```

Un robot de GitHub Actions (`.github/workflows/actualizar_agenda.yml`) ejecuta `index.js`
cada 10 minutos, descarga la agenda del día desde `agenda18.com`, le inyecta canales extra
(Megadeportes, si responde) y sube el JSON actualizado.

Estructura del archivo (la app depende de ella, **no cambiar**):

```json
{ "data": [ { "id": 1, "attributes": { "diary_description": "...", "diary_hour": "19:00:00", "date_diary": "2026-11-25", "embeds": { "data": [] } } } ],
  "meta": { "pagination": { "page": 1, "pageSize": 21, "pageCount": 1, "total": 21 } } }
```

---

## Por qué la agenda dejó de actualizarse (25-nov-2026)

Síntomas: `agenda_combinada.json` se quedó con los 6 partidos del **24-nov**, mientras
`agenda18.com/agenda.json` ya publicaba 21 partidos del **25-nov**. El workflow salía en verde.

Causas encontradas (con el diagnóstico ejecutado desde un runner de GitHub):

1. **La fuente sólo publica el día en curso.** A las 11:20 UTC (última corrida) `agenda18.com`
   todavía no tenía los partidos de hoy: se publicaron recién a las **17:01 UTC**. Es decir, la
   agenda del 25-nov no existía cuando corrió el robot. Esto se repetía todos los días, y la
   agenda quedaba con la fecha de ayer durante horas.
2. **El robot corría 1 vez cada ~7 horas, no cada 15 minutos.** GitHub descarta/retrasa la gran
   mayoría de las ejecuciones del `cron: '*/15 * * * *'`: medido sobre las últimas 98 corridas,
   el intervalo real fue de 3,5 a 11,7 horas (mediana ≈ 7 h). Con esa frecuencia casi nunca
   caía en la ventana en la que la fuente ya tiene los partidos del día.
3. **Los fallos eran silenciosos.** `index.js` hacía `return` dentro de un `catch` y nunca
   marcaba error: si la descarga fallaba, el proceso terminaba con código 0 (el workflow salía
   "success") y el JSON viejo quedaba intacto. Además el paso de Git usaba
   `git pull --rebase origin main`, así que en cualquier rama que no fuera `main` habría hecho
   push de la agenda a `main` desde una rama de trabajo.
4. **`.github/workflows/main.yml` no era un workflow válido** (empezaba con un paso suelto,
   sin `name:`/`on:`/`jobs:`), así que aparecía siempre como ejecución fallida y no aportaba nada.

## Qué se corrigió

`index.js`

- Reintentos (3) con espera progresiva y protección contra respuestas cacheadas (`_=<timestamp>`).
- Lista de fuentes con respaldo: `config.js` (si responde) → `agenda.json?v=1.12` → `agenda.json`.
- Validación de la respuesta: debe ser JSON con array `data`; si llega HTML, vacío o un error
  HTTP, se reintenta y se pasa a la siguiente fuente.
- Si la fuente responde una agenda **vacía válida**, se escribe vacía (la app muestra "sin
  partidos") en lugar de dejar pegados los partidos del día anterior.
- Si la fuente falla del todo, se conserva el archivo anterior y el proceso termina con
  **código 1** (falla visible en Actions).
- Si la fuente devuelve una agenda **más vieja** que la guardada, no se sobreescribe.
- Se conserva exactamente la estructura `{ data, meta.pagination }` que consume la app.
- Megadeportes ya no puede romper el proceso y los canales duplicados no se vuelven a insertar.

`.github/workflows/actualizar_agenda.yml`

- `cron: '*/10 * * * *'` (más oportunidades reales de ejecución), `timeout-minutes: 10`,
  `concurrency` para no solapar corridas.
- `permissions: contents: write` explícito.
- Push con 3 reintentos y `HEAD:$RAMA_DESTINO` (nunca escribe en `main` desde una rama de trabajo).
- Se agregó `repository_dispatch` (tipo `actualizar-agenda`) para poder forzar la actualización
  desde un cron externo si GitHub sigue saltándose ejecuciones.
- Se eliminó `main.yml` (workflow inválido).

## Corrida en rojo del 2-dic-2026 (conflicto al subir el JSON)

Síntoma: la ejecución `545235f` terminó en **failure** con `run-scraper → Process completed with exit code 1`,
siempre en el paso "Subir el archivo JSON actualizado al repositorio", con este log repetido 3 veces:

```
CONFLICT (content): Merge conflict in agenda_combinada.json
error: could not apply <sha>... Agenda actualizada automáticamente
Push falló (intento N). Reintentando...
No se pudo subir la agenda tras 3 intentos.
```

Causa: el paso hacía `git pull --rebase origin main`. Cuando GitHub acumula corridas atrasadas del cron,
varias arrancan desde el **mismo commit viejo** (la corrida fallida salió con un base de casi 20 h antes);
la primera sube su JSON y las siguientes chocan con un **conflicto de contenido** en el mismo archivo.
Un JSON generado no se puede fusionar a mano, así que `--rebase` nunca podía ganar: fallaba siempre.

Qué se corrigió en `.github/workflows/actualizar_agenda.yml`:

- Se eliminó `git pull --rebase`. Ahora cada corrida hace `git fetch` + `git reset --mixed FETCH_HEAD`
  (mueve HEAD al último commit remoto **sin tocar el working tree**), recommitea el JSON recién
  generado y hace `git push` → siempre es fast-forward, sin conflictos. Reintenta hasta 5 veces.
- Se agregó una **protección anti-retroceso**: si el remoto ya tiene un `date_diary` más nuevo que el
  recién generado (típico de una corrida con base vieja), no se sobreescribe y el job sale en verde.
- `actions/checkout@v4 → v5` y `actions/setup-node@v4 → v5` (elimina el aviso de Node.js 20 deprecado;
  los runners ya los forzaban a Node 24).

Probado con una simulación local de los 4 casos: otra corrida subió el mismo día, remoto con fecha más
nueva, sin cambios locales, y push rechazado (reintento). Los 4 pasan.

## Canales extra del 2-dic-2026 (Megadeportes muerto → la18hd)

Síntoma: en cada corrida el log decía `⚠️ Canales extra no disponibles (getaddrinfo ENOTFOUND
megadeportesplus.su)`. La función nunca aportó nada: en las últimas **25 corridas, 0 canales** con la
etiqueta `Español/Alternativo`.

Diagnóstico:

- `megadeportesplus.su` ya **no existe en el DNS** (NXDOMAIN también consultando Cloudflare y Google,
  no es bloqueo del ISP). Los dominios vecinos están parkeados (`megadeportesplus.lat` responde con
  `router.parklogic.com`, `megadeportes.tv` con un interstitial "Redirecting…"). No hay reemplazo.
- Sus datos ya estaban duplicados: `agenda18.com/agenda.json` es un **espejo de la18hd** (mismos
  partidos, mismas horas, 1:1) y **ya trae un canal por partido** dentro de `embeds.data`, codificado
  en base64 en `/embed/eventos.html?r=...`. Por eso el paso viejo no añadía nada útil.

Qué se cambió en `index.js`:

- Se eliminó el scraper de Megadeportes (y la dependencia `cheerio`, que sólo servía para él).
- Los "canales extra" ahora **rellenan huecos** con la agenda pública y viva de la18hd
  (`https://la18hd.su/eventos/json/agenda123.json`, nombres en `https://la18hd.su/status.json`):
  si un partido llega **sin ningún canal**, se le añade el suyo. Si ya trae el mismo stream —aunque
  venga envuelto en base64— **no se duplica**: se decodifica el `?r=` y se comparan los slugs
  (`nba06`, `disney12`…).
- Si la fuente de canales extra falla, se conserva la agenda base y el job sale igual en verde.
- Variables nuevas (sólo para pruebas): `CANALES_EXTRA_URL`, `CANALES_NOMBRES_URL`.

Probado: (1) partido sin canales → recibe `NBA 06` / `Disney 12` con su idioma; (2) partido con el
mismo stream en base64 → no se duplica; (3) partido sin equivalente en la fuente → no se inventa nada;
(4) corrida real contra agenda18 + la18hd → mismo JSON, 0 duplicados.

## Forzar una actualización ahora

- Desde la web: **Actions → Actualizador de Agenda Automático → Run workflow**.
- Desde un cron externo (cron-job.org, etc.), cada 10 minutos:

```bash
curl -X POST https://api.github.com/repos/belkaperu/json/dispatches \
  -H "Authorization: Bearer <token_con_scope_repo>" \
  -H "Accept: application/vnd.github+json" \
  -d '{"event_type":"actualizar-agenda"}'
```

## Publicar un APK nuevo (y que muera la versión vieja)

1. Subir el APK nuevo encima de `app.apk` (Add file → Upload files). No hace falta tocar nada más.
2. El workflow **Publicar APK (sincronizar version_android)** lee el `versionCode` del APK y
   escribe ese número en `config_app.json → version_android` (y hace commit solo).
3. Cada app instalada compara su propio `versionCode` con ese número:
   - si es **menor**, avisa al abrir: *"Nueva Actualización Disponible"* (se puede posponer),
   - **24 h después** del primer aviso pasa a *"¡Actualización Obligatoria!"*: sin botón de
     cancelar ni opción de seguir usando la app hasta instalar la nueva.

Es decir: la versión vieja deja de funcionar como máximo a los ~3 días de subir el APK
(24 h de gracia + el momento en que el usuario abra la app y reciba el aviso).

Detalles que conviene saber:

- `version_android` es el **versionCode** (111, 112…), no el `versionName` (7.39.20).
- El workflow **nunca baja** el número: si subes un APK más viejo que el publicado, solo avisa.
  Para empujar una versión nueva, sube el `versionCode` en el `build.gradle` del proyecto y
  compila el APK otra vez.
- La firma tiene que ser la misma que la del APK anterior (misma keystore), o Android rechaza la
  instalación y el aviso obligatorio dejaría al usuario sin app. Los builds `debug` de este
  proyecto usan la keystore de debug del equipo, que es la que ya venía usando `app.apk`.
- Revertir: sube un APK con `versionCode` **mayor** al que quedó mal (no bajar el número).
- `_nota` en `config_app.json`: campo de documentación, la app lo ignora (Gson).

Repositorio de código de la app: `belkaperu/PelisLatino-Android-*-SOLO-CODIGO` (paquete
`dza.fut.paipo`). El `app.apk` anterior a esta publicación era otro paquete (`dza.folbol.BLABONGO`,
v7.0 de julio-2026) que **no** tiene verificación de versión; por eso no se le puede "matar" con
el config, simplemente se queda como app aparte.

## Nota sobre las cachés

La app descarga el JSON desde `raw.githubusercontent.com`, que cachea ~5 minutos. Si tras una
actualización la app sigue mostrando lo anterior, esperar unos minutos o abrir/cerrar la app.

## Pruebas locales

```bash
npm install
AGENDA_ARCHIVO=/tmp/salida.json \
AGENDA_URL=http://127.0.0.1:8099/agenda.json \
CONFIG_URL=http://127.0.0.1:8099/config.js \
CANALES_EXTRA_URL=http://127.0.0.1:8099/nada \
CANALES_NOMBRES_URL=http://127.0.0.1:8099/nada \
node index.js
```

Variables opcionales (sólo para pruebas): `AGENDA_URL`, `CONFIG_URL`, `CANALES_EXTRA_URL`,
`CANALES_NOMBRES_URL`, `AGENDA_ARCHIVO`. En producción no se define ninguna y se usan las URLs reales.
