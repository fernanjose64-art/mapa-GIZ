/* =======================================================================
   Mapa interactivo de proyectos GIZ Energía Honduras
   ======================================================================= */
(function () {
  'use strict';

  /* ---------------------------------------------------------------------
     0. Utilidades y referencias al DOM
     --------------------------------------------------------------------- */
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const DEBUG = /[?&]debug=1\b/.test(location.search);
  const movimientoReducido = window.matchMedia('(prefers-reduced-motion: reduce)');

  const svg = document.querySelector('#map-stage svg');
  const capaPuntos = document.getElementById('points');
  const capaDebug = document.getElementById('debug-layer');
  const capaVecinos = document.getElementById('vecinos');

  function crearSvg(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  }

  // Duración efectiva de una animación: 0 si el usuario pidió menos movimiento
  function dur(ms) {
    return movimientoReducido.matches ? 0 : ms;
  }

  // Departamentos del SVG indexados por su atributo name ("Comayagua", ...).
  // Se busca solo en #features porque los ids se repiten en #label_points.
  const DEPTOS = {};
  svg.querySelectorAll('#features path').forEach(path => {
    DEPTOS[path.getAttribute('name')] = path;
  });

  // Proyectos con coordenadas válidas (los demás se avisan en consola)
  const PROYECTOS = (window.PROYECTOS || []).filter(p => {
    const ok = Number.isFinite(p.lat) && Number.isFinite(p.lon);
    if (!ok) console.warn(`[mapa] "${p.nombre}" no tiene lat/lon: no se dibuja.`);
    return ok;
  });

  /* ---------------------------------------------------------------------
     1. PROYECCIÓN lat/lon → coordenadas del SVG
     ---------------------------------------------------------------------
     El SVG es de Simplemaps (img/hn.svg) y no trae metadatos de proyección.
     Se usa una transformación afín calibrada con puntos de control:

         x = a·lon + b·lat + c
         y = d·lon + e·lat + f

     Coeficientes resueltos por mínimos cuadrados con 5 rasgos del contorno
     (coordenada SVG medida en los paths ↔ coordenada geográfica real):

       Trifinio, extremo oeste (Ocotepeque)    ( 45.5, 484.4) ↔ (-89.357, 14.419)
       Cabo Gracias a Dios, extremo este       (954.5, 401.4) ↔ (-83.155, 14.995)
       Islas del Cisne, extremo norte          (836.3,  33.6) ↔ (-83.935, 17.410)
       Cabo de Honduras (Punta Caxinas, Colón) (538.7, 244.5) ↔ (-85.980, 16.020)
       Isla del Tigre, extremo sur (Valle)     (295.9, 664.2) ↔ (-87.645, 13.250)

     Error residual ≈ 1 unidad SVG (≈ 700 m). Las escalas resultantes
     (146.7 en x, 152.1 en y) coinciden con una proyección Mercator, que en
     un país tan pequeño se aproxima muy bien con una afín.

     AJUSTE MANUAL: con ?debug=1 se dibujan ciudades de prueba. Si todas
     quedan corridas hacia un lado, mové c (x) o f (y); un punto más =
     una unidad SVG. Si el error crece hacia los extremos, ajustá a / e.
     --------------------------------------------------------------------- */
  const PROYECCION = {
    a: 146.6519, b: -0.9718, c: 13163.149,
    d: 0.7062,   e: -152.0954, f: 2741.074,
  };

  function lonLatToSvg(lon, lat) {
    const P = PROYECCION;
    return { x: P.a * lon + P.b * lat + P.c, y: P.d * lon + P.e * lat + P.f };
  }

  // Inversa (solo para el modo debug: clic en el mapa → lat/lon)
  function svgToLonLat(x, y) {
    const P = PROYECCION;
    const det = P.a * P.e - P.b * P.d;
    const dx = x - P.c, dy = y - P.f;
    return { lon: (P.e * dx - P.b * dy) / det, lat: (P.a * dy - P.d * dx) / det };
  }

  /* ---------------------------------------------------------------------
     Países vecinos (data/vecinos.js): fondo y nombres
     --------------------------------------------------------------------- */
  const VECINOS = window.VECINOS || { paises: [], frontera: [], etiquetas: [] };
  VECINOS.paises.forEach(p => capaVecinos.append(crearSvg('path', { d: p.d })));
  VECINOS.frontera.forEach((d, i) => {
    // Los dos contornos no calzan exactamente: una franja de tierra tapa el hueco
    capaVecinos.append(crearSvg('path', { class: i ? 'relleno' : 'relleno ancho', d }));
  });
  // Base lisa bajo Honduras: al atenuar un departamento no se transparentan los vecinos
  Object.values(DEPTOS).forEach(path => {
    capaVecinos.append(crearSvg('path', { class: 'base', d: path.getAttribute('d') }));
  });
  VECINOS.etiquetas.forEach(e => {
    const pos = lonLatToSvg(e.lon, e.lat);
    const t = crearSvg('text', { class: e.mar ? 'nombre-mar' : 'nombre-pais', 'data-x': pos.x, 'data-y': pos.y });
    t.textContent = e.texto;
    capaVecinos.append(t);
  });

  /* ---------------------------------------------------------------------
     2. Motor de vista: todo el zoom se hace animando el viewBox del SVG
     ---------------------------------------------------------------------
     "encuadre" describe QUÉ debe verse: una caja en unidades SVG y,
     opcionalmente, el rectángulo de pantalla donde debe caer (foco). Con eso
     se calcula el viewBox real, que siempre tiene la misma proporción que el
     <svg> en pantalla (así no hay márgenes por preserveAspectRatio y la
     conversión unidades ↔ píxeles es exacta).
     --------------------------------------------------------------------- */
  const ZOOM_MAX = 8;          // máximo acercamiento respecto a la vista país
  const MARGEN_DEPTO = 0.15;   // margen alrededor del departamento al hacer zoom
  const MARGEN_PAIS = 0.02;    // margen pequeño alrededor del país en la vista inicial

  // Caja de un path con margen (proporción de su tamaño)
  function cajaConMargen(caja, margen) {
    return {
      x: caja.x - caja.width * margen,
      y: caja.y - caja.height * margen,
      w: caja.width * (1 + 2 * margen),
      h: caja.height * (1 + 2 * margen),
    };
  }

  // Vista país = caja de los departamentos, recortada por el norte: empieza
  // justo encima de Guanaja (las Islas del Cisne, muy al norte y sin proyectos,
  // obligarían a ver el país más pequeño). Subir NORTE_PAIS acerca el mapa. El SVG ocupa exactamente el hueco
  // entre las tarjetas laterales, el header y la leyenda, así que encuadrar
  // esta caja la deja centrada en ese espacio. Inicio, cierre de ficha,
  // Escape y doble clic vuelven siempre a este mismo encuadre.
  const NORTE_PAIS = 145;      // borde superior de la vista, en unidades SVG
  const CAJA_PAIS = cajaConMargen(svg.getElementById('features').getBBox(), MARGEN_PAIS);
  CAJA_PAIS.h -= NORTE_PAIS - CAJA_PAIS.y;
  CAJA_PAIS.y = NORTE_PAIS;

  let encuadre = { caja: CAJA_PAIS, foco: null };
  let vista = { ...CAJA_PAIS };
  let animacionVista = null;   // id de requestAnimationFrame en curso

  // viewBox que muestra `caja` dentro del rectángulo de pantalla `foco`
  function vistaParaEncuadre(enc) {
    const r = svg.getBoundingClientRect();
    if (!r.width || !r.height) return { ...vista };
    const foco = (enc.foco && enc.foco()) || r;
    const u = Math.max(enc.caja.w / foco.width, enc.caja.h / foco.height); // unidades por píxel
    const fcx = foco.left + foco.width / 2 - r.left;
    const fcy = foco.top + foco.height / 2 - r.top;
    return {
      x: enc.caja.x + enc.caja.w / 2 - fcx * u,
      y: enc.caja.y + enc.caja.h / 2 - fcy * u,
      w: r.width * u,
      h: r.height * u,
    };
  }

  // Unidades SVG por píxel de pantalla (sirve para que los puntos tengan
  // siempre el mismo tamaño en pantalla aunque el mapa haga zoom)
  function unidadesPorPx() {
    const ancho = svg.getBoundingClientRect().width;
    return ancho ? vista.w / ancho : 1;
  }

  function aplicarVista(v) {
    vista = v;
    svg.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`);
    renderPuntos();
  }

  // cubic-bezier(.4,0,.2,1) resuelto numéricamente (misma curva que en CSS)
  function curvaBezier(x1, y1, x2, y2) {
    const bx = t => 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3;
    const by = t => 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3;
    return x => {
      let lo = 0, hi = 1, t = x;
      for (let i = 0; i < 20; i++) {
        t = (lo + hi) / 2;
        if (bx(t) < x) lo = t; else hi = t;
      }
      return by(t);
    };
  }
  const EASE = curvaBezier(0.4, 0, 0.2, 1);

  // Anima el viewBox hasta `destino`. El ancho se interpola en escala
  // logarítmica para que el zoom se perciba uniforme. Devuelve una promesa.
  function animarVista(destino, ms) {
    cancelAnimationFrame(animacionVista);
    detenerRueda();
    ms = dur(ms);
    const origen = { ...vista };
    if (!ms) {
      aplicarVista(destino);
      return Promise.resolve();
    }
    const cx0 = origen.x + origen.w / 2, cy0 = origen.y + origen.h / 2;
    const cx1 = destino.x + destino.w / 2, cy1 = destino.y + destino.h / 2;
    const lw0 = Math.log(origen.w), lw1 = Math.log(destino.w);
    const proporcion = destino.h / destino.w;
    const inicio = performance.now();
    return new Promise(resolve => {
      const paso = ahora => {
        const t = Math.min(1, (ahora - inicio) / ms);
        const k = EASE(t);
        const w = Math.exp(lw0 + (lw1 - lw0) * k);
        const h = w * proporcion;
        const cx = cx0 + (cx1 - cx0) * k, cy = cy0 + (cy1 - cy0) * k;
        aplicarVista({ x: cx - w / 2, y: cy - h / 2, w, h });
        if (t < 1) animacionVista = requestAnimationFrame(paso);
        else resolve();
      };
      animacionVista = requestAnimationFrame(paso);
    });
  }

  // Cambia el encuadre (qué se ve) y anima hacia él
  function irA(enc, ms) {
    encuadre = enc;
    return animarVista(vistaParaEncuadre(enc), ms);
  }

  // Al cambiar el tamaño de la ventana se recalcula el mismo encuadre
  new ResizeObserver(() => {
    cancelAnimationFrame(animacionVista);
    detenerRueda();
    aplicarVista(vistaParaEncuadre(encuadre));
  }).observe(svg);

  /* ---------------------------------------------------------------------
     3. Puntos de proyecto
     ---------------------------------------------------------------------
     Cada proyecto es un <g class="marker"> dentro del SVG. Su transform es
     translate(x y) scale(u), donde u = unidades por píxel: así el punto se
     mueve con el mapa pero conserva su tamaño en pantalla (radio 6 px).
     --------------------------------------------------------------------- */
  const R_PUNTO = 6;
  const R_HIT = 16;            // área de clic: 32×32 px aunque el punto sea más pequeño

  // Tipos de proyecto: filtro de abajo y fichas
  const TIPOS = {
    'ER': 'Energía renovable',
    'EE': 'Eficiencia energética',
    'ER+EE': 'Renovable + eficiencia',
  };

  // null si la etiqueta del proyecto no lleva tipo (ej. donaciones de equipos)
  function claveTipo(p) {
    const t = String(p.tipo || '').toUpperCase();
    const ee = t.includes('EE'), er = t.includes('ER');
    if (ee && er) return 'ER+EE';
    return ee ? 'EE' : er ? 'ER' : null;
  }

  // Programas con su color (data/proyectos.js). Si un proyecto usa un programa
  // que no está en la lista, se agrega en gris para que no desaparezca del mapa.
  const PROGRAMAS = [...(window.PROGRAMAS || [])];
  PROYECTOS.forEach(p => {
    if (PROGRAMAS.some(g => g.nombre === p.programa)) return;
    console.warn(`[mapa] El programa "${p.programa}" no está en PROGRAMAS: se muestra en gris.`);
    PROGRAMAS.push({ nombre: p.programa, color: '#5A6B7D' });
  });

  function colorProyecto(p) {
    return PROGRAMAS.find(g => g.nombre === p.programa).color;
  }

  function crearMarcador(p) {
    const pos = lonLatToSvg(p.lon, p.lat);
    const g = crearSvg('g', {
      class: 'marker',
      style: `--c: ${colorProyecto(p)}`,
      tabindex: 0,
      role: 'button',
      'data-id': p.id,
      'aria-label': [p.nombre, p.programa, p.ubicacion].filter(Boolean).join('. '),
    });
    const cuerpo = crearSvg('g', { class: 'marker-body' });
    // Sombra como círculo simple: un filter: drop-shadow se recalcula en cada cuadro del zoom
    cuerpo.append(crearSvg('circle', { class: 'marker-sombra', cy: 1, r: R_PUNTO + 1.5 }));
    cuerpo.append(crearSvg('circle', { class: 'marker-halo', r: R_PUNTO }));
    const hit = crearSvg('circle', { class: 'marker-hit', r: R_HIT });
    cuerpo.append(hit, crearSvg('circle', { class: 'marker-dot', r: R_PUNTO }));
    g.append(cuerpo);
    capaPuntos.append(g);

    return {
      p,
      x: pos.x, y: pos.y,   // posición real en unidades SVG
      radio: R_PUNTO,
      el: g,
      hit,
      dx: 0, dy: 0,         // desplazamiento para no tapar a sus vecinos (unidades SVG)
      oculto: false,        // fuera del filtro activo
    };
  }

  const marcadores = PROYECTOS.map(crearMarcador);
  const marcadorPorId = {};
  marcadores.forEach(m => { marcadorPorId[m.p.id] = m; });

  /* ---------------------------------------------------------------------
     Marcador de las oficinas de GIZ (manuales y guías, data/manuales.js)
     ---------------------------------------------------------------------
     Abre la misma lista que la pestaña "Manual" del encabezado. No es un
     proyecto, así que ni los filtros ni las estadísticas lo tienen en cuenta.
     --------------------------------------------------------------------- */
  const R_OFICINA = 7;   // punto rojo simple, apenas más grande que los proyectos (6)
  const DATOS_MANUALES = window.MANUALES_GIZ || {};

  // "MANUAL-DE_ENERGIA.pdf" → "Manual de energia"
  function tituloDesdeArchivo(archivo) {
    const s = String(archivo).replace(/\.pdf$/i, '').replace(/[-_+\s]+/g, ' ').trim();
    return s === s.toUpperCase() ? s.charAt(0) + s.slice(1).toLowerCase() : s;
  }

  // Un manual sin `archivo` se lista igual, marcado como "documento pendiente"
  const MANUALES = (DATOS_MANUALES.lista || []).filter(m => m && (m.archivo || String(m.titulo || '').trim())).map(m => ({
    ...m,
    titulo: String(m.titulo || '').trim() || tituloDesdeArchivo(m.archivo),
    url: m.archivo ? (DATOS_MANUALES.carpeta || '') + encodeURIComponent(m.archivo) : '',
  }));

  function crearOficina(datos) {
    if (!datos || !Number.isFinite(datos.lat) || !Number.isFinite(datos.lon)) return null;
    const pos = lonLatToSvg(datos.lon, datos.lat);
    const n = MANUALES.length;
    const g = crearSvg('g', {
      class: 'marker oficina',
      tabindex: 0,
      role: 'button',
      'aria-label': `${datos.nombre}, ${datos.direccion}. ${n} documentos descargables. Abrir lista`,
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
    });
    const cuerpo = crearSvg('g', { class: 'marker-body' });
    cuerpo.append(crearSvg('circle', { class: 'marker-sombra', cy: 1, r: R_OFICINA + 1.5 }));
    cuerpo.append(crearSvg('circle', { class: 'marker-halo', r: R_OFICINA }));
    const hit = crearSvg('circle', { class: 'marker-hit', r: R_HIT });
    cuerpo.append(hit);
    cuerpo.append(crearSvg('circle', { class: 'marker-dot', r: R_OFICINA }));
    g.append(cuerpo);
    capaPuntos.append(g);
    return { ...datos, esOficina: true, x: pos.x, y: pos.y, dx: 0, dy: 0, radio: R_OFICINA, el: g, hit };
  }

  const oficina = crearOficina(DATOS_MANUALES.oficina);

  /* ---------------------------------------------------------------------
     4. Visibilidad: los puntos fuera del filtro salen del orden de tabulación
     --------------------------------------------------------------------- */
  function actualizarEstadoPuntos() {
    marcadores.forEach(m => {
      m.el.classList.toggle('oculto', m.oculto);
      m.el.setAttribute('tabindex', m.oculto ? -1 : 0);
    });
    renderPuntos();
  }

  /* ---------------------------------------------------------------------
     5. Dibujo: posiciona los puntos según la vista
     --------------------------------------------------------------------- */
  // Lugares distintos pueden quedar a pocos píxeles según el zoom: los puntos
  // que se tocarían se empujan lo justo para que se vean todos. Se calcula en
  // píxeles desde la posición real, así al acercar el mapa vuelven a su sitio.
  // La oficina no se mueve: son los proyectos los que se acomodan a su alrededor.
  const SEP_PUNTOS = 3;        // px libres entre dos puntos vecinos
  const VUELTAS_SEPARACION = 120;

  function separarPuntos(u) {
    const items = marcadores.filter(m => !m.oculto);
    if (oficina) items.push(oficina);
    const pos = items.map(o => ({ obj: o, x: o.x / u, y: o.y / u, r: o.radio, fijo: o === oficina }));

    for (let vuelta = 0; vuelta < VUELTAS_SEPARACION; vuelta++) {
      let hubo = false;
      pos.forEach((a, i) => {
        for (let j = i + 1; j < pos.length; j++) {
          const b = pos[j];
          const min = a.r + b.r + SEP_PUNTOS;
          let dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          if (d >= min - 0.05) continue;
          if (d < 0.01) { dx = Math.cos(j); dy = Math.sin(j); } else { dx /= d; dy /= d; }
          const falta = min - d;
          const parteA = a.fijo ? 0 : b.fijo ? 1 : 0.5;
          a.x -= dx * falta * parteA; a.y -= dy * falta * parteA;
          b.x += dx * falta * (1 - parteA); b.y += dy * falta * (1 - parteA);
          hubo = true;
        }
      });
      if (!hubo) break;
    }
    pos.forEach(it => {
      it.obj.dx = it.x * u - it.obj.x;
      it.obj.dy = it.y * u - it.obj.y;
      // El área de clic de 32 px se recorta si taparía el punto de un vecino,
      // para que un clic sobre un punto siempre abra ese punto
      let hit = R_HIT;
      pos.forEach(o => {
        if (o !== it) hit = Math.min(hit, Math.hypot(o.x - it.x, o.y - it.y) - o.r);
      });
      it.obj.hit.setAttribute('r', Math.max(hit, it.r).toFixed(1));
    });
  }

  // Textos con tamaño fijo en pantalla. Se buscan una sola vez, no en cada cuadro;
  // quien agregue textos nuevos con data-x debe volver a ponerlo en null.
  let textosMapa = null;

  function renderPuntos() {
    const u = unidadesPorPx();
    separarPuntos(u);
    [...marcadores, ...(oficina ? [oficina] : [])].forEach(o => {
      o.el.setAttribute('transform', `translate(${o.x + o.dx} ${o.y + o.dy}) scale(${u})`);
    });
    // Textos del mapa: se mueven con él, pero no cambian de tamaño
    if (!textosMapa) textosMapa = [...svg.querySelectorAll('[data-x]')];
    textosMapa.forEach(el => {
      el.setAttribute('transform', `translate(${el.dataset.x} ${el.dataset.y}) scale(${u})`);
    });
    // El tooltip y la lista acompañan al punto si el mapa se mueve
    posicionarTooltip();
    posicionarPanel();
  }

  /* ---------------------------------------------------------------------
     6. Validación: ¿cada proyecto cae dentro de su departamento?
     --------------------------------------------------------------------- */
  // Tolerancia en la costa: los contornos del SVG están simplificados, así que
  // una ciudad costera (ej. Puerto Lempira, en la laguna de Caratasca) puede
  // caer ~1 km mar adentro. Si no está dentro de nadie, se busca el
  // departamento más cercano en un radio de TOLERANCIA_COSTA unidades.
  const TOLERANCIA_COSTA = 2;

  function deptoEnPunto(x, y) {
    const pt = svg.createSVGPoint();
    const buscar = () => Object.keys(DEPTOS).find(nombre => DEPTOS[nombre].isPointInFill(pt)) || null;
    pt.x = x; pt.y = y;
    const directo = buscar();
    if (directo) return directo;
    for (let r = 0.5; r <= TOLERANCIA_COSTA; r += 0.5) {
      for (let a = 0; a < 360; a += 30) {
        pt.x = x + r * Math.cos(a * Math.PI / 180);
        pt.y = y + r * Math.sin(a * Math.PI / 180);
        const cerca = buscar();
        if (cerca) return cerca;
      }
    }
    return null;
  }

  function validarUbicaciones() {
    const problemas = [];
    marcadores.forEach(m => {
      const esperado = m.p.departamento;
      if (!DEPTOS[esperado]) {
        problemas.push(`"${m.p.nombre}": el departamento "${esperado}" no existe en el SVG.`);
        return;
      }
      const real = deptoEnPunto(m.x, m.y);
      if (real !== esperado) {
        problemas.push(`"${m.p.nombre}" debería estar en ${esperado} pero cae en ${real || 'el mar / fuera del mapa'} (lat ${m.p.lat}, lon ${m.p.lon}).`);
      }
    });
    problemas.forEach(t => console.warn('[mapa] ' + t));
    if (!problemas.length) console.info(`[mapa] Los ${marcadores.length} proyectos caen dentro de su departamento.`);
    return problemas;
  }

  /* ---------------------------------------------------------------------
     7. Modo calibración (?debug=1)
     --------------------------------------------------------------------- */
  const CIUDADES_PRUEBA = [
    { nombre: 'Tegucigalpa', lat: 14.072, lon: -87.192, depto: 'Francisco Morazán' },
    { nombre: 'San Pedro Sula', lat: 15.505, lon: -88.025, depto: 'Cortés' },
    { nombre: 'La Ceiba', lat: 15.759, lon: -86.783, depto: 'Atlántida' },
    { nombre: 'Choluteca', lat: 13.300, lon: -87.191, depto: 'Choluteca' },
    { nombre: 'Puerto Lempira', lat: 15.265, lon: -83.775, depto: 'Gracias a Dios' },
  ];

  function iniciarDebug(problemas) {
    document.body.classList.add('modo-debug');
    const filas = [];
    CIUDADES_PRUEBA.forEach(c => {
      const pos = lonLatToSvg(c.lon, c.lat);
      const real = deptoEnPunto(pos.x, pos.y);
      const ok = real === c.depto;
      const g = crearSvg('g', { class: 'debug-ciudad' + (ok ? '' : ' mal'), 'data-x': pos.x, 'data-y': pos.y });
      g.append(crearSvg('path', { d: 'M-5,0H5M0,-5V5' }));
      const t = crearSvg('text', { x: 7, y: 4 });
      t.textContent = c.nombre;
      g.append(t);
      capaDebug.append(g);
      filas.push({ ciudad: c.nombre, x: pos.x.toFixed(1), y: pos.y.toFixed(1), esperado: c.depto, cae_en: real, ok });
    });
    textosMapa = null; // hay textos nuevos con data-x
    console.table(filas);

    // Panel en pantalla con el resultado de la calibración
    const panel = document.createElement('div');
    panel.id = 'debug-panel';
    panel.innerHTML = '<strong>Calibración</strong>' +
      filas.map(f => `<div class="${f.ok ? 'ok' : 'mal'}">${f.ok ? '✔' : '✘'} ${f.ciudad} → ${f.cae_en || 'fuera'}</div>`).join('') +
      (problemas.length
        ? problemas.map(t => `<div class="mal">✘ ${t}</div>`).join('')
        : `<div class="ok">✔ ${marcadores.length} proyectos en su departamento</div>`) +
      '<div id="debug-clic">Clic en el mapa → coordenadas</div>';
    document.body.append(panel);

    // Clic en el mapa: muestra coordenadas SVG y lat/lon (para ajustar PROYECCION)
    svg.addEventListener('click', e => {
      const pt = svg.createSVGPoint();
      pt.x = e.clientX; pt.y = e.clientY;
      const p = pt.matrixTransform(svg.getScreenCTM().inverse());
      const g = svgToLonLat(p.x, p.y);
      const txt = `x=${p.x.toFixed(1)} y=${p.y.toFixed(1)} · lat ${g.lat.toFixed(4)}, lon ${g.lon.toFixed(4)}`;
      document.getElementById('debug-clic').textContent = txt;
      console.log('[debug] ' + txt);
    });
    renderPuntos();
  }

  /* ---------------------------------------------------------------------
     8. Zoom: rueda del mouse, arrastre, doble clic y clic en un departamento
     --------------------------------------------------------------------- */
  const btnReset = document.getElementById('zoom-reset');
  const resetNombre = document.getElementById('zoom-reset-nombre');
  let deptoActivo = null;

  function nivelZoom() {
    return CAJA_PAIS.w / encuadre.caja.w;
  }

  function marcarDepto(path) {
    if (deptoActivo) deptoActivo.classList.remove('depto-activo');
    deptoActivo = path;
    svg.classList.toggle('zoom-activo', !!path);
    if (path) {
      path.classList.add('depto-activo');
      resetNombre.textContent = path.getAttribute('name') || '';
    }
    btnReset.hidden = !path;
  }

  function zoomDepartamento(path, ms = 700) {
    marcarDepto(path);
    return irA({ caja: cajaConMargen(path.getBBox(), MARGEN_DEPTO), foco: null }, ms);
  }

  function vistaPais(ms = 700) {
    cerrarPanel(false);
    marcarDepto(null);
    return irA({ caja: CAJA_PAIS, foco: null }, ms);
  }

  btnReset.addEventListener('click', () => vistaPais());

  // Vista inicial (país) para el tamaño actual del SVG: es el límite de
  // alejamiento y también el marco dentro del que se puede mover el mapa
  function vistaInicial() {
    return vistaParaEncuadre({ caja: CAJA_PAIS, foco: null });
  }

  // Ajusta una vista a los límites: ancho entre inicial/ZOOM_MAX e inicial,
  // y siempre dentro del marco de la vista inicial
  function limitarVista(v) {
    const ini = vistaInicial();
    const w = Math.min(ini.w, Math.max(ini.w / ZOOM_MAX, v.w));
    const h = w * (ini.h / ini.w);
    const x = Math.min(ini.x + ini.w - w, Math.max(ini.x, v.x));
    const y = Math.min(ini.y + ini.h - h, Math.max(ini.y, v.y));
    return { x, y, w, h };
  }

  // Fija la vista del usuario como encuadre (así el resize la conserva).
  // Al volver al tamaño inicial se quita el resaltado de departamento.
  function fijarEncuadreUsuario(v) {
    encuadre = { caja: { ...v }, foco: null };
    if (v.w >= vistaInicial().w * 0.999 && deptoActivo) marcarDepto(null);
  }

  // Rueda: cada evento mueve un objetivo y la vista lo sigue suavemente.
  // Interpolar x, y y ancho linealmente mantiene fijo el punto bajo el cursor.
  let objetivoRueda = null;
  let animacionRueda = null;

  function detenerRueda() {
    cancelAnimationFrame(animacionRueda);
    animacionRueda = null;
    objetivoRueda = null;
  }

  function pasoRueda() {
    const o = objetivoRueda;
    const k = movimientoReducido.matches ? 1 : 0.22;
    const v = {
      x: vista.x + (o.x - vista.x) * k,
      y: vista.y + (o.y - vista.y) * k,
      w: vista.w + (o.w - vista.w) * k,
      h: vista.h + (o.h - vista.h) * k,
    };
    if (Math.abs(v.w - o.w) < o.w * 0.001 && Math.abs(v.x - o.x) < o.w * 0.001 && Math.abs(v.y - o.y) < o.h * 0.001) {
      aplicarVista(o);
      animacionRueda = null;
      objetivoRueda = null;
      return;
    }
    aplicarVista(v);
    animacionRueda = requestAnimationFrame(pasoRueda);
  }

  svg.addEventListener('wheel', e => {
    if (abierto) return;
    e.preventDefault();
    const r = svg.getBoundingClientRect();
    if (!r.width || !r.height) return;
    if (!objetivoRueda) cancelAnimationFrame(animacionVista);
    const base = objetivoRueda || vista;
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1);
    const factor = Math.exp(-Math.max(-300, Math.min(300, dy)) * 0.002);
    // Punto del mapa bajo el cursor: queda en el mismo lugar de la pantalla
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const ax = base.x + px * (base.w / r.width);
    const ay = base.y + py * (base.h / r.height);
    const w = base.w / factor, h = base.h / factor;
    const destino = limitarVista({ x: ax - px * (w / r.width), y: ay - py * (h / r.height), w, h });
    objetivoRueda = destino;
    fijarEncuadreUsuario(destino);
    if (!animacionRueda) animacionRueda = requestAnimationFrame(pasoRueda);
  }, { passive: false });

  // Arrastre con clic sostenido (solo mouse y solo con zoom). Empieza a
  // contar como arrastre tras 4 px, así un clic normal sigue funcionando.
  let arrastre = null;
  let ignorarClic = false;

  svg.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || abierto) return;
    if (e.target.closest('.marker')) return;
    if (vista.w >= vistaInicial().w * 0.999) return;
    arrastre = { id: e.pointerId, x0: e.clientX, y0: e.clientY, vista0: null, activo: false };
  });

  svg.addEventListener('pointermove', e => {
    if (!arrastre || e.pointerId !== arrastre.id) return;
    const dx = e.clientX - arrastre.x0, dy = e.clientY - arrastre.y0;
    if (!arrastre.activo) {
      if (Math.hypot(dx, dy) < 4) return;
      arrastre.activo = true;
      cancelAnimationFrame(animacionVista);
      detenerRueda();
      arrastre.vista0 = { ...vista };
      svg.setPointerCapture(e.pointerId);
      svg.classList.add('arrastrando');
      ocultarTooltip();
    }
    const u = arrastre.vista0.w / svg.getBoundingClientRect().width;
    const v = limitarVista({ ...arrastre.vista0, x: arrastre.vista0.x - dx * u, y: arrastre.vista0.y - dy * u });
    aplicarVista(v);
    encuadre = { caja: { ...v }, foco: null };
  });

  function terminarArrastre(e) {
    if (!arrastre || e.pointerId !== arrastre.id) return;
    if (arrastre.activo) {
      ignorarClic = true; // el clic que sigue al soltar no hace zoom al departamento
      svg.classList.remove('arrastrando');
      if (svg.hasPointerCapture(e.pointerId)) svg.releasePointerCapture(e.pointerId);
    }
    arrastre = null;
  }
  svg.addEventListener('pointerup', terminarArrastre);
  svg.addEventListener('pointercancel', terminarArrastre);

  svg.addEventListener('click', e => {
    if (!ignorarClic) return;
    ignorarClic = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);

  // Doble clic: vuelve a la vista inicial
  svg.addEventListener('dblclick', e => {
    if (abierto || e.target.closest('.marker')) return;
    e.preventDefault();
    vistaPais(500);
  });

  Object.values(DEPTOS).forEach(path => {
    path.addEventListener('click', () => {
      // Con la lista abierta, el clic fuera solo la cierra (ver listener en document)
      if (!anclaPanel) zoomDepartamento(path);
    });
  });

  /* ---------------------------------------------------------------------
     Lista de manuales y guías
     ---------------------------------------------------------------------
     Se abre desde la pestaña "Manual" del encabezado (se despliega debajo) o
     desde el punto de las oficinas de GIZ (popover a su lado). En móvil es
     una hoja inferior en ambos casos (ver map.css).
     --------------------------------------------------------------------- */
  const btnManual = document.getElementById('btn-manual');
  const panelManuales = document.getElementById('manuales-panel');
  const panelResumen = document.getElementById('manuales-resumen');
  const panelLista = document.getElementById('manuales-lista');
  const panelCerrar = document.getElementById('manuales-cerrar');
  const esHojaInferior = window.matchMedia('(max-width: 640px)');
  let anclaPanel = null;       // elemento que abrió la lista: btnManual u oficina.el

  // Año y páginas de un manual: "2014 · 98 páginas" (solo los datos que haya)
  function textoManual(m) {
    const paginas = Number(m.paginas);
    return [m.anio, paginas ? `${paginas} ${paginas === 1 ? 'página' : 'páginas'}` : '']
      .filter(Boolean).join(' · ');
  }

  // El panel se queda abierto debajo del modal: al cerrarlo, el foco vuelve a este botón
  function crearItemManual(m) {
    const li = document.createElement('li');
    const boton = document.createElement('button');
    boton.type = 'button';
    boton.className = 'manual-item';
    const detalle = m.url ? textoManual(m) : [textoManual(m), 'Documento pendiente'].filter(Boolean).join(' · ');
    const descripcion = String(m.descripcion || '').trim();
    boton.setAttribute('aria-label', [m.titulo, descripcion, detalle, m.url ? 'Abrir documento' : ''].filter(Boolean).join('. '));
    boton.innerHTML = '<span class="manual-icono" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M4 1.5h5.5L13 5v9.5H4zM9.5 1.5V5H13M6.2 8h4.6M6.2 10.8h4.6"/></svg></span><span class="manual-texto"><span class="manual-nombre"></span><span class="manual-desc"></span><span class="manual-detalle"></span></span>';
    boton.querySelector('.manual-nombre').textContent = m.titulo;
    boton.querySelector('.manual-desc').textContent = descripcion;
    boton.querySelector('.manual-detalle').textContent = detalle;
    if (m.url) {
      boton.addEventListener('click', () => {
        window.VisorPDF.abrir({ titulo: m.titulo, detalle, url: m.url, archivo: m.archivo });
      });
    } else {
      boton.disabled = true;
      boton.classList.add('manual-pendiente');
    }
    li.append(boton);
    return li;
  }

  function rellenarPanelManuales() {
    const n = MANUALES.length;
    panelResumen.textContent = `${n} ${n === 1 ? 'documento' : 'documentos'}${oficina ? ` · Oficinas de GIZ, ${oficina.direccion}` : ''}`;
    // Los más recientes primero; los que no tienen año, al final en el orden del archivo
    const orden = [...MANUALES].sort((a, b) => (Number(b.anio) || 0) - (Number(a.anio) || 0));
    panelLista.replaceChildren(...orden.map(crearItemManual));
  }

  function abrirPanel(ancla) {
    if (abierto) return;
    ocultarTooltip();
    cerrarMenuMas();
    cerrarPanel(false);
    anclaPanel = ancla;
    ancla.classList.add('seleccionado');
    ancla.setAttribute('aria-expanded', 'true');

    // Desde el punto del mapa, el resto se atenúa
    if (ancla !== btnManual) {
      svg.classList.add('manuales-activo');
      const depto = DEPTOS[oficina.departamento];
      if (depto) depto.classList.add('depto-oficina');
      capaPuntos.append(ancla); // el seleccionado queda por encima de los demás
    }

    panelManuales.classList.toggle('desde-pestana', ancla === btnManual);
    panelManuales.hidden = false;
    panelLista.scrollTop = 0;
    posicionarPanel();
    requestAnimationFrame(() => { if (anclaPanel === ancla) panelManuales.classList.add('visible'); });
    panelCerrar.focus({ preventScroll: true });
  }

  function cerrarPanel(devolverFoco) {
    if (!anclaPanel) return;
    const ancla = anclaPanel;
    anclaPanel = null;
    panelManuales.hidden = true;
    panelManuales.classList.remove('visible');
    svg.classList.remove('manuales-activo');
    Object.values(DEPTOS).forEach(path => path.classList.remove('depto-oficina'));
    ancla.classList.remove('seleccionado');
    ancla.setAttribute('aria-expanded', 'false');
    if (devolverFoco) ancla.focus({ preventScroll: true });
  }

  function alternarPanel(ancla, porTeclado) {
    if (anclaPanel === ancla) cerrarPanel(porTeclado);
    else abrirPanel(ancla);
  }

  // Debajo de la pestaña, o al lado del punto (a la derecha si cabe), sin
  // salirse de la ventana. En móvil es una hoja inferior y la coloca el CSS.
  function posicionarPanel() {
    if (!anclaPanel) return;
    if (esHojaInferior.matches) {
      panelManuales.style.left = panelManuales.style.top = '';
      return;
    }
    const margen = 12;
    const w = panelManuales.offsetWidth, h = panelManuales.offsetHeight;
    if (anclaPanel === btnManual) {
      const b = btnManual.getBoundingClientRect();
      panelManuales.style.left = `${Math.round(Math.max(margen, b.right - w))}px`;
      panelManuales.style.top = `${Math.round(b.bottom + 10)}px`;
      return;
    }
    const r = svg.getBoundingClientRect();
    const u = unidadesPorPx();
    const cx = (oficina.x + oficina.dx - vista.x) / u + r.left;
    const cy = (oficina.y + oficina.dy - vista.y) / u + r.top;
    const sep = oficina.radio + 14;
    const aLaIzquierda = cx + sep + w > window.innerWidth - margen;
    const left = Math.max(margen, aLaIzquierda ? cx - sep - w : cx + sep);
    const top = Math.max(margen, Math.min(cy - h / 2, window.innerHeight - h - margen));
    panelManuales.style.left = `${Math.round(left)}px`;
    panelManuales.style.top = `${Math.round(top)}px`;
    panelManuales.classList.toggle('a-izquierda', aLaIzquierda);
    panelManuales.style.setProperty('--flecha-y', `${Math.round(Math.max(18, Math.min(cy - top, h - 18)))}px`);
  }

  // stopPropagation: el clic no debe llegar a document, donde cerraría la lista
  btnManual.addEventListener('click', e => {
    e.stopPropagation();
    alternarPanel(btnManual, e.detail === 0);
  });

  // Con el mouse no se devuelve el foco al marcador (dejaría su tooltip fijo)
  panelCerrar.addEventListener('click', e => cerrarPanel(e.detail === 0));
  document.addEventListener('click', e => {
    if (anclaPanel && !panelManuales.contains(e.target)) cerrarPanel(false);
  });
  rellenarPanelManuales();

  /* ---------------------------------------------------------------------
     Filtros: programa (encabezado, con el color de sus puntos) × tipo (abajo)
     --------------------------------------------------------------------- */
  const TODOS = 'Todos';

  const filtro = {
    tipo: TODOS,
    programas: new Set(PROGRAMAS.map(g => g.nombre)),
  };

  const navProgramas = document.getElementById('programa-nav');
  const listaProgramas = document.getElementById('filtros-programa');
  const cajaMas = document.getElementById('filtro-mas');
  const btnMas = document.getElementById('btn-mas');
  const menuMas = document.getElementById('menu-mas');
  const cajaTipos = document.getElementById('filtros-tipo');

  function pasaTipo(p, tipo = filtro.tipo) {
    return tipo === TODOS || claveTipo(p) === tipo;
  }

  function pasaFiltro(p) {
    return pasaTipo(p) && filtro.programas.has(p.programa);
  }

  function todosLosProgramas() {
    return filtro.programas.size === PROGRAMAS.length;
  }

  function hayFiltro() {
    return filtro.tipo !== TODOS || !todosLosProgramas();
  }

  // Encabezado: "Todos" y un botón por programa. Con todos encendidos, el
  // primer clic deja solo ese programa; los siguientes agregan o quitan otros.
  function elegirPrograma(nombre) {
    const sel = new Set(nombre === TODOS || todosLosProgramas() ? [] : filtro.programas);
    if (nombre !== TODOS && !sel.delete(nombre)) sel.add(nombre);
    if (!sel.size) PROGRAMAS.forEach(g => sel.add(g.nombre)); // nunca dejar todo apagado
    aplicarFiltro({ programas: sel });
  }

  const itemsPrograma = [{ nombre: TODOS }, ...PROGRAMAS].map(g => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'filtro-chip';
    b.dataset.programa = g.nombre;
    b.innerHTML = '<span class="filtro-txt"></span> <span class="filtro-n"></span>';
    b.querySelector('.filtro-txt').textContent = g.nombre;
    if (g.color) {
      b.style.setProperty('--c', g.color);
      b.insertAdjacentHTML('afterbegin', '<span class="filtro-punto" aria-hidden="true"></span>');
    }
    b.addEventListener('click', () => elegirPrograma(g.nombre));
    li.append(b);
    return li;
  });

  // Abajo: un solo tipo a la vez
  const botonesTipo = [TODOS, ...Object.keys(TIPOS)].map(clave => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'filtro-chip';
    b.dataset.tipo = clave;
    b.innerHTML = '<span class="filtro-txt"></span> <span class="filtro-n"></span>';
    b.querySelector('.filtro-txt').textContent = TIPOS[clave] || 'Todos';
    if (TIPOS[clave]) {
      b.insertAdjacentHTML('afterbegin', '<span class="filtro-sigla" aria-hidden="true"></span>');
      b.querySelector('.filtro-sigla').textContent = clave;
    }
    b.addEventListener('click', () => aplicarFiltro({ tipo: clave }));
    cajaTipos.append(b);
    return b;
  });

  // Reparte los programas entre la barra y el menú "Más ▾" según el ancho.
  // En móvil (≤ 640 px) no hay menú: la barra hace scroll horizontal.
  function repartirProgramas() {
    const noCabe = () => navProgramas.scrollWidth > navProgramas.clientWidth + 1;
    itemsPrograma.forEach(li => listaProgramas.append(li));
    cajaMas.hidden = true;
    if (window.innerWidth > 640 && noCabe()) {
      cajaMas.hidden = false; // reserva su espacio antes de medir
      while (noCabe() && listaProgramas.children.length > 2) {
        menuMas.prepend(listaProgramas.lastElementChild);
      }
    }
    if (cajaMas.hidden) cerrarMenuMas();
    actualizarFiltros();
  }

  // Estado y conteo de los botones. Cada grupo cuenta según el filtro del
  // otro, para que también se vea cuántos hay en una opción apagada.
  function actualizarFiltros() {
    const pintar = (b, activo, n) => {
      b.classList.toggle('activa', activo);
      b.setAttribute('aria-pressed', String(activo));
      b.querySelector('.filtro-n').textContent = n;
    };
    const todos = todosLosProgramas();
    itemsPrograma.forEach(li => {
      const b = li.firstElementChild, nombre = b.dataset.programa;
      pintar(b,
        nombre === TODOS ? todos : !todos && filtro.programas.has(nombre),
        PROYECTOS.filter(p => pasaTipo(p) && (nombre === TODOS || p.programa === nombre)).length);
    });
    botonesTipo.forEach(b => {
      const tipo = b.dataset.tipo;
      pintar(b, tipo === filtro.tipo,
        PROYECTOS.filter(p => pasaTipo(p, tipo) && filtro.programas.has(p.programa)).length);
    });
    // "Más" se marca si hay un programa elegido dentro del menú
    btnMas.classList.toggle('activa', !!menuMas.querySelector('.activa'));
  }

  function cerrarMenuMas() {
    menuMas.hidden = true;
    btnMas.setAttribute('aria-expanded', 'false');
  }

  btnMas.addEventListener('click', e => {
    e.stopPropagation();
    cerrarPanel(false);
    const abrir = menuMas.hidden;
    menuMas.hidden = !abrir;
    btnMas.setAttribute('aria-expanded', String(abrir));
    if (abrir) {
      // fixed respecto al encabezado (su backdrop-filter lo vuelve el contenedor)
      const r = btnMas.getBoundingClientRect();
      const barra = document.getElementById('topbar').getBoundingClientRect();
      menuMas.style.top = `${r.bottom + 8 - barra.top}px`;
      menuMas.style.right = `${barra.right - r.right}px`;
    }
  });
  document.addEventListener('click', e => {
    if (!cajaMas.contains(e.target)) cerrarMenuMas();
  });

  let timerReparto = null;
  window.addEventListener('resize', () => {
    clearTimeout(timerReparto);
    timerReparto = setTimeout(repartirProgramas, 120);
  });
  function aplicarFiltro(cambios) {
    Object.assign(filtro, cambios);
    marcadores.forEach(m => { m.oculto = !pasaFiltro(m.p); });

    // Departamentos sin proyectos del filtro: bajan opacidad
    const conProyectos = new Set(marcadores.filter(m => !m.oculto).map(m => m.p.departamento));
    svg.classList.toggle('filtro-activo', hayFiltro());
    Object.entries(DEPTOS).forEach(([nombre, path]) => {
      path.classList.toggle('sin-proyectos', !conProyectos.has(nombre));
    });

    ocultarTooltip();
    cerrarPanel(false);
    actualizarEstadoPuntos();
    actualizarFiltros();
    actualizarEstadisticas();
  }

  /* ---------------------------------------------------------------------
     Tarjeta de estadísticas (derecha): se calcula con los proyectos visibles
     ---------------------------------------------------------------------
     · Potencia instalada: solo proyectos (no asistencias técnicas ni
       capacitaciones, cuyas cifras salen de estudios) y solo de generación
       (ER o mixtos). En EE el campo potencia_kW es la carga nueva de los
       equipos, no generación, así que no se suma.
     · Emisiones evitadas: suma de co2Evitado_tAnio, también solo de proyectos.
     · Estudios y capacitaciones: suma de los campos "estudios" y
       "capacitaciones" de data/proyectos.js (un punto puede valer varias,
       ej. GET.transform = 3 capacitaciones).
     · Proyectos: puntos visibles que no son estudio ni capacitación.
     · Manuales: documentos de data/manuales.js (no dependen del filtro).
     --------------------------------------------------------------------- */
  const cantidad = v => (Number.isFinite(v) && v > 0 ? v : 0);
  const esProyecto = p => !cantidad(p.estudios) && !cantidad(p.capacitaciones);
  const statEls = {};
  document.querySelectorAll('[data-stat]').forEach(el => { statEls[el.dataset.stat] = el; });
  const valoresStat = {};    // último valor mostrado (para animar desde ahí)

  const fmtEntero = new Intl.NumberFormat('es-HN', { maximumFractionDigits: 0 });
  const fmt1 = new Intl.NumberFormat('es-HN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const fmt2 = new Intl.NumberFormat('es-HN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function calcularEstadisticas(lista) {
    const num = v => (Number.isFinite(v) ? v : 0);
    return {
      proyectos: lista.filter(esProyecto).length,
      departamentos: new Set(lista.map(p => p.departamento)).size,
      potencia: lista
        .filter(p => esProyecto(p) && claveTipo(p) !== 'EE')
        .reduce((s, p) => s + num(p.potencia_kW), 0), // en kW
      co2: lista.filter(esProyecto).reduce((s, p) => s + num(p.co2Evitado_tAnio), 0),
      estudios: lista.reduce((s, p) => s + cantidad(p.estudios), 0),
      capacitaciones: lista.reduce((s, p) => s + cantidad(p.capacitaciones), 0),
      manuales: MANUALES.length,
    };
  }

  const FORMATO_STAT = {
    proyectos: v => fmtEntero.format(v),
    departamentos: v => fmtEntero.format(v),
    // Con menos de 1 MW se muestran 2 decimales (0.06 en vez de 0.1)
    // kW si es menos de 1 MW; si no, MW con un decimal (la unidad la pone actualizarEstadisticas)
    // (la unidad depende del valor final, así no cambia a media animación)
    potencia: v => (v <= 0 ? '0' : (valoresStat.potencia || 0) < 1000 ? fmtEntero.format(v) : fmt1.format(v / 1000)),
    co2: v => fmtEntero.format(v),
    estudios: v => fmtEntero.format(v),
    capacitaciones: v => fmtEntero.format(v),
    manuales: v => fmtEntero.format(v),
  };

  // Animación de conteo desde el valor anterior hasta el nuevo
  function animarNumero(clave, destino) {
    const el = statEls[clave];
    if (!el) return;
    const desde = valoresStat[clave] || 0;
    valoresStat[clave] = destino;
    const ms = dur(900);
    if (!ms || desde === destino) { el.textContent = FORMATO_STAT[clave](destino); return; }
    const inicio = performance.now();
    const paso = ahora => {
      if (valoresStat[clave] !== destino) return; // llegó otro filtro: se abandona
      const t = Math.min(1, (ahora - inicio) / ms);
      el.textContent = FORMATO_STAT[clave](desde + (destino - desde) * EASE(t));
      if (t < 1) requestAnimationFrame(paso);
    };
    requestAnimationFrame(paso);
  }

  // Puntos (uno por proyecto, agrupados por programa) y tramos (uno por
  // departamento, de occidente a oriente), con los mismos colores del mapa
  function crearMarcas(idCaja, items, color) {
    const caja = document.getElementById(idCaja);
    return items.map(item => {
      const el = document.createElement('i');
      el.style.setProperty('--c', color(item));
      caja.append(el);
      return { item, el };
    });
  }

  const puntosStat = crearMarcas('stat-puntos',
    PROGRAMAS.flatMap(g => marcadores.filter(m => m.p.programa === g.nombre && esProyecto(m.p))),
    m => colorProyecto(m.p));

  const centroX = path => { const b = path.getBBox(); return b.x + b.width / 2; };
  const tramosStat = crearMarcas('stat-tramos',
    Object.keys(DEPTOS).sort((a, b) => centroX(DEPTOS[a]) - centroX(DEPTOS[b])),
    nombre => getComputedStyle(DEPTOS[nombre]).fill);
  document.getElementById('stat-total-deptos').textContent = tramosStat.length;

  function actualizarEstadisticas() {
    const visibles = marcadores.filter(m => !m.oculto).map(m => m.p);
    const datos = calcularEstadisticas(visibles);
    Object.keys(datos).forEach(k => animarNumero(k, datos[k]));
    document.getElementById('stat-unidad-potencia').textContent = datos.potencia < 1000 ? 'kW' : 'MW';
    document.getElementById('stat-txt-proyectos').textContent = datos.proyectos === 1 ? 'proyecto' : 'proyectos';
    document.getElementById('stat-txt-estudios').textContent = datos.estudios === 1 ? 'asistencia técnica' : 'asistencias técnicas';
    document.getElementById('stat-txt-capacitaciones').textContent = datos.capacitaciones === 1 ? 'capacitación' : 'capacitaciones';
    document.getElementById('stat-txt-manuales').textContent = datos.manuales === 1 ? 'documento' : 'documentos';

    const conProyectos = new Set(visibles.map(p => p.departamento));
    puntosStat.forEach(({ item, el }) => el.classList.toggle('apagado', item.oculto));
    tramosStat.forEach(({ item, el }) => el.classList.toggle('apagado', !conProyectos.has(item)));
  }

  /* ---------------------------------------------------------------------
     Tooltip: HTML flotante que sigue al punto (no al cursor)
     --------------------------------------------------------------------- */
  const tooltip = document.getElementById('tooltip');
  const ttTitulo = tooltip.querySelector('.tt-titulo');
  const ttLugar = tooltip.querySelector('.tt-lugar');
  let ttElemento = null;       // <g> al que está anclado el tooltip

  function mostrarTooltip(obj) {
    if (obj.el === anclaPanel) return; // ya se ve su lista
    if (obj === oficina) {
      ttTitulo.textContent = `Documentos descargables (${MANUALES.length}) · clic para ver lista`;
      ttLugar.textContent = obj.nombre;
      tooltip.style.setProperty('--c', 'var(--red)');
    } else {
      ttTitulo.textContent = obj.p.nombre;
      ttLugar.textContent = [obj.p.programa, obj.p.ubicacion].filter(Boolean).join(' · ');
      tooltip.style.setProperty('--c', colorProyecto(obj.p));
    }
    tooltip.classList.add('visible');
    ttElemento = obj.el;
    posicionarTooltip();
  }

  function ocultarTooltip() {
    tooltip.classList.remove('visible');
    ttElemento = null;
  }

  // Encima del punto y centrado; si no cabe arriba va abajo, y nunca se
  // sale por los lados (margen de 8 px con el borde de la ventana)
  function posicionarTooltip() {
    if (!ttElemento) return;
    const punto = ttElemento.querySelector('.marker-dot').getBoundingClientRect();
    const tt = tooltip.getBoundingClientRect();
    const margen = 8, sep = 10;
    const cx = punto.left + punto.width / 2;
    let left = cx - tt.width / 2;
    let top = punto.top - tt.height - sep;
    if (top < margen) top = punto.bottom + sep;
    left = Math.max(margen, Math.min(left, window.innerWidth - tt.width - margen));
    top = Math.min(top, window.innerHeight - tt.height - margen);
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  }

  /* ---------------------------------------------------------------------
     9. Ficha (modal): referencias y carrusel de fotos
     --------------------------------------------------------------------- */
  const overlay = document.getElementById('modal-overlay');
  const modalBox = document.getElementById('modal-box');
  const modalInfo = document.getElementById('modal-info');
  const modalNombre = document.getElementById('modal-nombre');
  const modalLugar = document.getElementById('modal-lugar');
  const modalResumen = document.getElementById('modal-resumen');
  const modalFecha = document.getElementById('modal-fecha');
  const modalClose = document.getElementById('modal-close');
  const slidesBox = document.getElementById('carrusel-slides');
  const dotsBox = document.getElementById('carrusel-dots');
  const btnPrev = document.getElementById('carrusel-prev');
  const btnNext = document.getElementById('carrusel-next');
  const carrusel = document.getElementById('carrusel');
  const modalMedia = document.getElementById('modal-media');
  const visor = document.getElementById('visor');
  const visorImg = document.getElementById('visor-img');
  const visorClose = document.getElementById('visor-close');

  const INTERVALO_CARRUSEL = 2500; // ms entre imágenes
  let carruselTimer = null;
  let slideActual = 0;
  let totalSlides = 0;
  let cargaGaleria = 0;        // invalida cargas de fotos de una ficha anterior

  function mostrarSlide(i) {
    slidesBox.querySelectorAll('img').forEach((img, n) => img.classList.toggle('activa', n === i));
    dotsBox.querySelectorAll('.dot').forEach((dot, n) => dot.classList.toggle('activa', n === i));
    slideActual = i;
  }

  function detenerCarrusel() {
    clearInterval(carruselTimer);
    carruselTimer = null;
  }

  function programarCarrusel(total) {
    detenerCarrusel();
    if (total < 2) return;
    carruselTimer = setInterval(() => mostrarSlide((slideActual + 1) % total), INTERVALO_CARRUSEL);
  }

  function iniciarCarrusel(rutas, nombre) {
    slidesBox.innerHTML = '';
    dotsBox.innerHTML = '';
    totalSlides = rutas.length;
    btnPrev.hidden = btnNext.hidden = totalSlides < 2;
    rutas.forEach((src, i) => {
      const img = document.createElement('img');
      img.src = src;
      img.alt = `${nombre} (imagen ${i + 1})`;
      img.addEventListener('click', () => abrirVisor(img));
      slidesBox.appendChild(img);
      if (rutas.length > 1) {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'dot';
        dot.setAttribute('aria-label', `Ver imagen ${i + 1}`);
        dot.addEventListener('click', () => {
          mostrarSlide(i);
          programarCarrusel(rutas.length);
        });
        dotsBox.appendChild(dot);
      }
    });
    if (rutas.length) {
      mostrarSlide(0);
      programarCarrusel(rutas.length);
    }
  }

  function pasarSlide(paso) {
    if (totalSlides < 2) return;
    mostrarSlide((slideActual + paso + totalSlides) % totalSlides);
    programarCarrusel(totalSlides);
  }

  btnPrev.addEventListener('click', () => pasarSlide(-1));
  btnNext.addEventListener('click', () => pasarSlide(1));

  // Pausa mientras el cursor está sobre la galería
  carrusel.addEventListener('mouseenter', detenerCarrusel);
  carrusel.addEventListener('mouseleave', () => { if (abierto && !visorAbierto()) programarCarrusel(totalSlides); });

  // Galería: primero se comprueba qué fotos cargan; las rutas rotas se
  // omiten y, si no queda ninguna, la sección no se muestra.
  function prepararGaleria(p) {
    const id = ++cargaGaleria;
    detenerCarrusel();
    slidesBox.innerHTML = '';
    dotsBox.innerHTML = '';
    modalMedia.hidden = true;
    const rutas = (Array.isArray(p.imagenes) ? p.imagenes : []).filter(s => typeof s === 'string' && s.trim());
    if (!rutas.length) return;
    Promise.all(rutas.map(src => new Promise(ok => {
      const img = new Image();
      img.onload = () => ok(src);
      img.onerror = () => { console.warn(`[mapa] Imagen no encontrada: ${src}`); ok(null); };
      img.src = src;
    }))).then(res => {
      const validas = res.filter(Boolean);
      if (id !== cargaGaleria || !abierto || !validas.length) return;
      modalMedia.hidden = false;
      iniciarCarrusel(validas, p.nombre);
    });
  }

  // Foto ampliada a pantalla completa
  const visorAbierto = () => !visor.hidden;

  function abrirVisor(img) {
    detenerCarrusel();
    visorImg.src = img.src;
    visorImg.alt = img.alt;
    visor.hidden = false;
    visorClose.focus({ preventScroll: true });
  }

  function cerrarVisor() {
    if (!visorAbierto()) return;
    visor.hidden = true;
    visorImg.removeAttribute('src');
    if (abierto && !carrusel.matches(':hover')) programarCarrusel(totalSlides);
  }

  visorClose.addEventListener('click', cerrarVisor);
  visor.addEventListener('click', e => { if (e.target === visor) cerrarVisor(); });

  /* ---------------------------------------------------------------------
     Ficha del proyecto
     ---------------------------------------------------------------------
     Funciona completa sin fotos: si `imagenes` está vacío la ficha es de
     una sola columna; si tiene fotos, aparece el carrusel a la derecha.
     Indicadores, gráficos, descripción y galería solo aparecen si hay datos;
     en la ficha técnica solo aparecen las filas que tienen información.
     --------------------------------------------------------------------- */
  const modalChips = document.getElementById('modal-chips');
  const fichaKpis = document.getElementById('ficha-kpis');
  const fichaTecnica = document.getElementById('ficha-tecnica');

  const fmtNum = (v, dec = 1) => new Intl.NumberFormat('es-HN', { maximumFractionDigits: dec }).format(v);
  const tieneValor = v => Number.isFinite(v) && v > 0;

  // Unidades automáticas: kW → MW; kWh → MWh → GWh
  function formatoPotencia(kW) {
    return kW >= 1000 ? { v: fmtNum(kW / 1000), u: 'MW' } : { v: fmtNum(kW), u: 'kW' };
  }

  function formatoEnergia(kWh) {
    if (kWh >= 1e6) return { v: fmtNum(kWh / 1e6), u: 'GWh/año' };
    if (kWh >= 1e3) return { v: fmtNum(kWh / 1e3), u: 'MWh/año' };
    return { v: fmtNum(kWh), u: 'kWh/año' };
  }

  // Dinero con separador de miles (la moneda está pendiente de confirmar en los datos)
  function formatoDinero(v) {
    return { v: fmtNum(v, 0), u: '' };
  }

  // Texto libre: se muestra tal cual viene en los datos
  const textoFecha = p => (typeof p.fecha === 'string' ? p.fecha.trim() : '');
  const tieneTexto = v => typeof v === 'string' && v.trim() !== '';

  function etiquetaEnergia(p) {
    const t = claveTipo(p);
    return t === 'EE' ? 'Energía ahorrada' : t === 'ER+EE' ? 'Energía anual' : 'Energía generada';
  }

  function crearChip(texto, clase) {
    const s = document.createElement('span');
    s.className = `chip ${clase || ''}`;
    s.textContent = texto;
    return s;
  }

  // "Proyecto 4E" + fase "4E-III" → "Proyecto 4E · Fase III" (sin repetir 4E)
  function etiquetaPrograma(p) {
    const fase = String(p.fase || '').trim().replace(/^4E[\s-]*/i, '');
    return [p.programa, fase ? `Fase ${fase}` : ''].filter(Boolean).join(' · ');
  }

  function rellenarEncabezado(p) {
    modalLugar.textContent = p.ubicacion || p.departamento || '';
    modalNombre.textContent = p.nombre;
    modalChips.replaceChildren();
    if (p.programa) {
      const chip = crearChip(etiquetaPrograma(p), 'chip-proyecto');
      chip.style.setProperty('--c', colorProyecto(p));
      chip.prepend(Object.assign(document.createElement('span'), { className: 'chip-dot' }));
      modalChips.append(chip);
    }
    const tipo = claveTipo(p);
    if (tipo) modalChips.append(crearChip(`${tipo} · ${TIPOS[tipo]}`, 'chip-dato'));
    if (p.servicio) modalChips.append(crearChip(p.servicio, 'chip-dato'));
    modalFecha.textContent = textoFecha(p);
  }

  function rellenarKpis(p) {
    const kpis = [
      { etiqueta: 'Potencia instalada', valor: p.potencia_kW, formato: formatoPotencia },
      { etiqueta: etiquetaEnergia(p), valor: p.energiaAnual_kWh, formato: formatoEnergia },
      { etiqueta: 'Emisiones evitadas', valor: p.co2Evitado_tAnio, formato: v => ({ v: fmtNum(v), u: 'tCO₂eq/año' }) },
      { etiqueta: 'Inversión GIZ', valor: p.inversionGIZ, formato: formatoDinero },
      { etiqueta: 'Inversión socio', valor: p.inversionSocio, formato: formatoDinero },
    ];
    // Solo se muestran los indicadores que tienen dato; si no hay ninguno
    // (ej. capacitaciones o estudios de viabilidad) se oculta todo el bloque.
    const conDato = kpis.filter(k => tieneValor(k.valor));
    fichaKpis.hidden = !conDato.length;
    fichaKpis.dataset.n = conDato.length; // para repartir las filas sin huecos (CSS)
    fichaKpis.replaceChildren(...conDato.map(k => {
      const div = document.createElement('div');
      div.className = 'kpi';
      const f = k.formato(k.valor);
      div.innerHTML = '<span class="kpi-label"></span><span class="kpi-valor"></span>';
      div.querySelector('.kpi-label').textContent = k.etiqueta;
      const valor = div.querySelector('.kpi-valor');
      valor.textContent = f.v;
      if (f.u) valor.append(Object.assign(document.createElement('small'), { textContent: ` ${f.u}` }));
      return div;
    }));
  }

  // Descripción en párrafos (separados por línea en blanco); si no hay,
  // un bloque discreto con las observaciones como resumen
  // Si no hay descripción se usan las observaciones; si tampoco hay, la
  // sección completa se oculta (sin textos de "pendiente").
  function rellenarDescripcion(p) {
    const hayDescripcion = tieneTexto(p.descripcion);
    const texto = hayDescripcion ? p.descripcion : (tieneTexto(p.observaciones) ? p.observaciones : '');
    modalResumen.replaceChildren();
    modalResumen.classList.remove('placeholder');
    modalResumen.closest('section').hidden = !texto;
    String(texto).split(/\n\s*\n/)
      .map(s => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .forEach(s => {
        const el = document.createElement('p');
        el.textContent = s;
        modalResumen.append(el);
      });
    modalResumen.scrollTop = 0;
  }

  // Pares clave–valor: las filas sin dato no se muestran; si no queda
  // ninguna, se oculta la sección completa.
  function rellenarFichaTecnica(p) {
    const socios = Array.isArray(p.socios) ? p.socios.filter(Boolean).join(', ') : (p.socios || '');
    const beneficiarios = Array.isArray(p.beneficiarios) ? p.beneficiarios.join(', ') : p.beneficiarios;
    // Programa, tipo, tipo de trabajo, ubicación y fecha ya están en el encabezado
    const filas = [
      { k: 'Estado', v: p.estado },
      { k: 'Departamento', v: p.departamento },
      { k: 'Socios', v: socios },
      { k: 'Beneficiarios', v: beneficiarios != null ? String(beneficiarios).trim() : '' },
      { k: 'Potencia previa', v: tieneValor(p.potenciaPrevia_kW) ? (f => `${f.v} ${f.u}`)(formatoPotencia(p.potenciaPrevia_kW)) : '' },
      { k: 'Observaciones', v: tieneTexto(p.descripcion) ? p.observaciones : '' },
    ];
    fichaTecnica.replaceChildren();
    filas.forEach(f => {
      if (!f.v) return;
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = f.k;
      dd.textContent = f.v;
      fichaTecnica.append(dt, dd);
    });
    fichaTecnica.closest('section').hidden = !fichaTecnica.children.length;
  }

  // Componentes del proyecto en tarjetas: tipo, cifras y una barra con su
  // parte de la energía total del proyecto. Se oculta si no hay componentes.
  const fichaComponentes = document.getElementById('ficha-componentes');
  const listaComponentes = document.getElementById('componentes-lista');
  const COLOR_TIPO = { ER: '#1F7A36', EE: '#0A84E0' };

  function rellenarComponentes(p) {
    const comps = (Array.isArray(p.componentes) ? p.componentes : []).filter(c => c && c.nombre);
    fichaComponentes.hidden = !comps.length;
    listaComponentes.replaceChildren();
    if (!comps.length) return;
    const totalEnergia = comps.reduce((s, c) => s + (tieneValor(c.energiaAnual_kWh) ? c.energiaAnual_kWh : 0), 0);
    comps.forEach(c => {
      const card = document.createElement('article');
      card.className = 'comp-card';
      card.style.setProperty('--c', COLOR_TIPO[c.tipo] || 'var(--petrol)');
      const cab = document.createElement('header');
      cab.className = 'comp-cab';
      cab.append(Object.assign(document.createElement('h5'), { textContent: c.nombre }));
      if (c.tipo) cab.append(Object.assign(document.createElement('span'), { className: 'comp-tipo', textContent: c.tipo }));
      card.append(cab);

      if (tieneValor(c.energiaAnual_kWh)) {
        const f = formatoEnergia(c.energiaAnual_kWh);
        const v = document.createElement('p');
        v.className = 'comp-valor';
        v.textContent = f.v;
        v.append(Object.assign(document.createElement('small'), { textContent: ` ${f.u}` }));
        card.append(v);
        if (totalEnergia > 0) {
          const pct = (c.energiaAnual_kWh / totalEnergia) * 100;
          const barra = document.createElement('div');
          barra.className = 'comp-barra';
          barra.title = `${fmtNum(pct, 1)} % de la energía del proyecto`;
          barra.innerHTML = '<i></i>';
          barra.firstChild.style.width = `${Math.max(pct, 1.5)}%`;
          const nota = Object.assign(document.createElement('span'), { className: 'comp-pct', textContent: `${fmtNum(pct, 1)} % del total` });
          card.append(barra, nota);
        }
      }

      const datos = [
        c.tipo === 'ER' && tieneValor(c.potencia_kW) ? ['Potencia', (f => `${f.v} ${f.u}`)(formatoPotencia(c.potencia_kW))] : null,
        tieneValor(c.co2Evitado_tAnio) ? ['CO₂ evitado', `${fmtNum(c.co2Evitado_tAnio)} t/año`] : null,
        tieneValor(c.inversionGIZ) ? ['Inversión GIZ', formatoDinero(c.inversionGIZ).v] : null,
        tieneValor(c.inversionSocio) ? ['Inversión socio', formatoDinero(c.inversionSocio).v] : null,
      ].filter(Boolean);
      if (datos.length) {
        const dl = document.createElement('dl');
        dl.className = 'comp-datos';
        datos.forEach(([k, v]) => {
          const fila = document.createElement('div');
          fila.append(Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: v }));
          dl.append(fila);
        });
        card.append(dl);
      }
      listaComponentes.append(card);
    });
  }

  // Estudio ambiental: `estudioAmbiental` puede ser texto o { titulo, texto }.
  // Párrafos separados por línea en blanco. Sin dato, la sección se oculta.
  const fichaAmbiental = document.getElementById('ficha-ambiental');
  const textoAmbiental = document.getElementById('ambiental-texto');

  function rellenarAmbiental(p) {
    const e = p.estudioAmbiental;
    const texto = typeof e === 'string' ? e : (e && e.texto) || '';
    const titulo = (e && typeof e === 'object' && e.titulo) || 'Estudio ambiental';
    fichaAmbiental.hidden = !tieneTexto(texto);
    fichaAmbiental.querySelector('h4').textContent = titulo;
    textoAmbiental.replaceChildren(...String(texto).split(/\n\s*\n/)
      .map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
      .map(s => Object.assign(document.createElement('p'), { textContent: s })));
  }

  function rellenarFicha(p) {
    rellenarEncabezado(p);
    rellenarKpis(p);
    rellenarDescripcion(p);
    rellenarFichaTecnica(p);
    rellenarVideo(p);
    rellenarComponentes(p);
    rellenarAmbiental(p);
    modalInfo.scrollTop = 0;
    prepararGraficos(p);
  }

  /* ---------------------------------------------------------------------
     Gráficos de la ficha (Chart.js 4, copia local en js/chart.umd.min.js)
     ---------------------------------------------------------------------
     Pestañas "Potencia · Inversión · Comparación"; solo aparecen las que
     tienen datos. Si ninguna tiene, la sección completa se oculta (también
     si no hay conexión y Chart.js no cargó). Las instancias se destruyen al
     cambiar de pestaña y al cerrar la ficha para no acumular memoria.
     --------------------------------------------------------------------- */
  const seccionGraficos = document.getElementById('ficha-graficos');
  const grafTabs = document.getElementById('graf-tabs');
  const grafPanel = document.getElementById('graf-panel');
  let graficos = [];           // instancias de Chart activas
  let pestanas = [];           // pestañas disponibles para el proyecto abierto
  let pestanaActiva = null;

  const cssVar = nombre => getComputedStyle(document.documentElement).getPropertyValue(nombre).trim();
  const GRIS_BARRA = 'rgba(22, 50, 74, 0.18)';

  // Nombre partido en renglones para los ejes (Chart.js acepta un arreglo)
  function enRenglones(s, max = 34) {
    return s.split(' ').reduce((lineas, palabra) => {
      const ultima = lineas[lineas.length - 1];
      if (ultima && ultima.length + 1 + palabra.length <= max) lineas[lineas.length - 1] = `${ultima} ${palabra}`;
      else lineas.push(palabra);
      return lineas;
    }, []);
  }

  // ¿Qué pestañas tienen datos para este proyecto?
  function pestanasDisponibles(p) {
    const lista = [];
    const comps = (p.componentes || []).filter(c => c && tieneValor(c.energiaAnual_kWh));
    if (comps.length > 1) {
      lista.push({ id: 'componentes', titulo: 'Componentes', dibujar: dibujarComponentes });
    }
    if (tieneValor(p.potenciaPrevia_kW) && tieneValor(p.potencia_kW)) {
      lista.push({ id: 'potencia', titulo: 'Potencia', dibujar: dibujarPotencia });
    }
    if (tieneValor(p.inversionGIZ) || tieneValor(p.inversionSocio)) {
      lista.push({ id: 'inversion', titulo: 'Inversión', dibujar: dibujarInversion });
    }
    const pares = PROYECTOS.filter(o => o.programa === p.programa);
    const comparable = campo => tieneValor(p[campo]) && pares.filter(o => tieneValor(o[campo])).length > 1;
    if (comparable('energiaAnual_kWh') || comparable('co2Evitado_tAnio')) {
      lista.push({ id: 'comparacion', titulo: 'Comparación', dibujar: dibujarComparacion });
    }
    return lista;
  }

  function prepararGraficos(p) {
    destruirGraficos();
    pestanas = window.Chart ? pestanasDisponibles(p) : [];
    seccionGraficos.hidden = !pestanas.length;
    grafTabs.replaceChildren();
    grafPanel.replaceChildren();
    if (!pestanas.length) return;

    // Tipografía y colores comunes, tomados de las variables CSS
    Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    Chart.defaults.font.size = 11;
    Chart.defaults.color = cssVar('--text-muted');
    Chart.defaults.animation.duration = dur(700);

    pestanas.forEach((t, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'graf-tab';
      b.textContent = t.titulo;
      b.setAttribute('role', 'tab');
      b.id = `graf-tab-${t.id}`;
      b.addEventListener('click', () => seleccionarPestana(t, p));
      b.addEventListener('keydown', e => {
        // Flechas para moverse entre pestañas
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + pestanas.length) % pestanas.length;
        seleccionarPestana(pestanas[j], p);
        grafTabs.children[j].focus();
      });
      grafTabs.append(b);
    });
    grafTabs.hidden = pestanas.length < 2; // un solo gráfico: sin botón de pestaña
    pestanaActiva = pestanas[0];
    marcarPestana();
    grafPanel._proyecto = p;
  }

  function marcarPestana() {
    [...grafTabs.children].forEach((b, i) => {
      const activa = pestanas[i] === pestanaActiva;
      b.classList.toggle('activa', activa);
      b.setAttribute('aria-selected', String(activa));
      b.tabIndex = activa ? 0 : -1;
    });
    if (pestanaActiva) grafPanel.setAttribute('aria-labelledby', `graf-tab-${pestanaActiva.id}`);
  }

  function seleccionarPestana(t, p) {
    pestanaActiva = t;
    marcarPestana();
    dibujarPestana(p);
  }

  // Se llama cuando la ficha ya es visible, para que se vea la animación de entrada
  function dibujarPestana(p) {
    p = p || grafPanel._proyecto;
    if (!pestanaActiva || !p) return;
    destruirGraficos();
    grafPanel.replaceChildren();
    pestanaActiva.dibujar(p);
  }

  function destruirGraficos() {
    graficos.forEach(g => g.destroy());
    graficos = [];
  }

  // Lienzo con alto fijo dentro del panel (Chart.js responsive ocupa el ancho)
  function lienzo(alto, titulo) {
    const fig = document.createElement('figure');
    fig.className = 'graf-figura';
    if (titulo) {
      const cap = document.createElement('figcaption');
      cap.textContent = titulo;
      fig.append(cap);
    }
    const caja = document.createElement('div');
    caja.className = 'graf-lienzo';
    caja.style.height = `${alto}px`;
    const canvas = document.createElement('canvas');
    caja.append(canvas);
    fig.append(caja);
    grafPanel.append(fig);
    return { canvas, caja, fig };
  }

  const ejeSuave = {
    grid: { color: 'rgba(22, 50, 74, 0.07)' },
    border: { display: false },
  };

  // 1. Antes vs. después (barras horizontales)
  function dibujarPotencia(p) {
    const enMW = Math.max(p.potenciaPrevia_kW, p.potencia_kW) >= 1000;
    const k = enMW ? 1000 : 1, u = enMW ? 'MW' : 'kW';
    const { canvas } = lienzo(130, `Potencia antes y después (${u})`);
    graficos.push(new Chart(canvas, {
      type: 'bar',
      data: {
        labels: ['Antes', 'Después'],
        datasets: [{
          data: [p.potenciaPrevia_kW / k, p.potencia_kW / k],
          backgroundColor: [GRIS_BARRA, colorProyecto(p)],
          borderRadius: 4,
          barThickness: 22,
        }],
      },
      options: {
        indexAxis: 'y',
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: c => ` ${fmtNum(c.raw, 2)} ${u}` } },
        },
        scales: {
          x: { ...ejeSuave, beginAtZero: true, ticks: { callback: v => fmtNum(v, 1) } },
          y: { grid: { display: false }, border: { display: false }, ticks: { color: cssVar('--text'), font: { weight: 600 } } },
        },
      },
    }));
  }

  // 2. Inversión (dona) con el total en el centro
  function dibujarInversion(p) {
    const giz = tieneValor(p.inversionGIZ) ? p.inversionGIZ : 0;
    const socio = tieneValor(p.inversionSocio) ? p.inversionSocio : 0;
    const total = giz + socio;
    const { canvas, caja } = lienzo(170, 'Inversión por aportante');
    caja.classList.add('graf-dona');
    const centro = document.createElement('div');
    centro.className = 'graf-centro';
    centro.innerHTML = '<strong></strong><span>Total</span>';
    centro.querySelector('strong').textContent = fmtNum(total, 0);
    caja.append(centro);
    graficos.push(new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels: ['GIZ', 'Socio'],
        datasets: [{
          data: [giz, socio],
          backgroundColor: [cssVar('--petrol'), cssVar('--gold')],
          borderColor: '#fff',
          borderWidth: 2,
          hoverOffset: 4,
        }],
      },
      options: {
        maintainAspectRatio: false,
        cutout: '70%',
        layout: { padding: { right: 8 } },
        plugins: {
          legend: {
            position: 'right',
            labels: {
              color: cssVar('--text'),
              usePointStyle: true,
              pointStyle: 'circle',
              boxWidth: 8,
              // Leyenda con monto y porcentaje
              generateLabels: chart => Chart.overrides.doughnut.plugins.legend.labels.generateLabels(chart).map(l => {
                const v = chart.data.datasets[0].data[l.index];
                l.text = `${l.text}: ${fmtNum(v, 0)} (${total ? fmtNum((v / total) * 100, 1) : 0} %)`;
                return l;
              }),
            },
          },
          tooltip: { callbacks: { label: c => ` ${fmtNum(c.raw, 0)} (${total ? fmtNum((c.raw / total) * 100, 1) : 0} %)` } },
        },
      },
    }));
    // El total se centra en el anillo (no en todo el lienzo, que incluye la leyenda)
    const g = graficos[graficos.length - 1];
    const centrar = () => {
      const a = g.chartArea;
      if (!a) return;
      centro.style.left = `${(a.left + a.right) / 2}px`;
      centro.style.top = `${(a.top + a.bottom) / 2}px`;
    };
    centrar();
    g.options.onResize = () => requestAnimationFrame(centrar);
  }

  // 0. Componentes: energía y CO₂ por componente (dona) e inversión
  //    GIZ/socio por componente (barras apiladas)
  function dibujarComponentes(p) {
    const comps = (p.componentes || []).filter(c => c && c.nombre);
    const paleta = ['#1F7A36', '#F36728', '#0A84E0', '#D4A017', '#7B3FA8', '#14D3C5'];
    const colores = comps.map((c, i) => paleta[i % paleta.length]);

    // Dona de energía con el total al centro
    const conEnergia = comps.filter(c => tieneValor(c.energiaAnual_kWh));
    const total = conEnergia.reduce((s, c) => s + c.energiaAnual_kWh, 0);
    const { canvas, caja } = lienzo(180, 'Energía anual por componente');
    caja.classList.add('graf-dona');
    const centro = document.createElement('div');
    centro.className = 'graf-centro';
    centro.innerHTML = '<strong></strong><span></span>';
    const ft = formatoEnergia(total);
    centro.querySelector('strong').textContent = ft.v;
    centro.querySelector('span').textContent = ft.u;
    caja.append(centro);
    graficos.push(new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels: conEnergia.map(c => c.nombre),
        datasets: [{
          data: conEnergia.map(c => c.energiaAnual_kWh),
          backgroundColor: conEnergia.map(c => colores[comps.indexOf(c)]),
          borderColor: '#fff',
          borderWidth: 2,
          hoverOffset: 6,
        }],
      },
      options: {
        maintainAspectRatio: false,
        cutout: '66%',
        layout: { padding: { right: 8 } },
        plugins: {
          legend: {
            position: 'right',
            labels: {
              color: cssVar('--text'),
              usePointStyle: true,
              pointStyle: 'circle',
              boxWidth: 8,
              generateLabels: chart => Chart.overrides.doughnut.plugins.legend.labels.generateLabels(chart).map(l => {
                const v = chart.data.datasets[0].data[l.index];
                l.text = `${l.text}: ${total ? fmtNum((v / total) * 100, 1) : 0} %`;
                return l;
              }),
            },
          },
          tooltip: {
            callbacks: {
              label: c => {
                const comp = conEnergia[c.dataIndex];
                const f = formatoEnergia(c.raw);
                const co2 = tieneValor(comp.co2Evitado_tAnio) ? ` · ${fmtNum(comp.co2Evitado_tAnio)} tCO₂eq/año` : '';
                return ` ${f.v} ${f.u} (${fmtNum((c.raw / total) * 100, 1)} %)${co2}`;
              },
            },
          },
        },
      },
    }));
    const g = graficos[graficos.length - 1];
    const centrar = () => {
      const a = g.chartArea;
      if (!a) return;
      centro.style.left = `${(a.left + a.right) / 2}px`;
      centro.style.top = `${(a.top + a.bottom) / 2}px`;
    };
    centrar();
    g.options.onResize = () => requestAnimationFrame(centrar);

    // Inversión por componente (GIZ + socio apilados)
    const conInversion = comps.filter(c => tieneValor(c.inversionGIZ) || tieneValor(c.inversionSocio));
    if (!conInversion.length) return;
    const { canvas: c2 } = lienzo(34 * conInversion.length + 46, 'Inversión por componente');
    graficos.push(new Chart(c2, {
      type: 'bar',
      data: {
        labels: conInversion.map(c => c.nombre),
        datasets: [
          { label: 'GIZ', data: conInversion.map(c => c.inversionGIZ || 0), backgroundColor: cssVar('--petrol'), borderRadius: 4, barThickness: 16 },
          { label: 'Socio', data: conInversion.map(c => c.inversionSocio || 0), backgroundColor: cssVar('--gold'), borderRadius: 4, barThickness: 16 },
        ],
      },
      options: {
        indexAxis: 'y',
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'top', align: 'end', labels: { color: cssVar('--text'), usePointStyle: true, pointStyle: 'circle', boxWidth: 8 } },
          tooltip: { callbacks: { label: c => ` ${c.dataset.label}: ${fmtNum(c.raw, 0)}` } },
        },
        scales: {
          x: { ...ejeSuave, stacked: true, beginAtZero: true, ticks: { maxTicksLimit: 5, callback: v => (v >= 1e3 ? `${fmtNum(v / 1e3)} k` : fmtNum(v)) } },
          y: { stacked: true, grid: { display: false }, border: { display: false }, ticks: { color: cssVar('--text'), font: { weight: 600 } } },
        },
      },
    }));
  }

  // 3. Contexto: este proyecto frente al resto de su programa.
  //    Dos gráficos separados (energía y emisiones tienen escalas distintas).
  //    Escala logarítmica cuando la diferencia es enorme (ej. SOPOSA, 248 GWh).
  function dibujarComparacion(p) {
    const pares = PROYECTOS.filter(o => o.programa === p.programa);
    const metricas = [
      { campo: 'energiaAnual_kWh', titulo: 'Energía anual', formato: v => (f => `${f.v} ${f.u}`)(formatoEnergia(v)) },
      { campo: 'co2Evitado_tAnio', titulo: 'Emisiones evitadas (tCO₂eq/año)', formato: v => `${fmtNum(v)} t` },
    ];
    metricas.forEach(met => {
      const filas = pares.filter(o => tieneValor(o[met.campo])).sort((a, b) => b[met.campo] - a[met.campo]);
      if (filas.length < 2 || !tieneValor(p[met.campo])) return;
      const valores = filas.map(o => o[met.campo]);
      const log = Math.max(...valores) / Math.min(...valores) > 50;
      const { canvas } = lienzo(34 * filas.length + 34, `${met.titulo} · ${p.programa}${log ? ' (escala logarítmica)' : ''}`);
      graficos.push(new Chart(canvas, {
        type: 'bar',
        data: {
          labels: filas.map(o => enRenglones(o.nombre)),
          datasets: [{
            data: valores,
            backgroundColor: filas.map(o => (o.id === p.id ? colorProyecto(p) : GRIS_BARRA)),
            borderRadius: 4,
            barThickness: 16,
          }],
        },
        options: {
          indexAxis: 'y',
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                title: items => filas[items[0].dataIndex].nombre,
                label: c => ` ${met.formato(c.raw)}`,
              },
            },
          },
          scales: {
            x: {
              ...ejeSuave,
              type: log ? 'logarithmic' : 'linear',
              beginAtZero: !log,
              ticks: {
                maxTicksLimit: 5,
                callback: v => {
                  // En escala log solo se rotulan las potencias de 10
                  if (log && !/^10*$/.test(String(Math.round(v)))) return '';
                  if (v >= 1e9) return `${fmtNum(v / 1e9)} G`;
                  if (v >= 1e6) return `${fmtNum(v / 1e6)} M`;
                  if (v >= 1e3) return `${fmtNum(v / 1e3)} k`;
                  return fmtNum(v);
                },
              },
            },
            y: {
              grid: { display: false },
              border: { display: false },
              ticks: {
                color: ctx => (filas[ctx.index] && filas[ctx.index].id === p.id ? cssVar('--text') : cssVar('--text-muted')),
                font: ctx => ({ weight: filas[ctx.index] && filas[ctx.index].id === p.id ? 700 : 400 }),
              },
            },
          },
        },
      }));
    });
  }

  /* ---------------------------------------------------------------------
     Abrir / cerrar un proyecto: coreografía de ≈ 800 ms
     ---------------------------------------------------------------------
     1. Las tarjetas laterales salen hacia los lados (CSS, body.ficha-abierta)
     2. El mapa hace zoom al departamento (animación del viewBox); los demás
        departamentos bajan a opacity .25 y el punto crece y pulsa
     3. La ficha entra con fade + leve escala
     Al cerrar, todo en orden inverso y se vuelve a la vista anterior.
     --------------------------------------------------------------------- */
  const RETARDO_FICHA = 380;   // ms entre el inicio del zoom y la entrada de la ficha
  const SALIDA_FICHA = 220;    // ms de la animación de salida de la ficha
  let abierto = null;          // { marcador, previo: {...} } mientras hay ficha

  // Zona de la pantalla que queda libre al lado de la ficha: ahí se encuadra
  // el departamento para que se siga viendo detrás del overlay.
  function focoLibre() {
    // offsetLeft/offsetWidth: posición final, sin la escala de entrada
    const caja = { left: modalBox.offsetLeft, width: modalBox.offsetWidth };
    const svgR = svg.getBoundingClientRect();
    const header = document.getElementById('topbar').getBoundingClientRect();
    const libreIzq = caja.left - 24;
    if (!caja.width || libreIzq < window.innerWidth * 0.3) return svgR; // móvil: ficha a pantalla completa
    const top = header.bottom + 16, bottom = window.innerHeight - 24;
    return { left: 24, top, width: libreIzq - 24, height: bottom - top };
  }

  function abrirProyecto(m) {
    if (abierto) return;
    ocultarTooltip();
    const p = m.p;
    abierto = { marcador: m, previo: { encuadre, depto: deptoActivo } };

    // La ficha se monta invisible para poder medir dónde va a quedar
    rellenarFicha(p);
    prepararGaleria(p);
    overlay.hidden = false;
    document.body.classList.add('ficha-abierta');
    svg.classList.add('ficha-activa');
    m.el.classList.add('activo');
    capaPuntos.append(m.el); // el seleccionado queda por encima de los demás

    const path = DEPTOS[p.departamento];
    if (path) {
      marcarDepto(path);
      irA({ caja: cajaConMargen(path.getBBox(), MARGEN_DEPTO), foco: focoLibre }, 820);
    }
    setTimeout(() => {
      if (!abierto || abierto.marcador !== m) return;
      overlay.classList.add('visible');
      modalClose.focus({ preventScroll: true });
      dibujarPestana(p); // gráfico con animación de entrada
    }, dur(RETARDO_FICHA));
  }

  /* Video de YouTube: el campo "video" acepta el enlace normal
     (youtu.be/ID o youtube.com/watch?v=ID). Se carga al abrir la ficha y se
     descarga al cerrarla, así el video deja de sonar. */
  const fichaVideo = document.getElementById('modal-video');
  const videoIframe = document.getElementById('video-iframe');
  const videoEnlace = document.getElementById('video-enlace');

  function idYoutube(url) {
    const m = String(url || '').match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/)([\w-]{11})/);
    return m ? m[1] : '';
  }

  function rellenarVideo(p) {
    const id = idYoutube(p.video);
    fichaVideo.hidden = !id;
    videoIframe.src = id ? `https://www.youtube-nocookie.com/embed/${id}?rel=0` : 'about:blank';
    videoEnlace.href = id ? `https://www.youtube.com/watch?v=${id}` : '#';
  }

  function cerrarProyecto() {
    if (!abierto) return;
    const { marcador, previo } = abierto;
    abierto = null;
    overlay.classList.remove('visible');
    marcador.el.classList.remove('activo');
    cargaGaleria++;   // descarta fotos que aún estén cargando
    cerrarVisor();
    detenerCarrusel();
    destruirGraficos();
    videoIframe.src = 'about:blank'; // detiene el video

    setTimeout(() => {
      if (abierto) return; // se abrió otro mientras tanto
      overlay.hidden = true;
      document.body.classList.remove('ficha-abierta');
      svg.classList.remove('ficha-activa');

      // Vuelve a la vista que había antes de abrir
      if (previo.depto) {
        marcarDepto(previo.depto);
        irA(previo.encuadre, 700);
      } else {
        vistaPais(700);
      }
      // El foco regresa al punto que abrió la ficha
      if (!marcador.oculto) marcador.el.focus({ preventScroll: true });
    }, dur(SALIDA_FICHA));
  }

  modalClose.addEventListener('click', cerrarProyecto);
  overlay.addEventListener('click', e => { if (e.target === overlay) cerrarProyecto(); });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (visorAbierto()) cerrarVisor();
      else if (abierto) cerrarProyecto();
      else if (!menuMas.hidden) cerrarMenuMas();
      else if (anclaPanel) cerrarPanel(true);
      else if (deptoActivo || nivelZoom() > 1.01) vistaPais();
      return;
    }
    // Foco atrapado dentro de la ficha mientras está abierta
    if (e.key === 'Tab' && visorAbierto()) {
      e.preventDefault(); visorClose.focus(); // el visor solo tiene el botón ×
      return;
    }
    if (e.key === 'Tab' && (abierto || anclaPanel)) {
      const caja = abierto ? modalBox : panelManuales;
      const focusables = [...caja.querySelectorAll('button, [href], [tabindex]:not([tabindex="-1"])')]
        .filter(el => !el.hidden && el.offsetParent !== null);
      if (!focusables.length) return;
      const primero = focusables[0], ultimo = focusables[focusables.length - 1];
      if (e.shiftKey && (document.activeElement === primero || !caja.contains(document.activeElement))) {
        e.preventDefault(); ultimo.focus();
      } else if (!e.shiftKey && (document.activeElement === ultimo || !caja.contains(document.activeElement))) {
        e.preventDefault(); primero.focus();
      }
    }
  });

  /* ---------------------------------------------------------------------
     10. Eventos de los puntos (delegados en la capa #points)
     --------------------------------------------------------------------- */
  function objetivoDesdeEvento(e) {
    const el = e.target.closest('.marker');
    if (!el) return null;
    return oficina && el === oficina.el ? oficina : marcadorPorId[el.dataset.id];
  }

  function activar(obj, porTeclado) {
    if (obj === oficina) {
      alternarPanel(oficina.el, porTeclado);
    } else {
      cerrarPanel(false);
      abrirProyecto(obj);
    }
  }

  capaPuntos.addEventListener('click', e => {
    const obj = objetivoDesdeEvento(e);
    if (obj) { e.stopPropagation(); ocultarTooltip(); activar(obj, false); }
  });

  // Tooltip con mouse (mouseover/mouseout burbujean, a diferencia de mouseenter)
  capaPuntos.addEventListener('mouseover', e => {
    const obj = objetivoDesdeEvento(e);
    if (obj) mostrarTooltip(obj);
  });
  capaPuntos.addEventListener('mouseout', e => {
    const desde = e.target.closest('.marker');
    if (desde && !desde.contains(e.relatedTarget)) ocultarTooltip();
  });

  // ...y con teclado (Tab)
  capaPuntos.addEventListener('focusin', e => {
    const obj = objetivoDesdeEvento(e);
    if (obj) mostrarTooltip(obj);
  });
  capaPuntos.addEventListener('focusout', ocultarTooltip);
  capaPuntos.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const obj = objetivoDesdeEvento(e);
    if (obj) { e.preventDefault(); activar(obj, true); }
  });

  /* ---------------------------------------------------------------------
     Arranque
     --------------------------------------------------------------------- */
  aplicarVista(vistaParaEncuadre(encuadre));
  aplicarFiltro({});
  repartirProgramas();
  const problemas = validarUbicaciones();
  if (DEBUG) iniciarDebug(problemas);
})();
