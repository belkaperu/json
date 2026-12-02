import fetch from 'node-fetch';
import fs from 'fs';

/**
 * Scraper de la agenda combinada.
 *
 * Reglas de oro (para que la agenda NUNCA se quede con los partidos de ayer):
 *  1. La fuente sólo publica los partidos del día, así que si un fetch falla hay que reintentar,
 *     no quedarse con el archivo anterior.
 *  2. Si la fuente responde una agenda válida pero vacía, se escribe vacía (la app muestra
 *     "sin partidos") en lugar de dejar la fecha anterior pegada.
 *  3. Si la fuente falla del todo, se conserva el archivo anterior pero el proceso termina con
 *     código de error para que GitHub Actions lo marque en rojo.
 *  4. Si la agenda nueva es MÁS VIEJA que la última guardada, no se sobreescribe.
 */

const ARCHIVO_SALIDA = process.env.AGENDA_ARCHIVO || 'agenda_combinada.json';

// Fuentes de la agenda base, en orden de preferencia.
// (AGENDA_URL_PERMITIDA permite apuntar a otra URL para pruebas locales.)
const CONFIG_URL = process.env.CONFIG_URL || 'https://futbollibrestream.pe/js//config.js?v=1.12';
const FUENTES_AGENDA = process.env.AGENDA_URL
  ? [process.env.AGENDA_URL]
  : ['https://agenda18.com/agenda.json?v=1.12', 'https://agenda18.com/agenda.json'];

// Canales extra (opcional). La fuente anterior (megadeportesplus.su) desapareció del DNS
// (NXDOMAIN), así que ahora se usa la agenda pública de la18hd —la misma familia que publica
// la agenda base— para COMPLETAR los partidos que lleguen sin ningún canal. Nunca duplica:
// antes de añadir se compara el stream que ya traen los embeds. Se ignora si el sitio no responde.
const FUENTES_CANALES_EXTRA = process.env.CANALES_EXTRA_URL
  ? [process.env.CANALES_EXTRA_URL]
  : ['https://la18hd.su/eventos/json/agenda123.json'];
const URL_NOMBRES_CANALES = process.env.CANALES_NOMBRES_URL || 'https://la18hd.su/status.json';

const TIMEOUT_MS = 20000;
const REINTENTOS = 3;

const HEADERS_BROWSER = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1'
};

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Utilidades de red
// ---------------------------------------------------------------------------

async function fetchConTimeout(url, options = {}, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pide un JSON con reintentos y espera progresiva.
 * Devuelve { ok, json, url, error }.
 */
async function pedirJson(url, { reintentos = REINTENTOS, validador = () => true } = {}) {
  let ultimoError = null;

  for (let intento = 1; intento <= reintentos; intento++) {
    try {
      // Cache-buster: el CDN de la fuente cachea fuerte y si no, devuelve lo de ayer.
      const separador = url.includes('?') ? '&' : '?';
      const urlFinal = `${url}${separador}_=${Date.now()}`;
      const respuesta = await fetchConTimeout(urlFinal, {
        headers: { ...HEADERS_BROWSER, Accept: 'application/json,text/plain,*/*' }
      });

      if (!respuesta.ok) {
        throw new Error(`HTTP ${respuesta.status} ${respuesta.statusText || ''}`.trim());
      }

      const texto = await respuesta.text();
      if (!texto || texto.trim().length === 0) {
        throw new Error('respuesta vacía');
      }

      let json;
      try {
        json = JSON.parse(texto);
      } catch (e) {
        throw new Error(`respuesta no es JSON (${texto.slice(0, 80).replace(/\s+/g, ' ')})`);
      }

      if (!validador(json)) {
        throw new Error('JSON con estructura inesperada');
      }

      return { ok: true, json, url };
    } catch (error) {
      ultimoError = error.name === 'AbortError' ? new Error(`timeout de ${TIMEOUT_MS} ms`) : error;
      if (intento < reintentos) {
        const pausa = 2000 * intento;
        console.warn(
          `   ↻ Intento ${intento}/${reintentos} falló en ${url} (${ultimoError.message}). Reintentando en ${pausa / 1000}s...`
        );
        await esperar(pausa);
      }
    }
  }

  return { ok: false, error: ultimoError, url };
}

// ---------------------------------------------------------------------------
// Utilidades de texto / similitud
// ---------------------------------------------------------------------------

function normalizarTexto(texto) {
  if (!texto) return '';
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function calcularSimilitud(str1, str2) {
  const s1 = normalizarTexto(str1);
  const s2 = normalizarTexto(str2);

  if (s1 === s2) return 1.0;
  if (s1.length < 2 || s2.length < 2) return 0.0;

  const obtenerBigramas = (str) => {
    const bigramas = new Set();
    for (let i = 0; i < str.length - 1; i++) {
      bigramas.add(str.substring(i, i + 2));
    }
    return bigramas;
  };

  const bigramas1 = obtenerBigramas(s1);
  const bigramas2 = obtenerBigramas(s2);

  let interseccion = 0;
  for (const bigrama of bigramas1) {
    if (bigramas2.has(bigrama)) interseccion++;
  }

  return (2.0 * interseccion) / (bigramas1.size + bigramas2.size);
}

// ---------------------------------------------------------------------------
// Agenda base
// ---------------------------------------------------------------------------

const esAgendaValida = (json) => !!json && Array.isArray(json.data);

async function obtenerAgendaUrlDesdeConfig() {
  try {
    const respuesta = await fetchConTimeout(CONFIG_URL, { headers: HEADERS_BROWSER }, 8000);
    if (!respuesta.ok) return null;
    const texto = await respuesta.text();
    const match = texto.match(/export\s+const\s+AGENDA_URL\s*=\s*["']([^"']+)["']/);
    return match && match[1] ? match[1] : null;
  } catch {
    return null;
  }
}

async function descargarAgendaBase() {
  const urls = [];

  const urlConfig = await obtenerAgendaUrlDesdeConfig();
  if (urlConfig) {
    urls.push(urlConfig);
    console.log(`🔗 URL de agenda detectada en config.js: ${urlConfig}`);
  } else {
    console.log('ℹ️ config.js no disponible; se usan las fuentes directas.');
  }

  for (const url of FUENTES_AGENDA) {
    if (!urls.includes(url)) urls.push(url);
  }

  for (const url of urls) {
    console.log(`📥 Descargando agenda base: ${url}`);
    const resultado = await pedirJson(url, { validador: esAgendaValida });
    if (resultado.ok) {
      console.log(`✅ Agenda base obtenida (${resultado.json.data.length} partidos): ${url}`);
      return { ...resultado, urlsIntentadas: urls };
    }
    console.warn(`   ✖ ${url} → ${resultado.error?.message || 'error desconocido'}`);
  }

  return { ok: false, error: new Error('ninguna fuente de agenda respondió'), urlsIntentadas: urls };
}

// ---------------------------------------------------------------------------
// Canales extra (la18hd)
// ---------------------------------------------------------------------------

/** Slug del stream: «nba06» en 「…?stream=nba06」; si es de otra web, el último archivo. */
function slugDeEnlace(enlace) {
  const url = String(enlace || '');
  const porQuery = /[?&]stream=([^&#]+)/.exec(url);
  if (porQuery) {
    try {
      return decodeURIComponent(porQuery[1]).toLowerCase();
    } catch {
      return porQuery[1].toLowerCase();
    }
  }
  const porArchivo = /([a-z0-9_-]+)\.(?:html?|php)(?:[?#].*)?$/i.exec(url);
  return porArchivo ? porArchivo[1].toLowerCase() : '';
}

/** Siglas que deben quedar en mayúsculas al construir un nombre de canal. */
const SIGLAS_CANAL = new Set([
  'nba', 'nhl', 'mlb', 'nfl', 'ncaa', 'ufc', 'wwe', 'espn', 'fox', 'tnt', 'tbs', 'abc', 'cbs', 'nbc',
  'dsports', 'dazn', 'bein', 'tyc', 'tvc', 'rcn', 'caracol', 'afc', 'nfc', 'f1', 'motogp'
]);

/** «disney12» → «Disney 12», «nba06» → «NBA 06» (para cuando el nombre no está en status.json). */
function nombreBonito(slug) {
  return String(slug)
    .replace(/_/g, ' ')
    .replace(/([a-z])(\d+)$/i, '$1 $2')
    .split(' ')
    .filter(Boolean)
    .map((parte) =>
      SIGLAS_CANAL.has(parte.toLowerCase())
        ? parte.toUpperCase()
        : parte.charAt(0).toUpperCase() + parte.slice(1).toLowerCase()
    )
    .join(' ');
}

/**
 * Streams que ya traen los embeds de la agenda base. Los de agenda18 vienen envueltos en
 * 「/embed/eventos.html?r=<base64>」, así que hay que decodificar el parámetro para ver el
 * stream real y no duplicar el mismo canal.
 */
function slugsYaPresentes(embeds) {
  const slugs = new Set();

  for (const embed of embeds || []) {
    const iframe = embed?.attributes?.embed_iframe || '';
    const candidatos = [iframe];

    const envuelto = /[?&]r=([^&#]+)/.exec(iframe);
    if (envuelto) {
      try {
        candidatos.push(Buffer.from(decodeURIComponent(envuelto[1]), 'base64').toString('utf-8'));
      } catch {
        // base64 inválido: se sigue con la URL tal cual
      }
    }

    for (const candidato of candidatos) {
      const slug = slugDeEnlace(candidato);
      if (slug) slugs.add(slug);
    }
  }

  return slugs;
}

/** Mapa slug → nombre de canal publicado en status.json ({} si no responde). */
async function cargarNombresCanales() {
  try {
    const respuesta = await fetchConTimeout(
      URL_NOMBRES_CANALES,
      { headers: { ...HEADERS_BROWSER, Accept: 'application/json,*/*' } },
      10000
    );
    if (!respuesta.ok) return {};

    const datos = await respuesta.json();
    const nombres = {};

    for (const pais of Object.keys(datos || {})) {
      const canales = Array.isArray(datos[pais]) ? datos[pais] : [];
      for (const canal of canales) {
        const slug = slugDeEnlace(canal?.Link);
        if (slug && canal?.Canal) nombres[slug] = canal.Canal;
      }
    }

    return nombres;
  } catch {
    return {};
  }
}

/** Agenda de canales extra (array de eventos) de la primera fuente que responda. */
async function cargarAgendaCanalesExtra() {
  for (const url of FUENTES_CANALES_EXTRA) {
    const resultado = await pedirJson(url, { reintentos: 1, validador: (json) => Array.isArray(json) });
    if (resultado.ok) {
      console.log(`✅ Canales extra: ${resultado.json.length} eventos desde ${url}`);
      return resultado.json;
    }
    console.warn(`   ✖ Canales extra no disponibles en ${url} → ${resultado.error?.message || 'error'}`);
  }

  return null;
}

/**
 * Completa con un canal los partidos que lleguen SIN ningún embed. No duplica: si el stream
 * ya está en el partido, se salta. Si algo falla, se conserva la agenda base tal cual.
 */
async function completarCanalesFaltantes(partidos) {
  try {
    console.log('🔎 Buscando canales extra...');
    const eventos = await cargarAgendaCanalesExtra();

    if (!eventos || eventos.length === 0) {
      console.log('ℹ️ Sin canales extra: se conserva lo que trae la agenda base.');
      return 0;
    }

    const nombres = await cargarNombresCanales();
    let agregados = 0;

    for (const partido of partidos) {
      const atributos = partido?.attributes;
      if (!atributos?.diary_description) continue;
      if (!atributos.embeds || !Array.isArray(atributos.embeds.data)) atributos.embeds = { data: [] };

      const yaPresentes = slugsYaPresentes(atributos.embeds.data);

      let mejorEvento = null;
      let mejorScore = 0.6;

      for (const evento of eventos) {
        if (!evento?.link || !evento?.title) continue;
        // Si ambos traen fecha, deben coincidir: evita enganchar el partido de otro día.
        if (evento.date && atributos.date_diary && evento.date !== atributos.date_diary) continue;

        const score = calcularSimilitud(evento.title, atributos.diary_description);
        if (score > mejorScore) {
          mejorScore = score;
          mejorEvento = evento;
        }
      }

      if (!mejorEvento) continue;

      const slug = slugDeEnlace(mejorEvento.link);
      if (!slug || yaPresentes.has(slug)) continue;

      const nombreCanal = nombres[slug] || nombreBonito(slug);
      atributos.embeds.data.push({
        id: Date.now() % 100000 + Math.floor(Math.random() * 1000),
        attributes: {
          embed_name: nombreCanal,
          idioma: mejorEvento.language || 'Español/Alternativo',
          embed_iframe: mejorEvento.link
        }
      });

      agregados++;
      console.log(
        `🎯 [${(mejorScore * 100).toFixed(0)}%] "${nombreCanal}" añadido a "${atributos.diary_description}"`
      );
    }

    return agregados;
  } catch (error) {
    console.warn(`⚠️ Canales extra no disponibles (${error.message}). Se continúa con la agenda base.`);
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Frescura del archivo
// ---------------------------------------------------------------------------

function leerAgendaAnterior() {
  try {
    if (!fs.existsSync(ARCHIVO_SALIDA)) return null;
    const anterior = JSON.parse(fs.readFileSync(ARCHIVO_SALIDA, 'utf-8'));
    if (!esAgendaValida(anterior)) return null;
    return anterior;
  } catch {
    return null;
  }
}

function fechaMaxima(agenda) {
  const fechas = (agenda?.data || [])
    .map((p) => p?.attributes?.date_diary)
    .filter((f) => typeof f === 'string' && f.length >= 10)
    .sort();
  return fechas.length ? fechas[fechas.length - 1] : null;
}

function resumen(agenda) {
  const porFecha = {};
  for (const partido of agenda?.data || []) {
    const fecha = partido?.attributes?.date_diary || 'sin fecha';
    porFecha[fecha] = (porFecha[fecha] || 0) + 1;
  }
  return Object.entries(porFecha)
    .map(([fecha, cantidad]) => `${fecha}: ${cantidad}`)
    .join(' | ');
}

// ---------------------------------------------------------------------------
// Proceso principal
// ---------------------------------------------------------------------------

async function combinarAgendas() {
  console.log(`🚀 Iniciando sincronización — ${new Date().toISOString()}`);

  const base = await descargarAgendaBase();

  if (!base.ok) {
    const anterior = leerAgendaAnterior();
    console.error(`❌ No se pudo actualizar la agenda: ${base.error?.message || 'error desconocido'}`);
    console.error(`   Fuentes intentadas: ${(base.urlsIntentadas || []).join(', ')}`);
    if (anterior) {
      console.error(`   ⚠️ Se conserva el archivo anterior (${resumen(anterior)}).`);
    }
    process.exitCode = 1;
    return null;
  }

  const agenda = base.json;
  const anterior = leerAgendaAnterior();
  const fechaNueva = fechaMaxima(agenda);
  const fechaAnterior = fechaMaxima(anterior);

  // Protección contra retrocesos: nunca pisar una agenda más nueva con una más vieja.
  if (fechaNueva && fechaAnterior && fechaNueva < fechaAnterior && agenda.data.length > 0) {
    console.warn(
      `⚠️ La fuente devolvió una agenda más vieja (${fechaNueva}) que la guardada (${fechaAnterior}). No se sobreescribe.`
    );
    process.exitCode = 1;
    return anterior;
  }

  agenda.data = agenda.data.filter((p) => p && p.attributes && p.attributes.diary_description);

  console.log(`📅 Partidos recibidos: ${agenda.data.length} → ${resumen(agenda)}`);

  if (agenda.data.length > 0) {
    const canales = await completarCanalesFaltantes(agenda.data);
    console.log(`🎉 Se añadieron ${canales} canales extra.`);
  } else {
    // Agenda legítimamente vacía (la fuente sólo publica el día en curso).
    // Se escribe vacía para no seguir mostrando los partidos de ayer.
    console.log('ℹ️ La fuente no tiene partidos publicados en este momento. Se escribe agenda vacía.');
  }

  // Se mantiene EXACTAMENTE la estructura que consume la app: { data: [...], meta: { pagination: {...} } }
  const salida = { ...agenda, data: agenda.data };
  if (salida.meta && typeof salida.meta === 'object') {
    salida.meta = { ...salida.meta };
    salida.meta.pagination = {
      ...(salida.meta.pagination || {}),
      page: 1,
      pageSize: agenda.data.length,
      pageCount: agenda.data.length > 0 ? 1 : 0,
      total: agenda.data.length
    };
  }

  fs.writeFileSync(ARCHIVO_SALIDA, JSON.stringify(salida, null, 2), 'utf-8');
  console.log(`✅ agenda_combinada.json escrito (${agenda.data.length} partidos, fecha ${fechaNueva || 'sin fecha'}).`);
  return salida;
}

combinarAgendas().catch((error) => {
  console.error('❌ Error crítico en el motor de combinación:', error);
  process.exitCode = 1;
});
