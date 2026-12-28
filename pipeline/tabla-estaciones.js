/**
 * pipeline/tabla-estaciones.js
 * ─────────────────────────────────────────────────────────────────────────────
 * "Cuadro de mando por estación" del informe CONSOLIDADO (modelo `consolidado`).
 *
 * Módulo dual: lo usa el pipeline de GitHub Actions (require) y el panel del
 * navegador (window.TablaEstaciones). No declara variables globales fuera de la IIFE.
 *
 * ENTRADA — sesiones normalizadas (una por fila del Excel que tenga fecha):
 *   { loc, city, evse, evseName, rawType, kwh, ingreso, uid, dateStr }
 *
 * REGLAS — copia fiel de cien-analytics-consolidado.html (occupancyOf,
 * aggregateLocations, detectType, dayDiff, extractPowerKw):
 *   potencia    = extractPowerKw(EVSE NAME)
 *   capacidad   = potencia × 15 h × días activos del cargador
 *   ocupación   = Σ kWh de cargadores CON potencia ÷ Σ capacidad × 100, tope 100
 *   usuarios    = únicos por uid
 *   Consolidado = suma de las filas; ocupación global con cargadores deduplicados
 *
 * LÍMITE DE EMAILJS: las variables de la plantilla no pueden superar 50 KB.
 * Por eso el HTML de las tablas NO lleva estilos en cada celda: usa clases
 * (`t`, `l`, `cons`, `o1`…`o4`, `bac`, `bdc`, `sm`) definidas UNA vez en
 * emailjs/template-consolidado.html. Cualquier cambio de clase debe hacerse en
 * las dos partes a la vez.
 *
 * SALIDA:
 *   construirTablas(sesiones, ultimoDia) → { ultimo_dia, mes_clave, dia, mes }
 *   tabla(sesiones)                      → { vacia, filas[], consolidado }
 *   correoConsolidado(tablas)            → { tabla_dia_label, tabla_dia_html,
 *                                            tabla_mes_label, tabla_mes_html }
 * ─────────────────────────────────────────────────────────────────────────────
 */
(function () {
  'use strict';

  /* Jornada de operación. Debe coincidir con OCC_HOURS del dashboard. */
  var HORAS = 15;

  var MESES_CORTO = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
  var MESES_LARGO = ['enero','febrero','marzo','abril','mayo','junio','julio',
                     'agosto','septiembre','octubre','noviembre','diciembre'];

  /* ─── Copias literales de las funciones del dashboard ───────────────────── */

  function extractPowerKw(name) {
    if (!name) return null;
    var s = String(name).trim();
    var m1 = s.match(/(\d+(?:[.,]\d+)?)\s*[kK][wW]/);
    if (m1) return parseFloat(m1[1].replace(',', '.'));
    var m2 = s.match(/(?:DC|AC)[\s-](\d+(?:[.,]\d+)?)/i);
    if (m2) return parseFloat(m2[1].replace(',', '.'));
    var m3 = s.match(/-(\d+(?:[.,]\d+)?)$/);
    if (m3) { var v = parseFloat(m3[1].replace(',', '.')); if (v >= 1 && v <= 400) return v; }
    return null;
  }

  function dayDiff(minDate, maxDate) {
    if (!minDate || !maxDate) return 1;
    var a = new Date(minDate + 'T00:00:00'), b = new Date(maxDate + 'T00:00:00');
    return Math.max(1, Math.round((b - a) / 86400000) + 1);
  }

  function detectType(evseName, rawType, power) {
    var t = String(rawType || '').toUpperCase();
    if (/(^|[^A-Z])DC([^A-Z]|$)/.test(t)) return 'DC';
    if (/(^|[^A-Z])AC([^A-Z]|$)/.test(t)) return 'AC';
    var n = String(evseName || '');
    if (/(^|[^A-Z])DC([^A-Z]|$)/i.test(n) || /corriente\s*directa/i.test(n)) return 'DC';
    if (/(^|[^A-Z])AC([^A-Z]|$)/i.test(n) || /corriente\s*alterna/i.test(n)) return 'AC';
    if (power && power >= 43) return 'DC';
    return 'AC';
  }

  function chargerKey(s) {
    return String((s && (s.evse || s.evseName)) || 'sin-evse').trim();
  }

  /* Cargador físico: conectores de un mismo equipo = un cargador (igual que el dashboard). */
  function claveCargadorFisico(s) {
    var base = String((s && s.evseName) || '').trim();
    var k = base
      .replace(/\b(conector|connector|conn|pistola|gun)\s*[-#:.]?\s*\d+\b/gi, '')
      .replace(/\b(ccs[12]?|chademo|gb\/?t|tipo\s*[12]|type\s*[12]|j1772|nacs)\b/gi, '')
      .replace(/\s{2,}/g, ' ').replace(/[\s\-_\/]+$/, '').replace(/\s+[CP]\d{1,2}$/i, '').trim();
    return (k && k !== base) ? 'EQUIPO|' + k : null;
  }

  /* ─── Cálculos ──────────────────────────────────────────────────────────── */

  /* Agrupa las sesiones por cargador. Igual que occupancyOf() del dashboard. */
  function cargadoresDe(filas) {
    var m = new Map();
    filas.forEach(function (s) {
      var k = claveCargadorFisico(s) || chargerKey(s);
      var c = m.get(k);
      if (!c) {
        var pw = extractPowerKw(s.evseName);
        c = { key: k, power: pw, ctype: detectType(s.evseName, s.rawType, pw),
              kwh: 0, first: null, last: null };
        m.set(k, c);
      }
      c.kwh += Number(s.kwh) || 0;
      var pwFila = extractPowerKw(s.evseName);
      if (pwFila && pwFila > (c.power || 0)) c.power = pwFila;   // máximo del equipo, no suma
      if (s.dateStr) {
        if (!c.first || s.dateStr < c.first) c.first = s.dateStr;
        if (!c.last  || s.dateStr > c.last)  c.last  = s.dateStr;
      }
    });
    return Array.from(m.values());
  }

  /* Ocupación de un conjunto de cargadores (sin redondear). null si nadie tiene potencia. */
  function ocupacionDe(cargadores) {
    var cap = 0, entregado = 0, hayPotencia = false;
    cargadores.forEach(function (c) {
      if (!c.power) return;               // sin potencia → fuera de numerador y denominador
      cap       += c.power * HORAS * dayDiff(c.first, c.last);
      entregado += c.kwh;
      hayPotencia = true;
    });
    if (!hayPotencia || !(cap > 0)) return null;
    return Math.min(100, entregado / cap * 100);
  }

  function suma(lista, fn) {
    return lista.reduce(function (s, x) { return s + (Number(fn(x)) || 0); }, 0);
  }

  /**
   * Tabla por estación para un conjunto de sesiones (ya filtrado por día o mes).
   * @returns {{vacia:boolean, filas:Array, consolidado:object|null}}
   */
  function tabla(sesiones) {
    var filas = (Array.isArray(sesiones) ? sesiones : []).filter(Boolean);
    if (!filas.length) return { vacia: true, filas: [], consolidado: null };

    // Agrupar por locación (LOCATION)
    var porLoc = new Map();
    filas.forEach(function (s) {
      var loc = s.loc || 'Sin locación';
      var g = porLoc.get(loc);
      if (!g) { g = { loc: loc, ciudad: s.city || 'Sin ciudad', filas: [] }; porLoc.set(loc, g); }
      g.filas.push(s);
    });

    var out = [];
    porLoc.forEach(function (g) {
      var cargs   = cargadoresDe(g.filas);
      var fechas  = g.filas.map(function (f) { return f.dateStr; }).filter(Boolean).sort();
      var desde   = fechas.length ? fechas[0] : null;
      var hasta   = fechas.length ? fechas[fechas.length - 1] : null;
      out.push({
        locacion:  g.loc,
        ciudad:    g.ciudad,
        puntos:    cargs.length,
        ac:        cargs.filter(function (c) { return c.ctype === 'AC'; }).length,
        dc:        cargs.filter(function (c) { return c.ctype === 'DC'; }).length,
        dias:      dayDiff(desde, hasta),
        desde:     desde,
        sesiones:  g.filas.length,
        kwh:       suma(g.filas, function (f) { return f.kwh; }),
        ocupacion: ocupacionDe(cargs),
        usuarios:  new Set(g.filas.map(function (f) { return f.uid; })).size,
        ingresos:  suma(g.filas, function (f) { return f.ingreso; })
      });
    });

    out.sort(function (a, b) { return b.ingresos - a.ingresos; });

    var consolidado = {
      locacion:  'Consolidado',
      ciudad:    out.length + (out.length === 1 ? ' locación' : ' locaciones'),
      puntos:    suma(out, function (f) { return f.puntos; }),
      ac:        suma(out, function (f) { return f.ac; }),
      dc:        suma(out, function (f) { return f.dc; }),
      dias:      null,
      desde:     null,
      sesiones:  filas.length,
      kwh:       suma(filas, function (f) { return f.kwh; }),
      ocupacion: ocupacionDe(cargadoresDe(filas)),   // cargadores deduplicados, como el dashboard
      usuarios:  new Set(filas.map(function (f) { return f.uid; })).size,
      ingresos:  suma(filas, function (f) { return f.ingreso; })
    };

    return { vacia: false, filas: out, consolidado: consolidado };
  }

  /**
   * Construye las dos tablas del correo a partir de TODAS las sesiones del Excel.
   * · dia: solo las filas del último día registrado.
   * · mes: todas las filas del mes de ese último día (mes en curso).
   */
  function construirTablas(sesiones, ultimoDia) {
    var lista = Array.isArray(sesiones) ? sesiones : [];
    if (!ultimoDia || !/^\d{4}-\d{2}-\d{2}$/.test(ultimoDia)) {
      return { ultimo_dia: null, mes_clave: null, dia: tabla([]), mes: tabla([]) };
    }
    var mesClave = ultimoDia.slice(0, 7);
    return {
      ultimo_dia: ultimoDia,
      mes_clave:  mesClave,
      dia: tabla(lista.filter(function (s) { return s && s.dateStr === ultimoDia; })),
      mes: tabla(lista.filter(function (s) { return s && s.dateStr && s.dateStr.slice(0, 7) === mesClave; }))
    };
  }

  /* ─── Formato y HTML de correo ──────────────────────────────────────────── */

  function fmtEs(n, dec) {
    return Number(n).toLocaleString('es-CO', {
      minimumFractionDigits: dec || 0, maximumFractionDigits: dec || 0
    });
  }

  function fmtDiaCorto(iso) {
    if (!iso) return '—';
    var p = iso.split('-');
    return parseInt(p[2], 10) + ' ' + MESES_CORTO[parseInt(p[1], 10) - 1];
  }

  function fmtDiaLargo(iso) {
    var p = iso.split('-');
    return parseInt(p[2], 10) + ' de ' + MESES_LARGO[parseInt(p[1], 10) - 1] + ' de ' + p[0];
  }

  function fmtMesLargo(clave) {
    var p = clave.split('-');
    var nombre = MESES_LARGO[parseInt(p[1], 10) - 1];
    return nombre.charAt(0).toUpperCase() + nombre.slice(1) + ' ' + p[0];
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* Clase de color de la ocupación: mismos tramos que la leyenda del dashboard.
     o0 = s/d, o1 ≥50 %, o2 30–50 %, o3 15–30 %, o4 <15 %. */
  function claseOcupacion(p) {
    if (p === null || p === undefined) return 'o0';
    if (p >= 50) return 'o1';
    if (p >= 30) return 'o2';
    if (p >= 15) return 'o3';
    return 'o4';
  }

  /* Estilos viven en emailjs/template-consolidado.html (clases t, l, sm, cons, o0-o4, bac, bdc). */
  function filaHtml(f, esCons) {
    var loc = esCons
      ? '<strong>Consolidado</strong>'
      : '<strong>' + esc(f.locacion) + '</strong><br><span class="sm">' + esc(f.ciudad) + '</span>';
    var tipo = esCons
      ? '—'
      : f.dias + ' d<br><span class="sm">desde ' + fmtDiaCorto(f.desde) + '</span>';
    var dias = '<span class="bd bac">AC ' + f.ac + '</span> <span class="bd bdc">DC ' + f.dc + '</span>';
    var ocup = f.ocupacion === null ? 's/d' : fmtEs(f.ocupacion, 1) + '%';
    return '<tr' + (esCons ? ' class="cons"' : '') + '>'
      + '<td class="l">' + loc + '</td>'
      + '<td>' + f.puntos + '</td>'
      + '<td>' + tipo + '</td>'
      + '<td>' + dias + '</td>'
      + '<td>' + fmtEs(f.sesiones) + '</td>'
      + '<td>' + fmtEs(f.kwh, 1) + ' kWh</td>'
      + '<td class="' + claseOcupacion(f.ocupacion) + '">' + ocup + '</td>'
      + '<td>' + fmtEs(f.usuarios) + '</td>'
      + '<td>$' + fmtEs(Math.round(f.ingresos)) + '</td>'
      + '</tr>';
  }

  var CABECERAS = ['Locación', 'Puntos', 'Tipo', 'Días oper. (AC/DC)', 'Sesiones',
                   'Energía (kWh)', 'Ocupación', 'Usuarios', 'Ingresos netos'];

  /**
   * HTML compacto de una tabla (clases, sin estilos en línea: límite de 50 KB de EmailJS).
   * @param {{vacia:boolean, filas:Array, consolidado:object}|null} t
   */
  function htmlTabla(t) {
    if (!t) {
      // Reenvío sin Excel: no hay cifras que mostrar. Mensaje honesto, nunca datos inventados.
      return '<p class="aviso">Tabla no disponible en este envío. Consulta el informe completo.</p>';
    }
    if (t.vacia) {
      return '<p class="aviso">Sin datos de estaciones para este periodo.</p>';
    }
    var thead = '<tr>' + CABECERAS.map(function (c, i) {
      return '<th' + (i === 0 ? ' class="l"' : '') + '>' + c + '</th>';
    }).join('') + '</tr>';
    var cuerpo = t.filas.map(function (f) { return filaHtml(f, false); }).join('')
      + filaHtml(t.consolidado, true);
    return '<table class="t" role="presentation" cellpadding="0" cellspacing="0">'
      + '<thead>' + thead + '</thead><tbody>' + cuerpo + '</tbody></table>';
  }

  /**
   * Bloque de variables del template consolidado de EmailJS.
   * Las claves *_html se insertan sin escapar: en la plantilla usar triple llave.
   * @param {object|null} tablas  Resultado de construirTablas()
   */
  /* KPIs generales con el mismo formato que formatKpisForEmail() del pipeline. */
  function fmtKpi(n, dec) {
    if (n === null || n === undefined || isNaN(Number(n))) return '—';
    var num = Number(n);
    if (num >= 1000000) return (num / 1000000).toFixed(1) + ' M';
    if (num >= 1000) return num.toLocaleString('es-CO', { maximumFractionDigits: dec || 0 });
    return num.toFixed(dec || 0);
  }

  /* KPIs generales de una fila Consolidado → variables de la plantilla. */
  function kpisDe(fila) {
    var vacio = { total_sesiones: '—', usuarios_unicos: '—', kwh_total: '—',
                  ingresos_netos: '—', tasa_ocupacion: 'Ver dashboard', tasa_ocupacion_pct: 0 };
    if (!fila) return vacio;
    var occ = fila.ocupacion;
    var ocupValida = occ !== null && occ !== undefined && isFinite(Number(occ));
    return {
      total_sesiones:     fmtKpi(fila.sesiones),
      usuarios_unicos:    fmtKpi(fila.usuarios),
      kwh_total:          fmtKpi(fila.kwh, 1) + ' kWh',
      ingresos_netos:     '$' + fmtKpi(Math.round(fila.ingresos)),
      tasa_ocupacion:     ocupValida ? Number(occ).toFixed(1) + '%' : 'Ver dashboard',
      tasa_ocupacion_pct: ocupValida ? Math.round(Math.min(100, Math.max(0, Number(occ)))) : 0
    };
  }

  /* Las variables del DÍA (total_sesiones, usuarios_unicos, kwh_total, ingresos_netos,
     tasa_ocupacion, tasa_ocupacion_pct) las pone el envío con los KPIs del último día,
     igual que en el informe v2. Aquí solo se añaden las del MES (prefijo mes_). */
  function correoConsolidado(tablas) {
    var t = tablas || {};
    var k = kpisDe(t.mes && t.mes.consolidado);
    return {
      tabla_dia_label:        t.ultimo_dia ? fmtDiaLargo(t.ultimo_dia) : 'Sin día de referencia',
      tabla_dia_html:         htmlTabla(t.dia),
      tabla_mes_label:        t.mes_clave ? fmtMesLargo(t.mes_clave) : 'Mes en curso',
      tabla_mes_html:         htmlTabla(t.mes),
      mes_total_sesiones:     k.total_sesiones,
      mes_usuarios_unicos:    k.usuarios_unicos,
      mes_kwh_total:          k.kwh_total,
      mes_ingresos_netos:     k.ingresos_netos,
      mes_tasa_ocupacion:     k.tasa_ocupacion,
      mes_tasa_ocupacion_pct: k.tasa_ocupacion_pct
    };
  }

  /* ─── Tamaño de las variables del correo (límite de EmailJS: 50 KB) ──────── */
  /* Margen de 5 KB bajo el límite. */
  var LIMITE_BYTES = 45 * 1024;

  function bytesDe(texto) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(texto).length;
    return Buffer.byteLength(texto, 'utf8');
  }

  /**
   * Mide en bytes UTF-8 el total de las variables y las tres mayores.
   * Sirve para que el error diga QUÉ variable pesa, en vez de solo el límite.
   */
  function tamanoVariables(params) {
    var lista = [];
    var total = 0;
    Object.keys(params || {}).forEach(function (k) {
      var v = params[k];
      var b = bytesDe(typeof v === 'string' ? v : JSON.stringify(v == null ? '' : v));
      total += b;
      lista.push({ clave: k, bytes: b, kb: Math.round(b / 1024 * 10) / 10 });
    });
    lista.sort(function (a, b) { return b.bytes - a.bytes; });
    return {
      bytes: total,
      kb: Math.round(total / 1024 * 10) / 10,
      mayores: lista.slice(0, 3)
    };
  }

  var API = {
    LIMITE_BYTES: LIMITE_BYTES,
    tamanoVariables: tamanoVariables,
    HORAS: HORAS,
    extractPowerKw: extractPowerKw,
    dayDiff: dayDiff,
    detectType: detectType,
    chargerKey: chargerKey,
    ocupacionDe: ocupacionDe,
    tabla: tabla,
    construirTablas: construirTablas,
    htmlTabla: htmlTabla,
    correoConsolidado: correoConsolidado
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (typeof window !== 'undefined') window.TablaEstaciones = API;
})();
