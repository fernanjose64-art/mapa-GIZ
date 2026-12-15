/* =======================================================================
   Visor de PDF en un modal, con PDF.js
   =======================================================================
   Cada página se dibuja en un <canvas>, sin el visor nativo del navegador.
   Uso: VisorPDF.abrir({ titulo, detalle, url, archivo })

   · PDF.js se descarga recién al abrir el primer manual (no frena el mapa).
   · Solo se dibujan las páginas cercanas a la zona visible; las lejanas
     liberan su canvas para no acumular memoria en documentos largos.
   ======================================================================= */
window.VisorPDF = (function () {
  'use strict';

  const CDN_PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/';

  const PX_POR_PUNTO = 96 / 72;   // 100 % de zoom = tamaño real de la página
  const ESCALA_MIN = 0.25;        // baja lo suficiente para que una página ancha entre en un móvil
  const ESCALA_MAX = 4;
  const PASO_ZOOM = 1.2;
  const ALTO_INICIAL = 1.6;       // la página abre con hasta 1.6 veces el alto visible
  const MARGEN_CARGA = '150%';    // cuánto antes de verse empieza a dibujarse una página
  const RENDERS_SIMULTANEOS = 2;
  const MAX_PIXELES = 16e6;       // límite de canvas seguro también en iOS
  const RETARDO_REDIBUJO = 150;   // ms de calma tras el zoom antes de redibujar nítido
  const TRANSICION = 180;         // ms, igual que en map.css

  const overlay = document.getElementById('pdf-overlay');
  const modal = document.getElementById('pdf-modal');
  const elTitulo = document.getElementById('pdf-titulo');
  const elDetalle = document.getElementById('pdf-detalle');
  const elPagina = document.getElementById('pdf-pagina');
  const elZoom = document.getElementById('pdf-zoom');
  const btnMenos = document.getElementById('pdf-zoom-menos');
  const btnMas = document.getElementById('pdf-zoom-mas');
  const btnAncho = document.getElementById('pdf-ancho');
  const btnDescarga = document.getElementById('pdf-descarga');
  const btnCerrar = document.getElementById('pdf-cerrar');
  const visor = document.getElementById('pdf-paginas');
  const lienzos = document.getElementById('pdf-lienzos');
  const aviso = document.getElementById('pdf-aviso');
  const progreso = document.getElementById('pdf-progreso');

  let pdfjs = null;            // promesa del módulo PDF.js
  let sesion = 0;              // invalida cargas de un documento anterior
  let tarea = null;            // carga en curso (getDocument)
  let doc = null;
  let paginas = [];
  let escala = 1;              // píxeles CSS por punto PDF
  let modo = 'inicial';        // 'inicial' | 'ancho' | 'manual'
  let origen = null;           // elemento que recibe el foco al cerrar
  let observador = null;
  let renderizando = 0;
  let timerRedibujo = null;
  let timerCierre = null;
  let rafScroll = null;

  const dur = ms => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ms);
  const limitar = v => Math.min(ESCALA_MAX, Math.max(ESCALA_MIN, v));

  function cargarPdfjs() {
    if (!pdfjs) {
      pdfjs = import(`${CDN_PDFJS}pdf.min.mjs`).then(m => {
        m.GlobalWorkerOptions.workerSrc = `${CDN_PDFJS}pdf.worker.min.mjs`;
        return m;
      }).catch(e => {
        pdfjs = null; // permite reintentar al abrir otro manual
        throw e;
      });
    }
    return pdfjs;
  }

  /* --------------------- Abrir, cargar y cerrar --------------------- */
  function abrir(manual) {
    clearTimeout(timerCierre);
    limpiar();
    const s = ++sesion;
    origen = document.activeElement;

    elTitulo.textContent = manual.titulo;
    elTitulo.title = manual.titulo;
    elDetalle.textContent = manual.detalle || '';
    modal.setAttribute('aria-label', manual.titulo);
    btnDescarga.href = manual.url;
    btnDescarga.download = manual.archivo || '';
    actualizarControles();

    overlay.hidden = false;
    document.documentElement.classList.add('pdf-abierto');
    void overlay.offsetWidth; // aplica el estado inicial antes de la transición
    overlay.classList.add('visible');
    visor.focus({ preventScroll: true });

    cargar(manual, s);
  }

  async function cargar(manual, s) {
    if (location.protocol === 'file:') {
      mostrarAviso('Este visor necesita un servidor local',
        'El mapa se abrió directamente desde el archivo (file://) y así el navegador no permite leer el PDF. Ábrelo desde un servidor local, o descarga el documento con el botón de arriba.');
      return;
    }
    progreso.hidden = false;
    try {
      const lib = await cargarPdfjs();
      if (s !== sesion) return;
      // Sin stream ni autofetch: con un servidor que admite Range solo se
      // pide lo necesario para las páginas que se van viendo.
      tarea = lib.getDocument({ url: manual.url, disableStream: true, disableAutoFetch: true });
      const documento = await tarea.promise;
      if (s !== sesion) { documento.destroy(); return; }
      doc = documento;
      const primera = await doc.getPage(1);
      if (s !== sesion) return;
      montarPaginas(primera);
    } catch (e) {
      if (s !== sesion) return;
      console.warn('[visor-pdf] No se pudo abrir', manual.url, e);
      mostrarAviso('No se pudo abrir el documento',
        'Revisa la conexión a internet y que el archivo siga en la carpeta de manuales. También puedes intentar descargarlo con el botón de arriba.');
    }
  }

  function mostrarAviso(titulo, texto) {
    progreso.hidden = true;
    aviso.querySelector('strong').textContent = titulo;
    aviso.querySelector('p').textContent = texto;
    aviso.hidden = false;
  }

  function limpiar() {
    clearTimeout(timerRedibujo);
    cancelAnimationFrame(rafScroll);
    if (observador) observador.disconnect();
    observador = null;
    paginas.forEach(p => {
      if (p.render) p.render.cancel();
      liberarCanvas(p);
    });
    paginas = [];
    lienzos.replaceChildren();
    if (tarea) tarea.destroy(); // también destruye el documento y su worker
    tarea = null;
    doc = null;
    renderizando = 0;
    modo = 'inicial';
    aviso.hidden = true;
    progreso.hidden = true;
    visor.scrollTop = visor.scrollLeft = 0;
  }

  function cerrar() {
    if (overlay.hidden || !overlay.classList.contains('visible')) return;
    sesion++;
    overlay.classList.remove('visible');
    document.documentElement.classList.remove('pdf-abierto');
    limpiar();
    actualizarControles();
    if (origen && origen.isConnected) origen.focus({ preventScroll: true });
    timerCierre = setTimeout(() => { overlay.hidden = true; }, dur(TRANSICION));
  }

  /* ------------------------ Páginas y tamaños ----------------------- */
  function montarPaginas(primera) {
    const vp = primera.getViewport({ scale: 1 });
    const total = doc.numPages;
    const frag = document.createDocumentFragment();
    paginas = Array.from({ length: total }, (_, i) => {
      const el = document.createElement('div');
      el.className = 'pdf-pagina';
      el.setAttribute('role', 'img');
      el.setAttribute('aria-label', `Página ${i + 1} de ${total}`);
      frag.append(el);
      // Hasta dibujarla se asume el tamaño de la primera página
      return { n: i + 1, el, ancho: vp.width, alto: vp.height, pdf: null, render: null, escalaRender: 0, escalaCanvas: 0, cerca: false };
    });
    paginas[0].pdf = primera;
    lienzos.append(frag);

    escala = limitar(escalaDelModo());
    aplicarTamanos();
    actualizarControles();

    observador = new IntersectionObserver(entradas => {
      entradas.forEach(e => {
        const p = paginas[Number(e.target.dataset.i)];
        p.cerca = e.isIntersecting;
        if (!p.cerca) {
          if (p.render) p.render.cancel();
          liberarCanvas(p);
        }
      });
      procesarCola();
    }, { root: visor, rootMargin: `${MARGEN_CARGA} 0px` });
    paginas.forEach((p, i) => { p.el.dataset.i = i; observador.observe(p.el); });
  }

  function anchoDisponible() {
    const st = getComputedStyle(lienzos);
    return visor.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight);
  }

  // Al abrir: ajustada al ancho, salvo que una página vertical quede demasiado
  // alta en una pantalla grande. En el modo manual la escala no cambia sola.
  function escalaDelModo() {
    if (!paginas.length || modo === 'manual') return escala;
    const p = paginas[0];
    const alAncho = anchoDisponible() / p.ancho;
    return modo === 'ancho' ? alAncho : Math.min(alAncho, (ALTO_INICIAL * visor.clientHeight) / p.alto);
  }

  function aplicarTamano(p) {
    p.el.style.width = `${Math.round(p.ancho * escala)}px`;
    p.el.style.height = `${Math.round(p.alto * escala)}px`;
  }

  function aplicarTamanos() {
    paginas.forEach(aplicarTamano);
  }

  // El punto del documento que está en el centro de la vista sigue ahí tras el zoom
  function capturarAncla() {
    const cy = visor.scrollTop + visor.clientHeight / 2;
    const p = paginaEnAltura(cy);
    if (!p) return null;
    const anchoTotal = lienzos.scrollWidth || 1;
    return {
      p,
      fy: (cy - p.el.offsetTop) / (p.el.offsetHeight || 1),
      fx: (visor.scrollLeft + visor.clientWidth / 2) / anchoTotal,
    };
  }

  function restaurarAncla(a) {
    if (!a) return;
    visor.scrollTop = a.p.el.offsetTop + a.fy * a.p.el.offsetHeight - visor.clientHeight / 2;
    visor.scrollLeft = a.fx * lienzos.scrollWidth - visor.clientWidth / 2;
  }

  function fijarEscala(nueva, nuevoModo) {
    if (!paginas.length) return;
    modo = nuevoModo;
    nueva = limitar(nueva);
    if (Math.abs(nueva - escala) > 0.001) {
      const ancla = capturarAncla();
      escala = nueva;
      aplicarTamanos();  // el canvas se estira al instante...
      restaurarAncla(ancla);
      clearTimeout(timerRedibujo); // ...y se redibuja nítido cuando termina el zoom
      timerRedibujo = setTimeout(procesarCola, RETARDO_REDIBUJO);
    }
    actualizarControles();
  }

  /* ----------------------- Dibujo progresivo ------------------------ */
  function liberarCanvas(p) {
    const c = p.el.querySelector('canvas');
    if (c) c.width = c.height = 0; // Safari no libera la memoria sin esto
    p.el.replaceChildren();
    p.el.classList.remove('lista');
    p.escalaCanvas = 0;
  }

  // Dibuja primero las páginas más cercanas al centro de la vista
  function procesarCola() {
    const actual = paginaEnAltura(visor.scrollTop + visor.clientHeight / 2);
    const centro = actual ? actual.n : 1;
    const pendientes = paginas
      .filter(p => p.cerca && p.escalaCanvas !== escala && !p.render)
      .sort((a, b) => Math.abs(a.n - centro) - Math.abs(b.n - centro));
    while (renderizando < RENDERS_SIMULTANEOS && pendientes.length) dibujar(pendientes.shift());
    progreso.hidden = renderizando === 0 && !pendientes.length;
  }

  async function dibujar(p) {
    const s = sesion;
    const escalaObjetivo = escala;
    renderizando++;
    p.render = { cancel() { this.cancelado = true; } }; // reserva hasta tener la tarea real
    const reserva = p.render;
    try {
      if (!p.pdf) p.pdf = await doc.getPage(p.n);
      if (s !== sesion || reserva.cancelado) return;
      ajustarTamanoReal(p);

      const base = p.pdf.getViewport({ scale: escalaObjetivo });
      const dpr = window.devicePixelRatio || 1;
      const k = Math.min(dpr, Math.sqrt(MAX_PIXELES / (base.width * base.height)));
      const viewport = p.pdf.getViewport({ scale: escalaObjetivo * k });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);

      p.render = p.pdf.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport });
      await p.render.promise;
      if (s !== sesion) return;

      // Se reemplaza al terminar: durante el zoom sigue visible la versión anterior
      liberarCanvasSinParpadeo(p, canvas);
      p.escalaCanvas = escalaObjetivo;
    } catch (e) {
      if (s === sesion && (!e || e.name !== 'RenderingCancelledException')) {
        console.warn(`[visor-pdf] No se pudo dibujar la página ${p.n}`, e);
        p.el.classList.add('con-error');
        p.escalaCanvas = escalaObjetivo; // no reintentar sin fin
      }
    } finally {
      if (s === sesion) {
        renderizando--;
        p.render = null;
        procesarCola();
      }
    }
  }

  function liberarCanvasSinParpadeo(p, nuevo) {
    const viejo = p.el.querySelector('canvas');
    p.el.replaceChildren(nuevo);
    if (viejo) viejo.width = viejo.height = 0;
    p.el.classList.add('lista');
  }

  // Corrige una página de tamaño distinto a la primera; si está por encima de
  // la vista se compensa el scroll para que el contenido no salte.
  function ajustarTamanoReal(p) {
    const vp = p.pdf.getViewport({ scale: 1 });
    if (Math.abs(vp.width - p.ancho) < 0.5 && Math.abs(vp.height - p.alto) < 0.5) return;
    const altoPrevio = p.el.offsetHeight;
    const arribaDeLaVista = p.el.offsetTop + altoPrevio <= visor.scrollTop;
    p.ancho = vp.width;
    p.alto = vp.height;
    aplicarTamano(p);
    if (arribaDeLaVista) visor.scrollTop += p.el.offsetHeight - altoPrevio;
  }

  /* --------------------------- Controles ---------------------------- */
  function paginaEnAltura(y) {
    let hallada = paginas[0] || null;
    for (const p of paginas) {
      if (p.el.offsetTop > y) break;
      hallada = p;
    }
    return hallada;
  }

  // La línea de lectura baja con el scroll: del borde superior de la vista al
  // inicio del documento hasta el inferior al final. Así, con páginas bajas,
  // el indicador también marca la primera y la última.
  function actualizarPaginaActual() {
    const recorrido = visor.scrollHeight - visor.clientHeight;
    const avance = recorrido > 0 ? visor.scrollTop / recorrido : 0;
    const p = paginaEnAltura(visor.scrollTop + visor.clientHeight * avance);
    elPagina.textContent = p ? `${p.n} / ${paginas.length}` : '– / –';
    elPagina.setAttribute('aria-label', p ? `Página ${p.n} de ${paginas.length}` : 'Página');
  }

  function actualizarControles() {
    const listo = paginas.length > 0;
    actualizarPaginaActual();
    elZoom.textContent = listo ? `${Math.round((escala / PX_POR_PUNTO) * 100)} %` : '– %';
    btnMenos.disabled = !listo || escala <= ESCALA_MIN + 0.001;
    btnMas.disabled = !listo || escala >= ESCALA_MAX - 0.001;
    btnAncho.disabled = !listo;
    btnAncho.classList.toggle('activa', listo && modo === 'ancho');
    btnAncho.setAttribute('aria-pressed', String(listo && modo === 'ancho'));
  }

  btnMenos.addEventListener('click', () => fijarEscala(escala / PASO_ZOOM, 'manual'));
  btnMas.addEventListener('click', () => fijarEscala(escala * PASO_ZOOM, 'manual'));
  btnAncho.addEventListener('click', () => {
    modo = 'ancho';
    fijarEscala(escalaDelModo(), 'ancho');
  });
  btnCerrar.addEventListener('click', cerrar);

  // stopPropagation: el clic no debe llegar a document, donde cerraría la lista del mapa
  overlay.addEventListener('click', e => {
    e.stopPropagation();
    if (e.target === overlay) cerrar();
  });

  visor.addEventListener('scroll', () => {
    cancelAnimationFrame(rafScroll);
    rafScroll = requestAnimationFrame(actualizarPaginaActual);
  }, { passive: true });

  // Ctrl + rueda (y el pellizco del trackpad) hacen zoom del documento, no del navegador
  visor.addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    fijarEscala(escala * Math.exp(-e.deltaY * 0.002), 'manual');
  }, { passive: false });

  // Fase de captura y stopPropagation: con el modal abierto el teclado no llega
  // a los atajos del mapa (Esc cerraría también la lista que está debajo).
  document.addEventListener('keydown', e => {
    if (overlay.hidden) return;
    e.stopPropagation();
    if (e.key === 'Escape') {
      cerrar();
    } else if (e.key === 'Tab') {
      atraparFoco(e);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      fijarEscala(escala * PASO_ZOOM, 'manual');
    } else if (e.key === '-') {
      e.preventDefault();
      fijarEscala(escala / PASO_ZOOM, 'manual');
    }
  }, true);

  function atraparFoco(e) {
    const focusables = [...modal.querySelectorAll('button:not(:disabled), a[href], [tabindex="0"]')];
    const primero = focusables[0], ultimo = focusables[focusables.length - 1];
    const activo = document.activeElement;
    if (e.shiftKey && (activo === primero || !modal.contains(activo))) {
      e.preventDefault(); ultimo.focus();
    } else if (!e.shiftKey && (activo === ultimo || !modal.contains(activo))) {
      e.preventDefault(); primero.focus();
    }
  }

  // Al cambiar el tamaño de la ventana se recalcula la escala (salvo zoom manual)
  new ResizeObserver(() => {
    if (paginas.length && modo !== 'manual') fijarEscala(escalaDelModo(), modo);
  }).observe(visor);

  return { abrir };
})();
