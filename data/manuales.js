// Manuales y guías en PDF que se muestran en el marcador de las oficinas de GIZ.
//
// PARA AGREGAR UN MANUAL: copiá el PDF en la carpeta "Manuales" y añadí una línea
// a `lista`. Solo `archivo` es obligatorio y debe ser idéntico al nombre del PDF.
//
//   titulo      Si queda vacío se usa el nombre del archivo, limpio.
//   descripcion Texto breve para la lista. Vacío = no se muestra.
//   anio        Año de publicación, ej. 2014. null = no se muestra.
//   archivo     Nombre exacto del PDF dentro de la carpeta (con su extensión).
//               null = el documento se lista como "pendiente" y no se abre.
//   paginas     Número de páginas para la lista. null = no se muestra.
window.MANUALES_GIZ = {
  oficina: {
    nombre: 'Oficinas de GIZ Honduras',
    direccion: 'Centro Morazán, Blvd. Morazán, Torre 1, Piso 10, Tegucigalpa',
    departamento: 'Francisco Morazán',
    lat: 14.101844693555764,
    lon: -87.1832039023793,
  },
  carpeta: 'Manuales/',
  lista: [
    { titulo: 'Análisis del potencial solar térmico en Honduras por sector de consumo', descripcion: '', anio: null, archivo: 'Análisis del potencial solar termico en Honduras por sector de consumo.pdf', paginas: 98 },
    { titulo: 'Guía para interpretar etiquetas energéticas en refrigeradores domésticos', descripcion: '', anio: null, archivo: 'Guia+Etiquetas+Energeticas.pdf', paginas: 16 },
    { titulo: 'Guía para ahorrar electricidad en el hogar', descripcion: '', anio: null, archivo: 'Guía para horrar electricidad en ele hogar.pdf', paginas: 24 },
    { titulo: 'Manual para la preparación de auditorías energéticas', descripcion: '', anio: null, archivo: 'Manual para prepracion de auditorias energeticas.pdf', paginas: 80 },
    { titulo: 'Manual de eficiencia energética en la construcción de edificaciones para Honduras', descripcion: '', anio: null, archivo: 'MANUAL-DE-EFICIENCIA-ENERGETICA-EN-LA-CONSTRUCCION-DE-EDIFICACIONES-EN-HONDURAS.pdf', paginas: 70 },
     { titulo: 'Estrategia nacional de Movilidad electrica de Honduras 2023', descripcion: '', anio: null, archivo: 'Estrategia-Nacional-de-Movilidad-Electrica-de-Honduras_2023.pdf', paginas: 44 },
    { titulo: 'Técnico en eficiencia energética y energía renovable', descripcion: '', anio: null, archivo: null, paginas: null },
  ],
};
