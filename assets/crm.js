/**
 * CRM de clientes — lógica de interfaz (ES Module, sin dependencias).
 *
 * Los datos llegan de api.php, que los lee y guarda en la base de datos cmrbd (MySQL).
 *
 * Seguridad: todo texto que viene de los datos se escapa a través de la plantilla html``.
 */

// ===========================================================================
// EXCEL Y CSV: lectura y escritura mínima sin librerías externas.
// Propio y no una librería: la carga masiva procesa archivos que sube el usuario; así no
// dependemos de un CDN ni de versiones con vulnerabilidades al leer archivos manipulados.
// Solo se lee la PRIMERA hoja y solo valores (sin fórmulas ni estilos).
// ===========================================================================
const MAX_DESCOMPRIMIDO = 20 * 1024 * 1024; // protección contra archivos "bomba"

// ---------------------------------------------------------------------------
// ZIP: lectura (stored / deflate) y escritura (stored)
// ---------------------------------------------------------------------------
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

async function inflarRaw(datos) {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('Tu navegador no permite leer Excel. Guarda el archivo como CSV e inténtalo de nuevo.');
    }
    const stream = new Blob([datos]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const buf = new Uint8Array(await new Response(stream).arrayBuffer());
    if (buf.length > MAX_DESCOMPRIMIDO) throw new Error('El archivo es demasiado grande para procesarlo.');
    return buf;
}

async function leerZip(buffer) {
    const b = new Uint8Array(buffer);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 66000); i -= 1) {
        if (u32(b, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('El archivo no es un Excel válido (.xlsx).');
    const total = u16(b, eocd + 10);
    let p = u32(b, eocd + 16);
    const archivos = new Map();
    const dec = new TextDecoder('utf-8');
    for (let n = 0; n < total; n += 1) {
        if (u32(b, p) !== 0x02014b50) break;
        const metodo = u16(b, p + 10);
        const tamComp = u32(b, p + 20);
        const lenNombre = u16(b, p + 28);
        const lenExtra = u16(b, p + 30);
        const lenComent = u16(b, p + 32);
        const offLocal = u32(b, p + 42);
        const nombre = dec.decode(b.subarray(p + 46, p + 46 + lenNombre));
        archivos.set(nombre, { metodo, tamComp, offLocal });
        p += 46 + lenNombre + lenExtra + lenComent;
    }
    return {
        tiene: (nombre) => archivos.has(nombre),
        async texto(nombre) {
            const e = archivos.get(nombre);
            if (!e) return null;
            const ini = e.offLocal + 30 + u16(b, e.offLocal + 26) + u16(b, e.offLocal + 28);
            const datos = b.subarray(ini, ini + e.tamComp);
            if (e.metodo === 0) return dec.decode(datos);
            if (e.metodo === 8) return dec.decode(await inflarRaw(datos));
            throw new Error('Formato de compresión no soportado.');
        },
    };
}

const CRC_TABLA = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();
function crc32(datos) {
    let c = 0xffffffff;
    for (let i = 0; i < datos.length; i += 1) c = CRC_TABLA[(c ^ datos[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function crearZip(entradas) {
    const enc = new TextEncoder();
    const partes = [];
    const central = [];
    let offset = 0;
    entradas.forEach(({ nombre, contenido }) => {
        const nom = enc.encode(nombre);
        const datos = enc.encode(contenido);
        const crc = crc32(datos);
        const local = new DataView(new ArrayBuffer(30));
        local.setUint32(0, 0x04034b50, true);
        local.setUint16(4, 20, true);
        local.setUint16(6, 0x0800, true); // nombres en UTF-8
        local.setUint32(14, crc, true);
        local.setUint32(18, datos.length, true);
        local.setUint32(22, datos.length, true);
        local.setUint16(26, nom.length, true);
        partes.push(new Uint8Array(local.buffer), nom, datos);

        const cen = new DataView(new ArrayBuffer(46));
        cen.setUint32(0, 0x02014b50, true);
        cen.setUint16(4, 20, true);
        cen.setUint16(6, 20, true);
        cen.setUint16(8, 0x0800, true);
        cen.setUint32(16, crc, true);
        cen.setUint32(20, datos.length, true);
        cen.setUint32(24, datos.length, true);
        cen.setUint16(28, nom.length, true);
        cen.setUint32(42, offset, true);
        central.push(new Uint8Array(cen.buffer), nom);
        offset += 30 + nom.length + datos.length;
    });
    const tamCentral = central.reduce((s, x) => s + x.length, 0);
    const fin = new DataView(new ArrayBuffer(22));
    fin.setUint32(0, 0x06054b50, true);
    fin.setUint16(8, entradas.length, true);
    fin.setUint16(10, entradas.length, true);
    fin.setUint32(12, tamCentral, true);
    fin.setUint32(16, offset, true);
    return new Blob([...partes, ...central, new Uint8Array(fin.buffer)], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
}

// ---------------------------------------------------------------------------
// XLSX: lectura de la primera hoja
// ---------------------------------------------------------------------------
const parseXml = (txt) => {
    const doc = new DOMParser().parseFromString(txt, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('El contenido del Excel está dañado.');
    return doc;
};
const porNombre = (nodo, local) => Array.from(nodo.getElementsByTagNameNS('*', local));
const textoDe = (nodo) => porNombre(nodo, 't').map((t) => t.textContent).join('');

function colIndice(ref) {
    const letras = (String(ref).match(/^[A-Z]+/i) || ['A'])[0].toUpperCase();
    let n = 0;
    for (const ch of letras) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

async function rutaPrimeraHoja(zip) {
    const wb = await zip.texto('xl/workbook.xml');
    const rels = await zip.texto('xl/_rels/workbook.xml.rels');
    if (wb && rels) {
        const hoja = porNombre(parseXml(wb), 'sheet')[0];
        const rid = hoja && (hoja.getAttribute('r:id') || hoja.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id'));
        const rel = porNombre(parseXml(rels), 'Relationship').find((r) => r.getAttribute('Id') === rid);
        if (rel) {
            const target = rel.getAttribute('Target').replace(/^\//, '');
            const ruta = target.startsWith('xl/') ? target : `xl/${target}`;
            if (zip.tiene(ruta)) return ruta;
        }
    }
    return 'xl/worksheets/sheet1.xml';
}

async function leerXlsx(buffer) {
    const zip = await leerZip(buffer);
    const compartidos = [];
    const ss = await zip.texto('xl/sharedStrings.xml');
    if (ss) porNombre(parseXml(ss), 'si').forEach((si) => compartidos.push(textoDe(si)));

    const hojaTxt = await zip.texto(await rutaPrimeraHoja(zip));
    if (!hojaTxt) throw new Error('No se encontró la hoja de datos en el Excel.');
    const filas = [];
    porNombre(parseXml(hojaTxt), 'row').forEach((row, idx) => {
        const numFila = Number(row.getAttribute('r')) || idx + 1;
        const fila = [];
        porNombre(row, 'c').forEach((c, j) => {
            const col = c.getAttribute('r') ? colIndice(c.getAttribute('r')) : j;
            const tipo = c.getAttribute('t');
            const v = porNombre(c, 'v')[0];
            let valor = '';
            if (tipo === 's') valor = compartidos[Number(v && v.textContent)] ?? '';
            else if (tipo === 'inlineStr') valor = textoDe(c);
            else if (v) valor = v.textContent;
            fila[col] = String(valor);
        });
        filas[numFila - 1] = Array.from(fila, (x) => x ?? '');
    });
    return Array.from(filas, (f) => f || []);
}

// ---------------------------------------------------------------------------
// CSV (separador ; , o tabulador, con comillas)
// ---------------------------------------------------------------------------
function leerCsv(texto) {
    const limpio = texto.replace(/^﻿/, '');
    const primera = limpio.split(/\r?\n/, 1)[0] || '';
    const cuenta = (ch) => primera.split(ch).length;
    const sep = [';', ',', '\t'].sort((a, b) => cuenta(b) - cuenta(a))[0];
    const filas = [];
    let fila = [];
    let campo = '';
    let comillas = false;
    for (let i = 0; i < limpio.length; i += 1) {
        const ch = limpio[i];
        if (comillas) {
            if (ch === '"' && limpio[i + 1] === '"') { campo += '"'; i += 1; } else if (ch === '"') comillas = false; else campo += ch;
        } else if (ch === '"') comillas = true;
        else if (ch === sep) { fila.push(campo); campo = ''; } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && limpio[i + 1] === '\n') i += 1;
            fila.push(campo); filas.push(fila); fila = []; campo = '';
        } else campo += ch;
    }
    if (campo !== '' || fila.length) { fila.push(campo); filas.push(fila); }
    return filas;
}

/**
 * Excel guarda el "CSV (delimitado por comas)" en Windows-1252 y el "CSV UTF-8" en UTF-8.
 * Se intenta UTF-8 estricto y, si el archivo no es UTF-8 válido, se lee como Windows-1252
 * para que las tildes y la ñ lleguen bien en ambos casos.
 */
function decodificarTexto(buffer) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch (e) {
        return new TextDecoder('windows-1252').decode(buffer);
    }
}

async function leerHoja(file) {
    const ext = String(file.name).split('.').pop().toLowerCase();
    if (ext === 'csv') return leerCsv(decodificarTexto(await file.arrayBuffer()));
    if (ext === 'xlsx') return leerXlsx(await file.arrayBuffer());
    throw new Error('Formato no soportado. Usa la plantilla en Excel (.xlsx) o un archivo .csv.');
}

/** Convierte un número de serie de Excel (días desde 1899-12-30) a Y-m-d. */
function serialExcelAFecha(n) {
    const ms = Date.UTC(1899, 11, 30) + Math.round(Number(n) * 86400000);
    return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// XLSX: escritura (texto y números; fila 1 en negrilla y congelada)
// ---------------------------------------------------------------------------
const xmlEsc = (s) => String(s)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const letraCol = (i) => { let s = ''; let n = i + 1; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };

function hojaXml({ filas, anchos = [], encabezado = true }) {
    const cols = anchos.length ? `<cols>${anchos.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
    const vista = encabezado ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '';
    const cuerpo = filas.map((fila, r) => `<row r="${r + 1}">${fila.map((v, c) => {
        const ref = `${letraCol(c)}${r + 1}`;
        const estilo = encabezado && r === 0 ? ' s="1"' : '';
        if (v === null || v === undefined || v === '') return '';
        if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${estilo}><v>${v}</v></c>`;
        return `<c r="${ref}" t="inlineStr"${estilo}><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
    }).join('')}</row>`).join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${vista}${cols}<sheetData>${cuerpo}</sheetData></worksheet>`;
}

function crearXlsx(hojas) {
    const nombres = hojas.map((h, i) => xmlEsc(String(h.nombre || `Hoja${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)));
    const entradas = [
        { nombre: '[Content_Types].xml', contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${hojas.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
        { nombre: '_rels/.rels', contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
        { nombre: 'xl/workbook.xml', contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${nombres.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
        { nombre: 'xl/_rels/workbook.xml.rels', contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${hojas.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${hojas.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
        { nombre: 'xl/styles.xml', contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` },
        ...hojas.map((h, i) => ({ nombre: `xl/worksheets/sheet${i + 1}.xml`, contenido: hojaXml(h) })),
    ];
    return crearZip(entradas);
}

function descargarBlob(blob, nombre) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nombre;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ===========================================================================
// CRM
// ===========================================================================
// ---------------------------------------------------------------------------
// Constantes de negocio
// ---------------------------------------------------------------------------
// Las listas de negocio (etapas, estados, prioridades, canales, motivos…) y la meta salen de la base de datos
// (tabla listas) y se cargan en aplicarListas() al iniciar. Se declaran vacías y se llenan en el mismo arreglo
// para que todas las funciones que las usan vean los valores de la base.
const ETAPAS = [];
const ETAPA_PERDIDO = { id: 'perdido', nombre: 'Perdido', prob: 0 };
const TODAS_ETAPAS = [];
const ETAPAS_ACTIVAS = [];
const CANALES = [];
const ESTADOS_CONTRATO = [];

const TIPOS = [];
const ESTADOS = [];
const PRIORIDADES = [];

// Protocolo de atención CX: por dónde llega la solicitud, qué tipo es y cómo se escala.
const CANALES_ENTRADA = [];
const TIPOS_SOLICITUD = [];
const NIVELES_ESCALAMIENTO = [];
const MOTIVOS_ESCALAMIENTO = [];
let META_A_TIEMPO = 80; // % de casos cerrados a tiempo (protocolo CX); el valor real viene de la base
const ORDEN_SEMAFORO = { rojo: 0, amarillo: 1, verde: 2, sinfecha: 3, cerrado: 4 };
const SIN_ASIGNAR = '__sin__';

// Cómo ve el cliente cada estado interno
const ESTADO_CLIENTE = {
    Registrado: 'Recibido',
    'En gestión': 'En proceso',
    'Pendiente cliente': 'Requiere información suya',
    Cerrado: 'Resuelto',
};

// Portafolio y venta cruzada
const LINEAS = ['Afiliaciones', 'Recobros · Transaccional', 'Recobros · Recaudo', 'Software'];
const LINEA_CORTA = {
    Afiliaciones: 'Afiliaciones', 'Recobros · Transaccional': 'Transaccional', 'Recobros · Recaudo': 'Recaudo', Software: 'Software',
};
const LINEA_A_MODELOS = {
    Afiliaciones: { afiliaciones: true, recobros: null, software: false },
    'Recobros · Transaccional': { afiliaciones: false, recobros: 'Transaccional', software: false },
    'Recobros · Recaudo': { afiliaciones: false, recobros: 'Recaudo', software: false },
    Software: { afiliaciones: false, recobros: null, software: true },
};

const ADJ_EXTENSIONES = ['pdf', 'xlsx', 'xls', 'csv', 'docx', 'doc', 'jpg', 'jpeg', 'png'];
const ADJ_MAX_BYTES = 10 * 1024 * 1024;
const MASIVA_MAX_BYTES = 5 * 1024 * 1024;
const MASIVA_MAX_FILAS = 500;
const HIST_POR_PAGINA = 8;
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const MESES_LARGOS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// Plantilla de carga masiva: [clave, encabezado, alias aceptados]
const PLANTILLA = [
    ['titulo', 'Requerimiento *', ['requerimiento', 'titulo', 'pendiente']],
    ['descripcion', 'Descripción', ['descripcion', 'detalle']],
    ['tipo', 'Línea de negocio *', ['linea de negocio', 'linea', 'tipo']],
    ['nit', 'NIT empresa', ['nit empresa', 'nit']],
    ['empresa', 'Empresa', ['empresa', 'nombre empresa', 'razon social', 'cliente']],
    ['prioridad', 'Prioridad', ['prioridad']],
    ['fecha_solicitud', 'Fecha de solicitud', ['fecha de solicitud', 'fecha solicitud', 'solicitado', 'solicitada']],
    ['fecha_limite', 'Fecha límite', ['fecha limite', 'fecha']],
    ['responsable', 'Responsable', ['responsable', 'encargado']],
    ['canal_entrada', 'Canal de entrada', ['canal de entrada', 'canal']],
    ['tipo_solicitud', 'Tipo de solicitud', ['tipo de solicitud', 'tipo solicitud']],
];

// ---------------------------------------------------------------------------
// Plantillas seguras: todo valor interpolado se escapa salvo que sea raw()
// ---------------------------------------------------------------------------
const RAW = Symbol('raw');
const raw = (s) => ({ [RAW]: String(s) });
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
function piece(v) {
    if (v === null || v === undefined || v === false) return '';
    if (Array.isArray(v)) return v.map(piece).join('');
    if (typeof v === 'object' && RAW in v) return v[RAW];
    return esc(v);
}
function html(strings, ...vals) {
    let out = strings[0];
    vals.forEach((v, i) => { out += piece(v) + strings[i + 1]; });
    return raw(out);
}
const render = (node, frag) => { if (node) node.innerHTML = frag[RAW]; };

// ---------------------------------------------------------------------------
// Utilidades de fecha y formato (fechas Y-m-d, días calendario)
// ---------------------------------------------------------------------------
const esFecha = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const parseFecha = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const diasEntre = (desde, hasta) => Math.round((parseFecha(hasta) - parseFecha(desde)) / 86400000);
const sumarDias = (s, n) => new Date(parseFecha(s) + n * 86400000).toISOString().slice(0, 10);
const fechaValida = (s) => esFecha(s) && new Date(parseFecha(s)).toISOString().slice(0, 10) === s;
const fmtFecha = (s) => {
    if (!esFecha(s)) return '—';
    const [y, m, d] = s.split('-').map(Number);
    return `${d} ${MESES[m - 1]} ${y}`;
};
const fmtFechaLarga = (s) => {
    const dt = new Date(parseFecha(s));
    return `${DIAS[dt.getUTCDay()]} ${fmtFecha(s)}`;
};
const fmtFechaActa = (s) => {
    if (!esFecha(s)) return '—';
    const [y, m, d] = s.split('-').map(Number);
    return `${d} de ${MESES_LARGOS[m - 1]} de ${y}`;
};
const inicioSemana = (s) => { const dow = new Date(parseFecha(s)).getUTCDay(); return sumarDias(s, -((dow + 6) % 7)); };
const inicioMes = (s) => `${s.slice(0, 7)}-01`;
const isoLocal = (ms) => { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 19); };

const COP = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
const fmtCOP = (n) => COP.format(Number(n) || 0);
const fmtCOPCorto = (n) => {
    const v = Number(n) || 0;
    if (v >= 1e9) return `$${(v / 1e9).toLocaleString('es-CO', { maximumFractionDigits: 1 })} mil M`;
    if (v >= 1e6) return `$${(v / 1e6).toLocaleString('es-CO', { maximumFractionDigits: 1 })} M`;
    return fmtCOP(v);
};
const fmtNum = (n) => (Number(n) || 0).toLocaleString('es-CO');
const pct = (a, b) => (b ? Math.round((a * 100) / b) : 0);
const plural = (n, uno, varios) => (Math.abs(n) === 1 ? uno : varios);
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const soloDigitos = (s) => String(s || '').replace(/\.0+$/, '').replace(/\D/g, '');

// ---------------------------------------------------------------------------
// Semaforización (días calendario)
//   Verde: queda más del 50 % del plazo y más de 2 días.
//   Amarillo: queda el 50 % o menos, o faltan 2 días o menos (incluye "vence hoy").
//   Rojo: la fecha límite ya pasó y no está cerrado.
// ---------------------------------------------------------------------------
function semaforo(p, hoy) {
    if (p.estado === 'Cerrado') {
        return { nivel: 'cerrado', texto: 'Cerrado', restantes: null, detalle: 'Requerimiento cerrado' };
    }
    // Requerimientos sin fecha límite (recurrentes o "por definir"): no tienen semáforo de plazo.
    if (!esFecha(p.fecha_limite)) {
        return { nivel: 'sinfecha', texto: 'Sin fecha límite', restantes: null, detalle: p.nota_fecha || 'Por definir' };
    }
    // El plazo cuenta desde que el cliente hizo la solicitud (o desde la carga si no se registró).
    const inicio = esFecha(fechaSol(p)) && fechaSol(p) <= p.fecha_limite ? fechaSol(p) : p.fecha_carga;
    const plazo = Math.max(diasEntre(inicio, p.fecha_limite), 1);
    const restantes = diasEntre(hoy, p.fecha_limite);
    if (restantes < 0) {
        const n = -restantes;
        return { nivel: 'rojo', texto: 'Vencido', restantes, detalle: `Vencido hace ${n} ${plural(n, 'día', 'días')}` };
    }
    const detalle = restantes === 0 ? 'Vence hoy' : `Vence en ${restantes} ${plural(restantes, 'día', 'días')}`;
    if (restantes <= 2 || restantes / plazo <= 0.5) {
        return { nivel: 'amarillo', texto: 'Por vencer', restantes, detalle };
    }
    return { nivel: 'verde', texto: 'A tiempo', restantes, detalle };
}
const semBadge = (s) => html`<span class="dcl-sem dcl-sem--${s.nivel}"><span class="dcl-sem__dot" aria-hidden="true"></span>${s.texto}</span>`;

// ---------------------------------------------------------------------------
// Alerta "pendiente por asignar responsable" (sube de color con las horas)
//   Menos de 24 h: amarillo · 24 a 48 h: naranja · más de 48 h: rojo.
// ---------------------------------------------------------------------------
function horasSinAsignar(p) {
    const creado = Date.parse(p.creado_en || `${p.fecha_carga}T00:00:00`);
    return Math.max(0, (ahoraMs() - creado) / 3600000);
}
function alertaAsignacion(p) {
    if (p.responsable || p.estado === 'Cerrado') return null;
    const h = horasSinAsignar(p);
    if (h < 24) {
        const txt = h < 1 ? 'hace menos de 1 hora' : `hace ${Math.floor(h)} ${plural(Math.floor(h), 'hora', 'horas')}`;
        return { nivel: 'amarillo', texto: 'Pendiente por asignar', detalle: `Cargado ${txt}`, horas: h };
    }
    if (h < 48) return { nivel: 'naranja', texto: 'Sin asignar hace 1 día', detalle: `Cargado hace ${Math.floor(h)} horas`, horas: h };
    const d = Math.floor(h / 24);
    return { nivel: 'rojo', texto: 'Sin asignar · urgente', detalle: `Cargado hace ${d} días`, horas: h };
}
const asigBadge = (a) => html`<span class="dcl-asig dcl-asig--${a.nivel}" title="${a.detalle}"><i class="fa fa-user-times" aria-hidden="true"></i>${a.texto}</span>`;

// ---------------------------------------------------------------------------
// Escalamiento (protocolo CX): nivel 1 CX → 2 KAM → 3 Gerencia.
//   Se pide escalar al KAM cuando un caso abierto está vencido o es de prioridad Crítica
//   y todavía no se ha escalado.
// ---------------------------------------------------------------------------
const nivelEscalamiento = (p) => ((p.escalamientos || []).slice(-1)[0] || {}).nivel || 'CX';
function alertaEscalar(p) {
    if (p.estado === 'Cerrado' || nivelEscalamiento(p) !== 'CX') return null;
    if (p.prioridad === 'Crítica') return { texto: 'Avisar al KAM', detalle: 'Prioridad crítica: el protocolo pide aviso inmediato al KAM.' };
    if (esFecha(p.fecha_limite) && p.fecha_limite < state.hoy) return { texto: 'Escalar al KAM', detalle: 'Vencido sin escalar: el protocolo pide escalarlo al KAM.' };
    return null;
}
const escalaBadge = (p) => {
    const n = nivelEscalamiento(p);
    if (n !== 'CX') return html`<span class="dcl-esc dcl-esc--${n === 'Gerencia' ? 'gerencia' : 'kam'}" title="Escalado a ${n}"><i class="fa fa-level-up" aria-hidden="true"></i>Escalado: ${n}</span>`;
    const a = alertaEscalar(p);
    return a ? html`<span class="dcl-esc dcl-esc--pendiente" title="${a.detalle}"><i class="fa fa-bell" aria-hidden="true"></i>${a.texto}</span>` : '';
};

// ---------------------------------------------------------------------------
// Estado de la aplicación
// ---------------------------------------------------------------------------
const state = {
    hoy: '',
    ahora: '',
    cargadoEn: 0,
    usuarioActual: '',
    usuarios: { responsables: [], asesores: [] },
    grupos: [],
    empresas: [],
    mapaGrupos: new Map(),
    mapaEmpresas: new Map(),
    pendientes: [],
    prospectos: [],
    historial: [],
    eliminados: [], // requerimientos eliminados (con motivo, autor y fecha)
    portafolio: [],
    actas: [],
    abc: {},
    fichas: {},
    canales: [],
    tab: 'resumen',
    filtrosPend: { q: '', grupo: '', empresa: '', responsable: '', tipo: '', semaforo: '', escala: '', periodo: '', campoFecha: 'fecha_limite', desde: '', hasta: '' },
    filtrosCli: { grupo: '', empresa: '', alcance: '30' },
    filtrosPros: { q: '', asesor: '', canal: '', modelo: '', perdidos: false },
    filtrosPort: { q: '', linea: '', estado: '' },
    filtrosHist: { q: '', grupo: '', empresa: '', responsable: '' },
    vistaProspectos: 'kanban',
    portAbiertos: new Set(),
    histPagina: 1,
    secuencia: { req: 0, pro: 0, act: 0, evt: 0 },
    masiva: null,
    asignarDesdeDetalle: false,
    acta: null,
    firma: { cargo: '', telefono: '', correo: '' },
    reunion: null, // borrador del acta de reunión en curso
    agenda: [],
    cuentas: [], // personas con acceso al CRM: [{ usuario, nombre }]
    yo: { usuario: '', nombre: '', admin: false },
    ag: { vista: 'semana', fecha: '', ocultos: new Set(), soloMios: false, scroll: null },
};
/** Fecha en que el cliente hizo la solicitud (si no se registró, se usa la de carga). */
const fechaSol = (p) => p.fecha_solicitud || p.fecha_carga;
const ahoraMs = () => Date.parse(state.ahora) + (Date.now() - state.cargadoEn);
const autor = () => state.usuarioActual || 'Usuario';

// ---------------------------------------------------------------------------
// Capa de datos
// ---------------------------------------------------------------------------
const Api = {
    async cargarTodo(endpoint) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        try {
            const res = await fetch(`${endpoint}?recurso=todo`, {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' },
                signal: ctrl.signal,
            });
            if (res.status === 401) {
                window.location.href = 'login.php';
                return null;
            }
            let json = null;
            try { json = await res.json(); } catch (e) { /* respuesta no JSON */ }
            if (!res.ok || !json || !json.ok) {
                throw new Error((json && json.error) || 'No fue posible cargar la información.');
            }
            return json.data;
        } catch (err) {
            if (err.name === 'AbortError') throw new Error('El servidor tardó demasiado en responder.');
            throw err;
        } finally {
            clearTimeout(timer);
        }
    },

    async guardar(endpoint, csrf, operaciones) {
        const res = await fetch(endpoint, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify({ operaciones }),
        });
        // Sesión vencida: no se sale de la página (se perdería el cambio); quien llama lo guarda para reintentar.
        if (res.status === 401) throw Object.assign(new Error('Tu sesión se cerró.'), { sesion: true });
        let json = null;
        try { json = await res.json(); } catch (e) { /* respuesta no JSON */ }
        if (!res.ok || !json || !json.ok) throw new Error((json && json.error) || 'No fue posible guardar los cambios.');
        return true;
    },
};

// ---------------------------------------------------------------------------
// Guardado: cada cambio se aplica en pantalla y se envía al servidor en orden.
// Si el servidor lo rechaza, se avisa para recargar (la pantalla quedó con un cambio no guardado).
// ---------------------------------------------------------------------------
const opGuardar = (coleccion, registro, nuevo = false) => ({ op: 'guardar', coleccion, registro, nuevo });
const opEliminar = (coleccion, id) => ({ op: 'eliminar', coleccion, id });
let colaGuardado = Promise.resolve(true);
let guardadosEnCurso = 0;

function persistir(operaciones) {
    guardadosEnCurso += 1;
    colaGuardado = colaGuardado
        .then(() => {
            // Si ya hay cambios esperando por la sesión, este va detrás de ellos para respetar el orden.
            if (Pendientes.lista.length) { Pendientes.agregar(operaciones); return false; }
            return Api.guardar(root.dataset.endpoint, root.dataset.csrf, operaciones);
        })
        .catch((err) => {
            if (err.sesion) { Pendientes.agregar(operaciones); return false; }
            UI.toast(`${err.message || 'No fue posible guardar los cambios.'} El último cambio no quedó guardado: recarga la página.`, 'error', 12000);
            return false;
        })
        .finally(() => { guardadosEnCurso -= 1; });
    return colaGuardado;
}

// ---------------------------------------------------------------------------
// Sesión: se mantiene viva mientras la persona trabaja, y si aun así se cierra, los cambios no se pierden:
// quedan en este navegador y se guardan solos al volver a iniciar sesión (en otra pestaña o al recargar).
// ---------------------------------------------------------------------------
const Pendientes = {
    lista: [], // lotes de operaciones aún no guardadas, en orden
    clave: () => `crm_sin_guardar_${state.usuarioActual || 'usuario'}`,
    leer() {
        try { const v = JSON.parse(localStorage.getItem(this.clave()) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
    },
    escribir() {
        try {
            if (this.lista.length) localStorage.setItem(this.clave(), JSON.stringify(this.lista));
            else localStorage.removeItem(this.clave());
        } catch (e) { /* sin almacenamiento: quedan en memoria mientras la página siga abierta */ }
    },
    agregar(operaciones) {
        this.lista.push(operaciones);
        this.escribir();
        avisoSesion(true);
    },
};
let reintentando = false;

function avisoSesion(mostrar) {
    let el = document.getElementById('dcl-aviso-sesion');
    if (!mostrar) { if (el) el.remove(); return; }
    if (!el) {
        el = document.createElement('div');
        el.id = 'dcl-aviso-sesion';
        el.className = 'dcl-aviso-sesion';
        el.setAttribute('role', 'alert');
        document.body.appendChild(el);
    }
    const n = Pendientes.lista.length;
    render(el, html`<i class="fa fa-lock" aria-hidden="true"></i>
        <div><strong>Tu sesión se cerró.</strong>
            ${n ? html` Tienes ${n} ${plural(n, 'cambio', 'cambios')} sin guardar: <strong>no cierres esta página</strong>.` : ''}
            Inicia sesión en la pestaña que se abre y vuelve aquí; ${n ? 'tus cambios se guardan solos.' : 'luego puedes seguir trabajando.'}</div>
        <div class="dcl-aviso-sesion__acciones">
            <a class="dcl-btn dcl-btn--primary dcl-btn--sm" href="login.php" target="_blank" rel="noopener">Iniciar sesión</a>
            <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-sesion="reintentar">Ya ingresé</button>
        </div>`);
    const btn = el.querySelector('[data-sesion="reintentar"]');
    btn.addEventListener('click', () => reintentarPendientes({ avisar: true }));
}

/** Pide al servidor el token vigente; null si la sesión no está activa. */
async function sesionVigente() {
    try {
        const res = await fetch(`${root.dataset.endpoint}?recurso=sesion`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!res.ok) return null;
        const json = await res.json();
        return json && json.ok ? json.csrf : null;
    } catch (e) { return null; }
}

async function reintentarPendientes({ avisar = false } = {}) {
    if (reintentando || !Pendientes.lista.length) return 0;
    reintentando = true;
    let guardados = 0;
    try {
        const csrf = await sesionVigente();
        if (!csrf) { if (avisar) UI.toast('Todavía no has iniciado sesión. Ingresa en la otra pestaña y vuelve.', 'aviso'); return 0; }
        root.dataset.csrf = csrf;
        while (Pendientes.lista.length) {
            const lote = Pendientes.lista[0];
            try {
                await Api.guardar(root.dataset.endpoint, csrf, lote);
                guardados += 1;
            } catch (err) {
                if (err.sesion) break; // se volvió a cerrar: se sigue esperando
                // Rechazo definitivo (p. ej. otra persona ya usó ese número): se avisa y se sigue con los demás.
                UI.toast(`Un cambio pendiente no se pudo guardar: ${err.message}`, 'error', 12000);
            }
            Pendientes.lista.shift();
            Pendientes.escribir();
        }
        if (!Pendientes.lista.length) {
            avisoSesion(false);
            if (guardados) UI.toast(`Listo: se ${plural(guardados, 'guardó el cambio pendiente', `guardaron ${guardados} cambios pendientes`)}.`, 'ok', 6000);
        } else {
            avisoSesion(true);
        }
        return guardados;
    } finally {
        reintentando = false;
    }
}

/**
 * Mientras la persona trabaja (escribe, hace clic) se consulta al servidor cada 5 minutos para que la sesión
 * no venza a mitad de un formulario. Sin actividad no se consulta, así que la inactividad sigue cerrando la sesión.
 */
function vigilarSesion() {
    let ultimaActividad = Date.now();
    ['keydown', 'input', 'pointerdown'].forEach((ev) => document.addEventListener(ev, () => { ultimaActividad = Date.now(); }, { passive: true, capture: true }));
    setInterval(async () => {
        if (Pendientes.lista.length) { reintentarPendientes(); return; }
        if (Date.now() - ultimaActividad > 5 * 60000) return;
        const csrf = await sesionVigente();
        if (csrf) root.dataset.csrf = csrf; else avisoSesion(true);
    }, 5 * 60000);
    const alVolver = () => {
        if (document.hidden) return;
        if (Pendientes.lista.length) reintentarPendientes();
        else if (document.getElementById('dcl-aviso-sesion')) sesionVigente().then((c) => { if (c) { root.dataset.csrf = c; avisoSesion(false); } });
    };
    window.addEventListener('focus', alVolver);
    document.addEventListener('visibilitychange', alVolver);
}

// ---------------------------------------------------------------------------
// Componentes de interfaz genéricos
// ---------------------------------------------------------------------------
let root;
const $ = (sel, ctx = root) => ctx.querySelector(sel);
const $$ = (sel, ctx = root) => Array.from(ctx.querySelectorAll(sel));
const region = (nombre) => $(`[data-region="${nombre}"]`);

const UI = {
    loader: (texto = 'Cargando información…') => html`<div class="dcl-loader" role="status"><span class="dcl-spinner" aria-hidden="true"></span>${texto}</div>`,
    vacio: (texto, icono = 'fa-inbox') => html`<div class="dcl-empty"><i class="fa ${icono}" aria-hidden="true"></i><span>${texto}</span></div>`,
    error: (texto) => html`<div class="dcl-empty dcl-empty--error" role="alert">
        <i class="fa fa-exclamation-triangle" aria-hidden="true"></i><span>${texto}</span>
        <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="reintentar">Reintentar</button></div>`,

    toast(texto, tipo = 'ok', ms = 4500) {
        const cont = region('toasts');
        const el = document.createElement('div');
        el.className = `dcl-toast dcl-toast--${tipo}`;
        const icono = { ok: 'fa-check-circle', error: 'fa-times-circle', info: 'fa-info-circle', aviso: 'fa-exclamation-triangle' }[tipo] || 'fa-info-circle';
        el.innerHTML = `<i class="fa ${icono}" aria-hidden="true"></i><span></span>`;
        el.querySelector('span').textContent = texto;
        cont.appendChild(el);
        setTimeout(() => el.remove(), ms);
    },
};

const Modal = {
    abierto: null,
    origen: null,
    abrir(id) {
        const m = $(`#${id}`);
        if (!m) return;
        if (this.abierto && this.abierto !== m) this.abierto.hidden = true;
        if (!this.abierto) this.origen = document.activeElement;
        m.hidden = false;
        this.abierto = m;
        document.body.style.overflow = 'hidden';
        const foco = m.querySelector('input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea, button:not(.dcl-modal__close)');
        if (foco) setTimeout(() => foco.focus(), 30);
    },
    cerrar() {
        if (!this.abierto) return;
        this.abierto.hidden = true;
        this.abierto = null;
        document.body.style.overflow = '';
        if (this.origen && this.origen.focus && document.contains(this.origen)) this.origen.focus();
        this.origen = null;
    },
};

// ---------------------------------------------------------------------------
// Catálogos: grupos y empresas
// ---------------------------------------------------------------------------
const empresaDe = (p) => (p && p.empresa_id ? state.mapaEmpresas.get(p.empresa_id) || null : null);
const grupoDeEmpresa = (e) => (e ? state.mapaGrupos.get(e.grupo_id) || null : null);
/** Grupo del requerimiento: el de su empresa o, si aplica a todo el grupo, el grupo directamente. */
const grupoDe = (p) => grupoDeEmpresa(empresaDe(p)) || (p && p.grupo_id ? state.mapaGrupos.get(p.grupo_id) || null : null);
const esDeTodoElGrupo = (p) => !empresaDe(p) && !!grupoDe(p);
const nombreEmpresa = (p) => {
    const e = empresaDe(p);
    if (e) return e.nombre;
    return esDeTodoElGrupo(p) ? 'Todas las empresas del grupo' : 'Interno';
};
const nombreGrupo = (p) => { const g = grupoDe(p); return g ? g.nombre : ''; };
const empresasDeGrupo = (gid) => state.empresas.filter((e) => e.grupo_id === gid);

/** Clasificación ABC del grupo: la mejor de sus líneas (A > B > C) y el detalle por línea. */
function abcDe(gid) {
    const c = state.abc[gid];
    if (!c) return null;
    const lineas = [c.incapacidades && { linea: `Incapacidades · ${c.incapacidades.linea}`, tipo: c.incapacidades.tipo },
        c.afiliaciones && { linea: `Afiliaciones (${c.afiliaciones.subsistemas})`, tipo: c.afiliaciones.tipo }].filter(Boolean);
    const tipo = lineas.map((l) => l.tipo).sort()[0];
    return { tipo, lineas, detalle: lineas.map((l) => `${l.linea}: ${l.tipo}`).join(' · ') };
}
const abcBadge = (gid) => {
    const c = abcDe(gid);
    return c ? html`<span class="dcl-abc dcl-abc--${c.tipo}" title="Cliente tipo ${c.tipo} · ${c.detalle}">${c.tipo}</span>` : '';
};
/** "Empresa · Grupo", omitiendo el grupo cuando el nombre de la empresa ya lo contiene. */
const clienteSub = (p) => {
    const e = empresaDe(p);
    if (!e) return esDeTodoElGrupo(p) ? `${grupoDe(p).nombre} · todas las empresas del grupo` : 'Interno';
    const g = grupoDeEmpresa(e);
    return g && !norm(e.nombre).startsWith(norm(g.nombre)) ? `${e.nombre} · ${g.nombre}` : e.nombre;
};

/** Filtro común por grupo/empresa/responsable sobre requerimientos (abiertos o cerrados). */
function coincideCliente(p, { grupo = '', empresa = '', responsable = '' }) {
    const e = empresaDe(p);
    const g = grupoDe(p);
    // Un requerimiento de todo el grupo también aparece al filtrar por cualquiera de sus empresas.
    if (empresa && (e ? e.id !== empresa : !g || (state.mapaEmpresas.get(empresa) || {}).grupo_id !== g.id)) return false;
    if (grupo && (!g || g.id !== grupo)) return false;
    if (responsable === SIN_ASIGNAR) return !p.responsable;
    if (responsable && p.responsable !== responsable) return false;
    return true;
}

/** Repuebla un select de empresas según el grupo elegido en el select al que apunta data-empresas-de. */
function poblarEmpresas(sel) {
    const grupoSel = document.getElementById(sel.dataset.empresasDe);
    const gid = grupoSel ? grupoSel.value : '';
    const previo = sel.value;
    const placeholder = sel.options[0];
    sel.innerHTML = '';
    sel.appendChild(placeholder);
    // Las empresas activas primero; las que no están en la base de clientes activos van al final, marcadas.
    const lista = (gid ? empresasDeGrupo(gid) : state.empresas.slice())
        .sort((a, b) => (b.activa - a.activa) || a.nombre.localeCompare(b.nombre));
    lista.forEach((e) => {
        const o = document.createElement('option');
        o.value = e.id;
        o.textContent = (gid ? e.nombre : `${e.nombre} (${(state.mapaGrupos.get(e.grupo_id) || {}).nombre || ''})`) + (e.activa ? '' : ' · inactiva');
        sel.appendChild(o);
    });
    sel.value = lista.some((e) => e.id === previo) ? previo : '';
    // En el formulario: sin grupo = requerimiento interno, sin empresa.
    if (sel.id === 'dcl-fp-empresa') {
        sel.disabled = !gid;
        if (gid && lista.length === 1 && !previo) sel.value = lista[0].id;
    }
}
const poblarDependientes = (grupoSel) => $$(`select[data-empresas-de="${grupoSel.id}"]`).forEach(poblarEmpresas);

// ---------------------------------------------------------------------------
// Cálculos derivados
// ---------------------------------------------------------------------------
const pendientesActivos = () => state.pendientes.filter((p) => p.estado !== 'Cerrado');
const sinAsignar = () => pendientesActivos().filter((p) => !p.responsable);
const conSemaforo = (lista) => lista
    .map((p) => ({ ...p, sem: semaforo(p, state.hoy), asig: alertaAsignacion(p) }))
    .sort((a, b) => (ORDEN_SEMAFORO[a.sem.nivel] - ORDEN_SEMAFORO[b.sem.nivel]) || ((a.sem.restantes ?? 0) - (b.sem.restantes ?? 0)));

const probEtapa = (id) => (TODAS_ETAPAS.find((e) => e.id === id) || { prob: 0 }).prob;
const ponderado = (p) => ((Number(p.valor_estimado) || 0) * probEtapa(p.etapa)) / 100;
const faltaGestion = (p) => ETAPAS_ACTIVAS.includes(p.etapa) && (!p.proxima_accion || !esFecha(p.proximo_seguimiento));

function modelosChips(m) {
    const chips = [];
    if (m.afiliaciones) chips.push(html`<span class="dcl-chip dcl-chip--afiliaciones">Afiliaciones</span>`);
    if (m.recobros) chips.push(html`<span class="dcl-chip dcl-chip--recobros">Recobros · ${m.recobros}</span>`);
    if (m.software) chips.push(html`<span class="dcl-chip dcl-chip--software">Software</span>`);
    return html`<div class="dcl-chips">${chips}</div>`;
}

function seguimientoTexto(fecha) {
    if (!esFecha(fecha)) return html`<span class="dcl-pcard__meta">Sin seguimiento programado</span>`;
    const d = diasEntre(state.hoy, fecha);
    if (d < 0) return html`<span class="dcl-seg-vencido"><i class="fa fa-exclamation-circle" aria-hidden="true"></i> Seguimiento vencido (${fmtFecha(fecha)})</span>`;
    if (d === 0) return html`<span class="dcl-seg-hoy"><i class="fa fa-clock-o" aria-hidden="true"></i> Seguimiento hoy</span>`;
    return html`<span class="dcl-pcard__meta"><i class="fa fa-calendar" aria-hidden="true"></i> Seguimiento: ${fmtFecha(fecha)}</span>`;
}

function estadoClase(estado) {
    return {
        Registrado: '',
        'En gestión': 'dcl-pill--azul',
        'Pendiente cliente': 'dcl-pill--naranja',
        Cerrado: 'dcl-pill--verde',
    }[estado] || '';
}

function iconoArchivo(nombre) {
    const ext = String(nombre).split('.').pop().toLowerCase();
    if (ext === 'pdf') return 'fa-file-pdf-o';
    if (['xls', 'xlsx', 'csv'].includes(ext)) return 'fa-file-excel-o';
    if (['doc', 'docx'].includes(ext)) return 'fa-file-word-o';
    if (['jpg', 'jpeg', 'png'].includes(ext)) return 'fa-file-image-o';
    return 'fa-file-o';
}

// ---------------------------------------------------------------------------
// RESUMEN
// ---------------------------------------------------------------------------
function renderResumen() {
    const activos = conSemaforo(pendientesActivos());
    const n = { verde: 0, amarillo: 0, rojo: 0 };
    activos.forEach((p) => { if (p.sem.nivel in n) n[p.sem.nivel] += 1; });
    const sin = activos.filter((p) => p.asig);
    const sinRojo = sin.filter((p) => p.asig.nivel === 'rojo').length;

    const enProceso = state.prospectos.filter((p) => ETAPAS_ACTIVAS.includes(p.etapa));
    const bruto = enProceso.reduce((s, p) => s + (Number(p.valor_estimado) || 0), 0);
    const pond = enProceso.reduce((s, p) => s + ponderado(p), 0);

    render(region('kpis'), html`
        <div class="dcl-kpi dcl-kpi--azul">
            <span class="dcl-kpi__label">Requerimientos activos</span>
            <span class="dcl-kpi__value">${fmtNum(activos.length)}</span>
            <span class="dcl-kpi__foot">${activos.filter((p) => p.sem.nivel === 'sinfecha').length ? `${activos.filter((p) => p.sem.nivel === 'sinfecha').length} sin fecha límite (recurrentes o por definir)` : 'Sin cerrar a la fecha'}</span>
        </div>
        <button type="button" class="dcl-kpi dcl-kpi--verde" data-action="filtrar-semaforo" data-nivel="verde">
            <span class="dcl-kpi__label"><span class="dcl-sem dcl-sem--verde"><span class="dcl-sem__dot" aria-hidden="true"></span>A tiempo</span></span>
            <span class="dcl-kpi__value">${fmtNum(n.verde)}</span>
            <span class="dcl-kpi__foot">Más de la mitad del plazo disponible</span>
        </button>
        <button type="button" class="dcl-kpi dcl-kpi--amarillo" data-action="filtrar-semaforo" data-nivel="amarillo">
            <span class="dcl-kpi__label"><span class="dcl-sem dcl-sem--amarillo"><span class="dcl-sem__dot" aria-hidden="true"></span>Por vencer</span></span>
            <span class="dcl-kpi__value">${fmtNum(n.amarillo)}</span>
            <span class="dcl-kpi__foot">Mitad del plazo o 2 días o menos</span>
        </button>
        <button type="button" class="dcl-kpi dcl-kpi--rojo" data-action="filtrar-semaforo" data-nivel="rojo">
            <span class="dcl-kpi__label"><span class="dcl-sem dcl-sem--rojo"><span class="dcl-sem__dot" aria-hidden="true"></span>Vencidos</span></span>
            <span class="dcl-kpi__value">${fmtNum(n.rojo)}</span>
            <span class="dcl-kpi__foot">Superaron la fecha límite</span>
        </button>
        <button type="button" class="dcl-kpi dcl-kpi--naranja" data-action="filtrar-sin-asignar">
            <span class="dcl-kpi__label"><span class="dcl-asig dcl-asig--naranja"><i class="fa fa-user-times" aria-hidden="true"></i>Sin responsable</span></span>
            <span class="dcl-kpi__value">${fmtNum(sin.length)}</span>
            <span class="dcl-kpi__foot">${sinRojo ? `${sinRojo} con más de 48 h sin asignar` : 'Pendientes por asignar'}</span>
        </button>
        <div class="dcl-kpi dcl-kpi--azul">
            <span class="dcl-kpi__label">Embudo ponderado</span>
            <span class="dcl-kpi__value">${fmtCOPCorto(pond)}</span>
            <span class="dcl-kpi__foot">Bruto ${fmtCOPCorto(bruto)} · ${enProceso.length} en proceso</span>
        </div>`);

    // Protocolo CX: indicadores con meta y casos por escalar
    const cerrados = state.historial.filter((h) => esFecha(h.fecha_limite));
    const cerradosATiempo = cerrados.filter((h) => h.fecha_cierre <= h.fecha_limite).length;
    const pctATiempo = pct(cerradosATiempo, cerrados.length);
    const porEscalar = activos.filter((p) => alertaEscalar(p));
    const escalados = activos.filter((p) => nivelEscalamiento(p) !== 'CX');
    const criticos = activos.filter((p) => p.prioridad === 'Crítica').length;
    const sinCanal = activos.filter((p) => !p.canal_entrada).length;
    const tile = (titulo, valor, pie, tono, accion = null) => html`
        <${raw(accion ? 'button type="button"' : 'div')} class="dcl-ind dcl-ind--${tono}" ${accion ? raw(`data-action="${accion}"`) : ''}>
            <span class="dcl-ind__label">${titulo}</span><span class="dcl-ind__value">${valor}</span><span class="dcl-ind__foot">${pie}</span>
        </${raw(accion ? 'button' : 'div')}>`;
    render(region('protocolo'), html`
        <div class="dcl-inds">
            ${tile('Casos cerrados a tiempo', cerrados.length ? `${pctATiempo} %` : '—', cerrados.length ? `Meta ≥ ${META_A_TIEMPO} % · ${cerradosATiempo} de ${cerrados.length}` : `Meta ≥ ${META_A_TIEMPO} % · aún no hay cierres`, !cerrados.length ? 'gris' : pctATiempo >= META_A_TIEMPO ? 'verde' : 'rojo')}
            ${tile('Pendientes vencidos', fmtNum(n.rojo), 'Meta: tendencia a la baja', n.rojo ? 'rojo' : 'verde', 'filtrar-vencidos')}
            ${tile('Por escalar al KAM', fmtNum(porEscalar.length), 'Vencidos o críticos sin escalar', porEscalar.length ? 'rojo' : 'verde', 'filtrar-por-escalar')}
            ${tile('Casos escalados', fmtNum(escalados.length), 'Abiertos en KAM o Gerencia', escalados.length ? 'naranja' : 'gris', 'filtrar-escalados')}
            ${tile('Prioridad crítica', fmtNum(criticos), 'Abiertos', criticos ? 'rojo' : 'gris')}
            ${tile('Sin canal de entrada', fmtNum(sinCanal), 'Registrar por dónde llegó', sinCanal ? 'naranja' : 'verde')}
        </div>`);
    render(region('por-escalar'), porEscalar.length ? html`
        <ul class="dcl-urgentes">${porEscalar.slice(0, 4).map((p) => html`
            <li class="dcl-urgente">
                <div class="dcl-urgente__main">
                    <div>${escalaBadge(p)}</div>
                    <div class="dcl-urgente__titulo" style="margin-top:4px">${p.titulo}</div>
                    <div class="dcl-urgente__meta"><span class="dcl-mono">${p.id}</span> · ${clienteSub(p)} · ${p.sem.detalle}</div>
                </div>
                <button type="button" class="dcl-btn dcl-btn--primary dcl-btn--sm" data-action="escalar" data-id="${p.id}">Escalar</button>
            </li>`)}
        </ul>` : UI.vacio('No hay casos por escalar.', 'fa-check-circle'));

    // Semáforo: los más urgentes
    const urgentes = activos.slice(0, 7);
    render(region('urgentes'), urgentes.length ? html`
        <ul class="dcl-urgentes">${urgentes.map((p) => html`
            <li class="dcl-urgente">
                <div class="dcl-urgente__sem">${semBadge(p.sem)}
                    <span class="dcl-sem-detalle ${p.sem.nivel === 'rojo' ? 'dcl-sem-detalle--rojo' : ''}">${p.sem.detalle}</span></div>
                <div class="dcl-urgente__main">
                    <div class="dcl-urgente__titulo">${p.titulo}</div>
                    <div class="dcl-urgente__meta"><span class="dcl-mono">${p.id}</span> · ${nombreEmpresa(p)} · ${p.responsable || html`<span class="dcl-txt-naranja">Sin asignar</span>`} · Límite ${fmtFecha(p.fecha_limite)}</div>
                </div>
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="ver-pendiente" data-id="${p.id}">Ver</button>
            </li>`)}
        </ul>` : UI.vacio('No hay requerimientos activos. ¡Todo al día!', 'fa-check-circle'));

    // Pendientes por asignar
    const sinOrden = sin.slice().sort((a, b) => b.asig.horas - a.asig.horas);
    render(region('sin-asignar'), sinOrden.length ? html`
        <ul class="dcl-urgentes">${sinOrden.slice(0, 6).map((p) => html`
            <li class="dcl-urgente">
                <div class="dcl-urgente__main">
                    <div>${asigBadge(p.asig)}</div>
                    <div class="dcl-urgente__titulo" style="margin-top:4px">${p.titulo}</div>
                    <div class="dcl-urgente__meta"><span class="dcl-mono">${p.id}</span> · ${nombreEmpresa(p)} · ${p.asig.detalle}</div>
                </div>
                <button type="button" class="dcl-btn dcl-btn--primary dcl-btn--sm" data-action="asignar" data-id="${p.id}">Asignar</button>
            </li>`)}
        </ul>` : UI.vacio('Todos los requerimientos tienen responsable.', 'fa-user-circle'));

    // Carga por responsable (barra apilada por semáforo) + fila "Sin asignar"
    const filas = state.usuarios.responsables.map((nombre) => {
        const lista = activos.filter((p) => p.responsable === nombre);
        const c = { verde: 0, amarillo: 0, rojo: 0 };
        lista.forEach((p) => { if (p.sem.nivel in c) c[p.sem.nivel] += 1; });
        return { nombre, total: lista.length, ...c };
    });
    const maxResp = Math.max(1, sin.length, ...filas.map((r) => r.total));
    render(region('responsables'), html`
        <div class="dcl-legend">
            <span><span class="dcl-sem__dot" style="background:#16a34a" aria-hidden="true"></span>A tiempo</span>
            <span><span class="dcl-sem__dot" style="background:#eab308" aria-hidden="true"></span>Por vencer</span>
            <span><span class="dcl-sem__dot" style="background:#dc2626" aria-hidden="true"></span>Vencidos</span>
            <span><span class="dcl-sem__dot" style="background:#ea580c" aria-hidden="true"></span>Sin asignar</span>
        </div>
        <div class="dcl-bars">${filas.map((r) => html`
            <div class="dcl-bar" title="${r.nombre}: ${r.verde} a tiempo, ${r.amarillo} por vencer, ${r.rojo} vencidos">
                <span class="dcl-bar__label">${r.nombre}</span>
                <span class="dcl-bar__track" aria-hidden="true">
                    <span class="dcl-bar__fill dcl-bar__fill--verde" style="width:${(r.verde / maxResp) * 100}%"></span>
                    <span class="dcl-bar__fill dcl-bar__fill--amarillo" style="width:${(r.amarillo / maxResp) * 100}%"></span>
                    <span class="dcl-bar__fill dcl-bar__fill--rojo" style="width:${(r.rojo / maxResp) * 100}%"></span>
                </span>
                <span class="dcl-bar__value">${r.total}<span class="dcl-bar__sub">${r.rojo ? `${r.rojo} ${plural(r.rojo, 'vencido', 'vencidos')}` : 'al día'}</span></span>
            </div>`)}
            ${sin.length ? html`<div class="dcl-bar">
                <span class="dcl-bar__label dcl-txt-naranja">Sin asignar</span>
                <span class="dcl-bar__track" aria-hidden="true"><span class="dcl-bar__fill dcl-bar__fill--naranja" style="width:${(sin.length / maxResp) * 100}%"></span></span>
                <span class="dcl-bar__value">${sin.length}<span class="dcl-bar__sub">por asignar</span></span>
            </div>` : ''}
        </div>`);

    // Embudo comercial (bruto y ponderado)
    const porEtapa = ETAPAS.map((e) => {
        const lista = state.prospectos.filter((p) => p.etapa === e.id);
        return { ...e, n: lista.length, valor: lista.reduce((s, p) => s + (Number(p.valor_estimado) || 0), 0) };
    });
    const maxEtapa = Math.max(1, ...porEtapa.map((e) => e.n));
    const perdidos = state.prospectos.filter((p) => p.etapa === 'perdido').length;
    render(region('embudo'), html`
        <div class="dcl-bars">${porEtapa.map((e) => html`
            <div class="dcl-bar" title="${e.nombre}: probabilidad ${e.prob} % · ponderado ${fmtCOP((e.valor * e.prob) / 100)}">
                <span class="dcl-bar__label">${e.nombre} <span class="dcl-bar__prob">${e.prob}%</span></span>
                <span class="dcl-bar__track" aria-hidden="true"><span class="dcl-bar__fill ${e.id === 'ganado' ? 'dcl-bar__fill--verde' : ''}" style="width:${Math.round((e.n / maxEtapa) * 100)}%"></span></span>
                <span class="dcl-bar__value">${e.n}<span class="dcl-bar__sub">${fmtCOPCorto(e.valor)}</span></span>
            </div>`)}
        </div>
        <p class="dcl-card__hint" style="margin:12px 0 0">Ponderado = valor × probabilidad de la etapa. ${perdidos} ${plural(perdidos, 'prospecto perdido', 'prospectos perdidos')} en el periodo.</p>`);

    // Próximos seguimientos comerciales (vencidos y próximos 5 días)
    const limite = sumarDias(state.hoy, 5);
    const segs = state.prospectos
        .filter((p) => ETAPAS_ACTIVAS.includes(p.etapa) && esFecha(p.proximo_seguimiento) && p.proximo_seguimiento <= limite)
        .sort((a, b) => a.proximo_seguimiento.localeCompare(b.proximo_seguimiento))
        .slice(0, 6);
    render(region('seguimientos'), segs.length ? html`
        <ul class="dcl-urgentes">${segs.map((p) => html`
            <li class="dcl-urgente">
                <div class="dcl-urgente__main">
                    <div class="dcl-urgente__titulo">${p.empresa}</div>
                    <div class="dcl-urgente__meta">${nombreEtapa(p.etapa)} · ${p.asesor}${p.proxima_accion ? ` · ${p.proxima_accion}` : ''}</div>
                    ${seguimientoTexto(p.proximo_seguimiento)}
                </div>
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="editar-prospecto" data-id="${p.id}">Abrir</button>
            </li>`)}
        </ul>` : UI.vacio('No hay seguimientos en los próximos 5 días.', 'fa-calendar-check-o'));

    // Venta cruzada: principales huecos
    const huecos = [];
    matrizVentaCruzada().forEach((g) => g.celdas.forEach((c) => { if (c.estado === 'hueco') huecos.push({ g, c }); }));
    huecos.sort((a, b) => b.g.peso - a.g.peso || a.g.grupo.nombre.localeCompare(b.g.grupo.nombre));
    render(region('cross-top'), huecos.length ? html`
        <ul class="dcl-urgentes">${huecos.slice(0, 5).map(({ g, c }) => html`
            <li class="dcl-urgente">
                <div class="dcl-urgente__main">
                    <div class="dcl-urgente__titulo">${g.grupo.nombre} → ${LINEA_CORTA[c.linea]}</div>
                    <div class="dcl-urgente__meta">${g.empresas.length} ${plural(g.empresas.length, 'empresa', 'empresas')} · ${g.grupo.segmento} · hoy tiene: ${g.tiene.map((l) => LINEA_CORTA[l]).join(', ') || '—'}</div>
                </div>
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="explorar" data-grupo="${g.grupo.id}" data-linea="${c.linea}">+ Explorar</button>
            </li>`)}
        </ul>` : UI.vacio('Todos los grupos tienen todas las líneas.', 'fa-trophy'));
}

// ---------------------------------------------------------------------------
// REQUERIMIENTOS
// ---------------------------------------------------------------------------
const PERIODOS = { '': 'Todos', hoy: 'Hoy', semana: 'Esta semana', mes: 'Este mes', vencidos: 'Vencidos', rango: 'Rango' };

function enPeriodo(p, f) {
    const fecha = (f.campoFecha === 'fecha_solicitud' ? fechaSol(p) : p[f.campoFecha]) || p.fecha_limite;
    if (f.periodo && !esFecha(fecha)) return false;
    const hoy = state.hoy;
    switch (f.periodo) {
        case 'hoy': return fecha === hoy;
        case 'semana': { const ini = inicioSemana(hoy); return fecha >= ini && fecha <= sumarDias(ini, 6); }
        case 'mes': return fecha.slice(0, 7) === hoy.slice(0, 7);
        case 'vencidos': return p.fecha_limite < hoy;
        case 'rango': return (!f.desde || fecha >= f.desde) && (!f.hasta || fecha <= f.hasta);
        default: return true;
    }
}

function textoPeriodo(f) {
    const campo = { fecha_carga: 'fecha de carga', fecha_solicitud: 'fecha de solicitud' }[f.campoFecha] || 'fecha límite';
    const hoy = state.hoy;
    switch (f.periodo) {
        case 'hoy': return `Hoy (${fmtFecha(hoy)}) según ${campo}`;
        case 'semana': { const ini = inicioSemana(hoy); return `Esta semana (${fmtFecha(ini)} – ${fmtFecha(sumarDias(ini, 6))}) según ${campo}`; }
        case 'mes': return `${MESES_LARGOS[Number(hoy.slice(5, 7)) - 1]} de ${hoy.slice(0, 4)} según ${campo}`;
        case 'vencidos': return 'Vencidos (fecha límite anterior a hoy)';
        case 'rango': return `Del ${f.desde ? fmtFecha(f.desde) : 'inicio'} al ${f.hasta ? fmtFecha(f.hasta) : 'final'} según ${campo}`;
        default: return '';
    }
}

function pendientesFiltrados() {
    const f = state.filtrosPend;
    const q = norm(f.q);
    return conSemaforo(pendientesActivos()).filter((p) => (
        (!q || norm(`${p.id} ${p.titulo} ${nombreEmpresa(p)} ${nombreGrupo(p)}`).includes(q))
        && coincideCliente(p, f)
        && (!f.semaforo || p.sem.nivel === f.semaforo)
        && (!f.escala || (f.escala === 'por' ? !!alertaEscalar(p) : nivelEscalamiento(p) !== 'CX'))
        && (!f.tipo || p.tipo === f.tipo)
        && enPeriodo(p, f)
    ));
}

function renderPendientes() {
    const f = state.filtrosPend;
    const lista = pendientesFiltrados();
    const todos = conSemaforo(pendientesActivos());

    const vencidos = todos.filter((p) => p.sem.nivel === 'rojo').length;
    const contador = region('count-vencidos');
    contador.hidden = vencidos === 0;
    contador.textContent = String(vencidos);
    contador.setAttribute('aria-label', `${vencidos} vencidos`);

    $$('[data-action="periodo"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.periodo === f.periodo)));
    $$('[data-rango]').forEach((el) => { el.hidden = f.periodo !== 'rango'; });
    $('[data-filtro-pend="campoFecha"]').disabled = f.periodo === 'vencidos' || f.periodo === '';

    const periodo = textoPeriodo(f);
    render(region('leyenda-semaforo'), html`
        <span><strong>${lista.length}</strong> de ${todos.length} requerimientos activos</span>
        ${periodo ? html`<span class="dcl-resultados__periodo"><i class="fa fa-calendar" aria-hidden="true"></i> ${periodo}</span>` : ''}`);

    if (!lista.length) {
        render(region('tabla-pendientes'), UI.vacio('No hay requerimientos que coincidan con los filtros.', 'fa-search'));
        return;
    }

    render(region('tabla-pendientes'), html`
        <div class="dcl-table-wrap">
            <table class="dcl-table">
                <thead><tr>
                    <th scope="col">Semáforo</th><th scope="col">Requerimiento / empresa</th>
                    <th scope="col">Línea</th><th scope="col">Responsable</th><th scope="col">Prioridad</th>
                    <th scope="col">Fecha límite</th><th scope="col">Estado</th>
                    <th scope="col"><span class="sr-only">Acciones</span></th>
                </tr></thead>
                <tbody>${lista.map((p) => html`
                    <tr class="dcl-row--${p.sem.nivel}">
                        <td>${semBadge(p.sem)}<span class="dcl-sem-detalle ${p.sem.nivel === 'rojo' ? 'dcl-sem-detalle--rojo' : ''}">${p.sem.detalle}</span>${escalaBadge(p)}</td>
                        <td class="dcl-col-titulo"><span class="dcl-mono dcl-cell-id">${p.id}</span><span class="dcl-cell-main">${p.titulo}</span><span class="dcl-cell-sub">${abcBadge((grupoDe(p) || {}).id)}${clienteSub(p)}${p.canal_entrada ? ` · vía ${p.canal_entrada}` : ''}</span></td>
                        <td>${p.tipo}</td>
                        <td>${p.asig ? html`${asigBadge(p.asig)}<button type="button" class="dcl-link dcl-link--sm" data-action="asignar" data-id="${p.id}"><i class="fa fa-user-plus" aria-hidden="true"></i> Asignar</button>` : p.responsable}</td>
                        <td class="dcl-prio--${p.prioridad}">${p.prioridad}</td>
                        <td class="dcl-nowrap">${esFecha(p.fecha_limite) ? fmtFecha(p.fecha_limite) : html`<span class="dcl-txt-suave">${p.nota_fecha || 'Por definir'}</span>`}<span class="dcl-cell-sub">Solicitado ${fmtFecha(fechaSol(p))}</span></td>
                        <td><span class="dcl-pill ${estadoClase(p.estado)}">${p.estado}</span></td>
                        <td><div class="dcl-actions">
                            <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="ver-pendiente" data-id="${p.id}" aria-label="Ver ${p.id}" title="Ver detalle"><i class="fa fa-eye" aria-hidden="true"></i></button>
                            <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="editar-pendiente" data-id="${p.id}" aria-label="Editar ${p.id}" title="Editar"><i class="fa fa-pencil" aria-hidden="true"></i></button>
                            <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="escalar" data-id="${p.id}" aria-label="Escalar ${p.id}" title="Escalar al KAM o a Gerencia"><i class="fa fa-level-up" aria-hidden="true"></i></button>
                            <button type="button" class="dcl-btn dcl-btn--success dcl-btn--icon" data-action="cerrar-pendiente" data-id="${p.id}" aria-label="Cerrar ${p.id}" title="Cerrar con evidencia"><i class="fa fa-check" aria-hidden="true"></i></button>
                        </div></td>
                    </tr>`)}
                </tbody>
            </table>
        </div>`);
}

function limpiarFiltrosPend() {
    state.filtrosPend = { q: '', grupo: '', empresa: '', responsable: '', tipo: '', semaforo: '', escala: '', periodo: '', campoFecha: 'fecha_limite', desde: '', hasta: '' };
    $$('[data-filtro-pend]').forEach((el) => { el.value = state.filtrosPend[el.dataset.filtroPend] ?? ''; });
    poblarDependientes($('#dcl-pend-grupo'));
    renderPendientes();
}

const buscarReq = (id) => state.pendientes.find((x) => x.id === id) || state.historial.find((x) => x.id === id)
    || state.eliminados.find((x) => x.id === id);

function timeline(seguimiento, { modoCliente = false } = {}) {
    const lista = modoCliente ? seguimiento.filter((s) => s.visible_cliente) : seguimiento;
    if (!lista.length) return html`<p class="dcl-help">${modoCliente ? 'Sin comentarios para compartir todavía.' : 'Sin registros de seguimiento.'}</p>`;
    return html`<ul class="dcl-timeline">${lista.map((s) => html`
        <li class="${s.visible_cliente ? '' : 'dcl-timeline--interno'}">
            <div class="dcl-timeline__meta">${fmtFecha(s.fecha)}${modoCliente ? '' : html` · ${s.autor} ${s.visible_cliente
        ? html`<span class="dcl-vis dcl-vis--cliente"><i class="fa fa-eye" aria-hidden="true"></i> Visible al cliente</span>`
        : html`<span class="dcl-vis"><i class="fa fa-lock" aria-hidden="true"></i> Interno</span>`}`}</div>
            <div>${s.texto}</div>
        </li>`)}
    </ul>`;
}

function verPendiente(id, { modoCliente = false } = {}) {
    const p = buscarReq(id);
    if (!p) return;
    const sem = semaforo(p, state.hoy);
    const asig = alertaAsignacion(p);
    const adjuntos = p.adjuntos || p.documentos || [];
    const activo = state.pendientes.includes(p) && p.estado !== 'Cerrado';
    const e = empresaDe(p);

    const eliminado = state.eliminados.includes(p);
    $('#dcl-modal-detalle-titulo').textContent = modoCliente ? 'Detalle de la solicitud' : (eliminado ? 'Requerimiento eliminado' : 'Detalle del requerimiento');
    if (modoCliente) {
        render(region('detalle'), html`
            <div class="dcl-detail-head"><span class="dcl-mono">${p.id}</span>
                <span class="dcl-pill ${estadoClase(p.estado)}">${ESTADO_CLIENTE[p.estado] || p.estado}</span></div>
            <h3 class="dcl-detail-titulo">${p.titulo}</h3>
            <dl class="dcl-detail-grid">
                <div><dt>Empresa</dt><dd>${nombreEmpresa(p)}</dd></div>
                <div><dt>Servicio</dt><dd>${p.tipo}</dd></div>
                <div><dt>Fecha de solicitud</dt><dd>${fmtFecha(fechaSol(p))}</dd></div>
                <div><dt>Fecha compromiso</dt><dd>${fmtFecha(p.fecha_limite)}</dd></div>
                <div><dt>Fecha de resolución</dt><dd>${fmtFecha(p.fecha_cierre)}</dd></div>
            </dl>
            ${p.descripcion ? html`<p class="dcl-detail-desc">${p.descripcion}</p>` : ''}
            <h4 class="dcl-subtitulo">Documentos</h4>
            ${adjuntos.length ? html`<ul class="dcl-files">${adjuntos.map((a) => html`
                <li><button type="button" class="dcl-file" data-action="descargar" data-archivo="${a}"><i class="fa ${iconoArchivo(a)}" aria-hidden="true"></i>${a}</button></li>`)}
            </ul>` : html`<p class="dcl-help">Sin documentos.</p>`}
            <h4 class="dcl-subtitulo">Comentarios</h4>
            ${timeline(p.seguimiento || [], { modoCliente: true })}`);
        Modal.abrir('dcl-modal-detalle');
        return;
    }

    render(region('detalle'), html`
        <div class="dcl-detail-head">
            <span class="dcl-mono">${p.id}</span>
            ${eliminado ? html`<span class="dcl-pill dcl-pill--rojo">Eliminado</span>` : html`${semBadge(sem)}
            <span class="dcl-sem-detalle ${sem.nivel === 'rojo' ? 'dcl-sem-detalle--rojo' : ''}" style="margin:0">${sem.detalle}</span>
            ${asig ? asigBadge(asig) : ''}`}
        </div>
        ${eliminado ? avisoEliminado(p) : ''}
        <h3 class="dcl-detail-titulo">${p.titulo}</h3>
        <dl class="dcl-detail-grid">
            <div><dt>Empresa</dt><dd>${nombreEmpresa(p)}${e && e.nit ? html`<span class="dcl-cell-sub">NIT ${e.nit}</span>` : ''}</dd></div>
            <div><dt>Grupo empresarial</dt><dd>${nombreGrupo(p) || '—'}</dd></div>
            <div><dt>Línea de negocio</dt><dd>${p.tipo}</dd></div>
            <div><dt>Tipo de cliente</dt><dd>${grupoDe(p) && abcDe(grupoDe(p).id) ? html`${abcBadge(grupoDe(p).id)} ${abcDe(grupoDe(p).id).detalle}` : '—'}</dd></div>
            <div><dt>Canal de entrada</dt><dd>${p.canal_entrada || 'No registrado'}</dd></div>
            <div><dt>Tipo de solicitud</dt><dd>${p.tipo_solicitud || '—'}</dd></div>
            <div><dt>Escalamiento</dt><dd>${nivelEscalamiento(p) === 'CX' ? (alertaEscalar(p) ? escalaBadge(p) : 'Nivel 1 · CX') : escalaBadge(p)}</dd></div>
            <div><dt>Responsable</dt><dd>${p.responsable || (activo ? html`<button type="button" class="dcl-btn dcl-btn--primary dcl-btn--sm" data-action="asignar" data-id="${p.id}" data-desde-detalle="1"><i class="fa fa-user-plus" aria-hidden="true"></i> Asignar</button>` : '—')}</dd></div>
            <div><dt>Prioridad</dt><dd class="dcl-prio--${p.prioridad}">${p.prioridad || '—'}</dd></div>
            <div><dt>Estado</dt><dd><span class="dcl-pill ${estadoClase(p.estado || 'Cerrado')}">${p.estado || 'Cerrado'}</span></dd></div>
            <div><dt>Fecha de solicitud</dt><dd>${fmtFecha(fechaSol(p))}</dd></div>
            <div><dt>Fecha de carga</dt><dd>${fmtFecha(p.fecha_carga)}</dd></div>
            <div><dt>Fecha límite</dt><dd>${esFecha(p.fecha_limite) ? fmtFecha(p.fecha_limite) : (p.nota_fecha || 'Por definir')}</dd></div>
            <div><dt>Fecha de cierre</dt><dd>${fmtFecha(p.fecha_cierre)}</dd></div>
            ${p.acta_id ? html`<div><dt>Origen</dt><dd><button type="button" class="dcl-link" data-action="reunion-ver" data-id="${p.acta_id}">Acta de reunión ${p.acta_id}</button></dd></div>` : ''}
        </dl>
        ${p.descripcion ? html`<p class="dcl-detail-desc">${p.descripcion}</p>` : ''}

        <h4 class="dcl-subtitulo">Archivos</h4>
        ${adjuntos.length ? html`<ul class="dcl-files">${adjuntos.map((a) => html`
            <li><button type="button" class="dcl-file" data-action="descargar" data-archivo="${a}"><i class="fa ${iconoArchivo(a)}" aria-hidden="true"></i>${a}</button></li>`)}
        </ul>` : html`<p class="dcl-help">Sin archivos adjuntos.</p>`}

        ${grupoDe(p) ? html`<p style="margin:12px 0 0"><button type="button" class="dcl-link" data-action="ficha" data-grupo="${grupoDe(p).id}"><i class="fa fa-id-card-o" aria-hidden="true"></i> Ver ficha del cliente (alcance, contactos y canales)</button></p>` : ''}

        ${p.evidencia_cierre ? html`<h4 class="dcl-subtitulo">Evidencia de cierre</h4>
        <p class="dcl-detail-desc">${p.evidencia_cierre.nota}${p.evidencia_cierre.archivo ? html`<br><i class="fa fa-paperclip" aria-hidden="true"></i> ${p.evidencia_cierre.archivo}` : ''}<br><small class="dcl-help">${fmtFecha(p.evidencia_cierre.fecha)} · ${p.evidencia_cierre.autor}</small></p>` : ''}

        ${(p.escalamientos || []).length ? html`<h4 class="dcl-subtitulo">Escalamientos</h4>
        <ul class="dcl-timeline">${p.escalamientos.map((e) => html`<li>
            <div class="dcl-timeline__meta">${fmtFecha(e.fecha)} · ${e.autor} · <strong>a ${e.nivel}</strong> · ${e.motivo}</div>
            <div><strong>Hecho:</strong> ${e.hecho}${e.impacto ? html`<br><strong>Impacto:</strong> ${e.impacto}` : ''}<br><strong>Se necesita:</strong> ${e.necesita}</div>
        </li>`)}</ul>` : ''}

        <h4 class="dcl-subtitulo">Seguimiento</h4>
        ${timeline(p.seguimiento || [])}

        ${activo ? html`
        <form class="dcl-comment" data-form="comentario" data-id="${p.id}" novalidate>
            <label for="dcl-comentario" class="dcl-field__label">Agregar seguimiento</label>
            <textarea id="dcl-comentario" name="texto" class="dcl-input" rows="2" maxlength="500" placeholder="Escribe la novedad…"></textarea>
            <div class="dcl-comment__foot">
                <label class="dcl-check dcl-check--switch">
                    <input type="checkbox" name="visible_cliente" value="1">
                    <span><i class="fa fa-eye" aria-hidden="true"></i> Visible para el cliente</span>
                </label>
                <div class="dcl-actions">
                    <button type="button" class="dcl-btn dcl-btn--ghost" data-action="editar-pendiente" data-id="${p.id}"><i class="fa fa-pencil" aria-hidden="true"></i> Editar</button>
                    <button type="button" class="dcl-btn dcl-btn--ghost" data-action="escalar" data-id="${p.id}"><i class="fa fa-level-up" aria-hidden="true"></i> Escalar</button>
                    <button type="submit" class="dcl-btn dcl-btn--primary">Agregar</button>
                </div>
            </div>
            <small class="dcl-help">Sin marcar, el comentario es <strong>interno</strong>: no aparece en la Vista cliente ni en el acta del cliente.</small>
        </form>
        <div class="dcl-borrar-zona">
            <button type="button" class="dcl-borrar-link" data-action="eliminar-pendiente" data-id="${p.id}"><i class="fa fa-trash-o" aria-hidden="true"></i> Eliminar requerimiento</button>
        </div>` : ''}`);
    Modal.abrir('dcl-modal-detalle');
}

// ---------------------------------------------------------------------------
// Eliminar requerimientos: no se borran, pasan a «eliminados» con motivo, autor y fecha.
// Solo un administrador puede restaurarlos (el servidor también lo verifica).
// ---------------------------------------------------------------------------
function avisoEliminado(p) {
    const e = p.eliminacion || {};
    return html`<div class="dcl-borrar__aviso">
        <i class="fa fa-trash-o" aria-hidden="true"></i>
        <div><strong>Eliminado${e.fecha ? ` el ${fmtFecha(e.fecha.slice(0, 10))}` : ''}${e.autor ? ` por ${e.autor}` : ''}.</strong>
            Motivo: ${e.motivo || '—'}${e.detalle ? html` — <em>${e.detalle}</em>` : ''}
            ${state.yo.admin ? html`<div style="margin-top:8px"><button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="restaurar-pendiente" data-id="${p.id}"><i class="fa fa-undo" aria-hidden="true"></i> Restaurar</button></div>` : ''}
        </div>
    </div>`;
}

function abrirEliminar(id) {
    const p = state.pendientes.find((x) => x.id === id);
    if (!p) return;
    const form = $('#dcl-form-eliminar');
    form.reset();
    limpiarErrores(form);
    form.elements.id.value = id;
    render(region('eliminar-info'), html`<span class="dcl-mono">${p.id}</span>
        <strong>${p.titulo}</strong><span class="dcl-cell-sub">${clienteSub(p)}</span>`);
    Modal.abrir('dcl-modal-eliminar');
}

function guardarEliminacion(form) {
    limpiarErrores(form);
    const id = form.elements.id.value;
    const p = state.pendientes.find((x) => x.id === id);
    if (!p) { Modal.cerrar(); return; }
    const motivo = ($('input[name="motivo"]:checked', form) || {}).value || '';
    const detalle = form.elements.detalle.value.trim();
    const errores = {};
    if (!motivo) errores.motivo = 'Elige el motivo.';
    if (detalle.length < 5) errores.detalle = 'Escribe brevemente por qué (mínimo 5 caracteres).';
    if (Object.keys(errores).length) { mostrarErrores(form, errores); return; }

    const r = {
        ...p,
        estado_previo: p.estado,
        estado: 'Eliminado',
        eliminacion: { fecha: isoLocal(Date.now()), usuario: state.yo.usuario, autor: autor(), motivo, detalle },
        seguimiento: [...(p.seguimiento || []), { fecha: state.hoy, autor: autor(), texto: `Requerimiento eliminado. Motivo: ${motivo} — ${detalle}`, visible_cliente: false }],
    };
    state.pendientes = state.pendientes.filter((x) => x.id !== id);
    state.eliminados.unshift(r);
    persistir([opGuardar('eliminados', r), opEliminar('pendientes', id)]);
    Modal.cerrar();
    renderTodo();
    UI.toast(`${id} eliminado. Queda en Historial › Requerimientos eliminados.`, 'ok');
}

function restaurarPendiente(id) {
    const e = state.eliminados.find((x) => x.id === id);
    if (!e || !state.yo.admin) return;
    if (!window.confirm(`¿Restaurar ${id}? Volverá a la lista de requerimientos activos.`)) return;
    const info = e.eliminacion || {};
    const { eliminacion, estado_previo: previo, ...resto } = e;
    const r = {
        ...resto,
        estado: previo && previo !== 'Eliminado' ? previo : 'Registrado',
        seguimiento: [...(e.seguimiento || []), {
            fecha: state.hoy, autor: autor(), visible_cliente: false,
            texto: `Requerimiento restaurado. Había sido eliminado${info.autor ? ` por ${info.autor}` : ''}${info.fecha ? ` el ${fmtFecha(info.fecha.slice(0, 10))}` : ''} (${info.motivo || 'sin motivo'}).`,
        }],
    };
    state.eliminados = state.eliminados.filter((x) => x.id !== id);
    state.pendientes.unshift(r);
    persistir([opGuardar('pendientes', r), opEliminar('eliminados', id)]);
    Modal.cerrar();
    renderTodo();
    UI.toast(`${id} restaurado.`, 'ok');
}

function renderEliminados() {
    const cuenta = region('eliminados-cuenta');
    if (cuenta) cuenta.textContent = state.eliminados.length ? String(state.eliminados.length) : '';
    const lista = [...state.eliminados].sort((a, b) => String((b.eliminacion || {}).fecha || '').localeCompare(String((a.eliminacion || {}).fecha || '')));
    if (!lista.length) {
        render(region('eliminados'), UI.vacio('No se ha eliminado ningún requerimiento.', 'fa-check-circle'));
        return;
    }
    render(region('eliminados'), html`<div class="dcl-table-wrap"><table class="dcl-table">
        <thead><tr><th scope="col">ID</th><th scope="col">Requerimiento / empresa</th><th scope="col">Motivo</th><th scope="col">Eliminado por</th><th scope="col"><span class="sr-only">Acciones</span></th></tr></thead>
        <tbody>${lista.map((p) => {
            const e = p.eliminacion || {};
            return html`<tr>
                <td class="dcl-mono">${p.id}</td>
                <td><span class="dcl-cell-main">${p.titulo}</span><span class="dcl-cell-sub">${clienteSub(p)}</span></td>
                <td><span class="dcl-pill">${e.motivo || '—'}</span>${e.detalle ? html`<span class="dcl-cell-sub">${e.detalle}</span>` : ''}</td>
                <td>${e.autor || '—'}<span class="dcl-cell-sub">${e.fecha ? fmtFecha(e.fecha.slice(0, 10)) : ''}</span></td>
                <td><div class="dcl-actions">
                    <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="ver-pendiente" data-id="${p.id}" aria-label="Ver ${p.id}" title="Ver detalle"><i class="fa fa-eye" aria-hidden="true"></i></button>
                    ${state.yo.admin ? html`<button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="restaurar-pendiente" data-id="${p.id}" aria-label="Restaurar ${p.id}" title="Restaurar"><i class="fa fa-undo" aria-hidden="true"></i></button>` : ''}
                </div></td>
            </tr>`;
        })}</tbody></table></div>`);
}

function abrirFormPendiente(id = null, preset = {}) {
    const form = $('#dcl-form-pendiente');
    form.reset();
    limpiarErrores(form);
    const p = id ? state.pendientes.find((x) => x.id === id) : null;
    $('#dcl-modal-pendiente-titulo').textContent = p ? `Editar ${p.id}` : 'Cargar requerimiento';
    $$('[data-solo-edicion]', form).forEach((el) => { el.hidden = !p; });
    form.elements.fecha_limite.min = p ? '' : state.hoy;
    form.elements.fecha_solicitud.max = state.hoy;
    const datos = p || preset;
    const e = empresaDe(datos);
    const g = grupoDe(datos);
    form.elements.grupo.value = g ? g.id : (preset.grupo || '');
    poblarEmpresas(form.elements.empresa_id);
    if (e) form.elements.empresa_id.value = e.id;
    if (p) {
        ['id', 'titulo', 'tipo', 'responsable', 'prioridad', 'fecha_limite', 'estado', 'descripcion', 'canal_entrada', 'tipo_solicitud']
            .forEach((k) => { form.elements[k].value = p[k] || ''; });
        form.elements.fecha_solicitud.value = p.fecha_solicitud || '';
    } else {
        form.elements.id.value = '';
        form.elements.fecha_limite.value = sumarDias(state.hoy, 5);
        form.elements.fecha_solicitud.value = state.hoy;
        form.elements.prioridad.value = 'Media';
        if (preset.tipo) form.elements.tipo.value = preset.tipo;
        if (state.usuarios.responsables.includes(state.usuarioActual)) form.elements.responsable.value = state.usuarioActual;
    }
    Modal.abrir('dcl-modal-pendiente');
}

function guardarPendiente(form) {
    limpiarErrores(form);
    const v = (k) => String(form.elements[k].value || '').trim();
    const datos = {
        id: v('id'), titulo: v('titulo'), tipo: v('tipo'), empresa_id: v('empresa_id') || null, responsable: v('responsable'),
        prioridad: v('prioridad'), fecha_solicitud: v('fecha_solicitud'), fecha_limite: v('fecha_limite'), estado: v('estado') || 'Registrado', descripcion: v('descripcion'),
        canal_entrada: v('canal_entrada'), tipo_solicitud: v('tipo_solicitud'),
    };
    const grupo = v('grupo');
    const archivo = form.elements.adjunto.files[0] || null;
    const existente = datos.id ? state.pendientes.find((x) => x.id === datos.id) : null;
    const errores = {};

    if (datos.titulo.length < 3) errores.titulo = 'Escribe el requerimiento (mínimo 3 caracteres).';
    if (!TIPOS.includes(datos.tipo)) errores.tipo = 'Selecciona la línea de negocio.';
    if (datos.empresa_id && !state.mapaEmpresas.has(datos.empresa_id)) errores.empresa_id = 'Empresa no válida.';
    // Sin empresa: el requerimiento aplica a todas las empresas del grupo.
    datos.grupo_id = grupo && !datos.empresa_id ? grupo : null;
    if (!grupo && datos.tipo && datos.tipo !== 'Interno') errores.grupo = 'Elige el cliente, o usa la línea «Interno» si no es de un cliente.';
    if (datos.responsable && !state.usuarios.responsables.includes(datos.responsable)) errores.responsable = 'Responsable no válido.';
    if (!PRIORIDADES.includes(datos.prioridad)) errores.prioridad = 'Prioridad no válida.';
    if (!ESTADOS.includes(datos.estado)) errores.estado = 'Estado no válido.';
    // Protocolo CX: el cierre siempre se hace con evidencia, desde el botón «Cerrar».
    else if (datos.estado === 'Cerrado') errores.estado = 'Para cerrar usa el botón «Cerrar» (✓): pide la evidencia del cierre.';
    if (datos.canal_entrada && !CANALES_ENTRADA.includes(datos.canal_entrada)) errores.canal_entrada = 'Canal no válido.';
    if (datos.tipo_solicitud && !TIPOS_SOLICITUD.includes(datos.tipo_solicitud)) errores.tipo_solicitud = 'Tipo no válido.';
    // Requerimientos importados sin fecha de solicitud (recurrentes): se pueden editar sin inventarla.
    if (existente && !existente.fecha_solicitud && !datos.fecha_solicitud) datos.fecha_solicitud = null;
    else if (!fechaValida(datos.fecha_solicitud)) errores.fecha_solicitud = 'Indica la fecha en que el cliente hizo la solicitud.';
    else if (datos.fecha_solicitud > state.hoy) errores.fecha_solicitud = 'La fecha de solicitud no puede ser futura.';
    const sinFechaPrevia = existente && !esFecha(existente.fecha_limite) && !datos.fecha_limite;
    if (sinFechaPrevia) { datos.fecha_limite = null; } else if (!fechaValida(datos.fecha_limite)) errores.fecha_limite = 'Indica la fecha límite.';
    else if (!existente && datos.fecha_limite < state.hoy) errores.fecha_limite = 'La fecha límite no puede ser anterior a hoy.';
    else if (!errores.fecha_solicitud && datos.fecha_solicitud && datos.fecha_limite < datos.fecha_solicitud) errores.fecha_limite = 'No puede ser anterior a la fecha de solicitud.';
    if (archivo) {
        const ext = archivo.name.split('.').pop().toLowerCase();
        if (!ADJ_EXTENSIONES.includes(ext)) errores.adjunto = 'Formato no permitido. Usa PDF, Excel, Word o imagen.';
        else if (archivo.size > ADJ_MAX_BYTES) errores.adjunto = 'El archivo supera los 10 MB.';
    }
    if (Object.keys(errores).length) { mostrarErrores(form, errores); return; }

    const nombreArchivo = archivo ? archivo.name : null;
    if (existente) {
        const antesResp = existente.responsable;
        Object.assign(existente, datos);
        if (esFecha(existente.fecha_limite)) existente.nota_fecha = '';
        if (nombreArchivo) existente.adjuntos.push(nombreArchivo);
        existente.seguimiento.push({ fecha: state.hoy, autor: autor(), texto: 'Se actualizaron los datos del requerimiento.', visible_cliente: false });
        if (!antesResp && datos.responsable) {
            existente.seguimiento.push({ fecha: state.hoy, autor: autor(), texto: `Responsable asignado: ${datos.responsable}.`, visible_cliente: false });
        }
        persistir([opGuardar('pendientes', existente)]);
        UI.toast(`${existente.id} actualizado.`, 'ok');
    } else {
        const nuevo = crearRequerimiento(datos, nombreArchivo ? [nombreArchivo] : []);
        persistir([opGuardar('pendientes', nuevo, true)]);
        UI.toast(nuevo.responsable ? `${nuevo.id} cargado.` : `${nuevo.id} cargado y marcado como pendiente por asignar responsable.`, nuevo.responsable ? 'ok' : 'aviso');
    }
    Modal.cerrar();
    renderTodo();
}

function crearRequerimiento(datos, adjuntos = [], notaExtra = null) {
    state.secuencia.req += 1;
    const seg = [{ fecha: state.hoy, autor: autor(), texto: 'Solicitud recibida y registrada.', visible_cliente: true }];
    if (notaExtra) seg.push({ fecha: state.hoy, autor: autor(), texto: notaExtra, visible_cliente: false });
    const nuevo = {
        canal_entrada: '', tipo_solicitud: '', escalamientos: [],
        ...datos,
        id: `REQ-${state.secuencia.req}`,
        estado: 'Registrado',
        fecha_carga: state.hoy,
        creado_en: isoLocal(ahoraMs()),
        adjuntos,
        seguimiento: seg,
    };
    state.pendientes.unshift(nuevo);
    return nuevo;
}

function abrirAsignar(id, desdeDetalle) {
    const p = state.pendientes.find((x) => x.id === id);
    if (!p) return;
    const form = $('#dcl-form-asignar');
    form.reset();
    limpiarErrores(form);
    form.elements.id.value = p.id;
    const a = alertaAsignacion(p);
    render(region('asignar-info'), html`<strong>${p.id}</strong> · ${p.titulo}<br>${nombreEmpresa(p)}${a ? html` · ${asigBadge(a)}` : ''}`);
    state.asignarDesdeDetalle = !!desdeDetalle;
    Modal.abrir('dcl-modal-asignar');
}

function guardarAsignacion(form) {
    limpiarErrores(form);
    const p = state.pendientes.find((x) => x.id === form.elements.id.value);
    const resp = form.elements.responsable.value;
    if (!p) { Modal.cerrar(); return; }
    if (!state.usuarios.responsables.includes(resp)) { mostrarErrores(form, { responsable: 'Selecciona el responsable.' }); return; }
    p.responsable = resp;
    p.seguimiento.push({ fecha: state.hoy, autor: autor(), texto: `Responsable asignado: ${resp}.`, visible_cliente: false });
    persistir([opGuardar('pendientes', p)]);
    UI.toast(`${p.id} asignado a ${resp}.`, 'ok');
    Modal.cerrar();
    renderTodo();
    if (state.asignarDesdeDetalle) verPendiente(p.id);
}

/** Protocolo CX: todo cierre lleva evidencia (qué se hizo y, si hay, el soporte). */
function cerrarPendiente(id) {
    const p = state.pendientes.find((x) => x.id === id);
    if (!p) return;
    const form = $('#dcl-form-cierre');
    form.reset();
    limpiarErrores(form);
    form.elements.id.value = p.id;
    form.elements.visible_cliente.checked = true;
    render(region('cierre-info'), html`<strong>${p.id}</strong> · ${p.titulo}<br>${clienteSub(p)}`);
    Modal.abrir('dcl-modal-cierre');
}

function guardarCierre(form) {
    limpiarErrores(form);
    const p = state.pendientes.find((x) => x.id === form.elements.id.value);
    if (!p) { Modal.cerrar(); return; }
    const nota = String(form.elements.nota.value || '').trim();
    const archivo = form.elements.evidencia.files[0] || null;
    const errores = {};
    if (nota.length < 10) errores.nota = 'Describe cómo se resolvió (mínimo 10 caracteres).';
    if (archivo) {
        const ext = archivo.name.split('.').pop().toLowerCase();
        if (!ADJ_EXTENSIONES.includes(ext)) errores.evidencia = 'Formato no permitido. Usa PDF, Excel, Word o imagen.';
        else if (archivo.size > ADJ_MAX_BYTES) errores.evidencia = 'El archivo supera los 10 MB.';
    }
    if (Object.keys(errores).length) { mostrarErrores(form, errores); return; }
    p.estado = 'Cerrado';
    if (archivo) p.adjuntos.push(archivo.name);
    p.evidencia_cierre = { fecha: state.hoy, autor: autor(), nota, archivo: archivo ? archivo.name : '' };
    p.seguimiento.push({ fecha: state.hoy, autor: autor(), texto: `Solicitud resuelta: ${nota}`, visible_cliente: form.elements.visible_cliente.checked });
    const h = moverAHistorial(p);
    persistir([opEliminar('pendientes', p.id), opGuardar('historial', h)]);
    Modal.cerrar();
    UI.toast(`${p.id} cerrado con evidencia y enviado al historial.`, 'ok');
    renderTodo();
}

// ---------------------------------------------------------------------------
// Escalamiento al KAM o a Gerencia
// ---------------------------------------------------------------------------
function abrirEscalar(id) {
    const p = state.pendientes.find((x) => x.id === id);
    if (!p) return;
    const form = $('#dcl-form-escalar');
    form.reset();
    limpiarErrores(form);
    form.elements.id.value = p.id;
    form.elements.nivel.value = nivelEscalamiento(p) === 'KAM' ? 'Gerencia' : 'KAM';
    const a = alertaEscalar(p);
    if (a) form.elements.motivo.value = p.prioridad === 'Crítica' ? 'Bloqueo que compromete ingresos' : 'Incumplimiento de ANS';
    const ficha = state.fichas[(grupoDe(p) || {}).id] || {};
    render(region('escalar-info'), html`
        <dl class="dcl-detail-grid">
            <div><dt>Cliente y caso</dt><dd>${clienteSub(p)} · ${p.id}</dd></div>
            <div><dt>Qué se solicitó</dt><dd>${p.titulo}</dd></div>
            <div><dt>Fecha comprometida</dt><dd>${esFecha(p.fecha_limite) ? fmtFecha(p.fecha_limite) : (p.nota_fecha || 'Por definir')}</dd></div>
            <div><dt>Nivel actual</dt><dd>${nivelEscalamiento(p)}</dd></div>
            <div><dt>KAM del cliente</dt><dd>${ficha.kam || 'Por definir'}</dd></div>
        </dl>`);
    Modal.abrir('dcl-modal-escalar');
}

function guardarEscalamiento(form) {
    limpiarErrores(form);
    const p = state.pendientes.find((x) => x.id === form.elements.id.value);
    if (!p) { Modal.cerrar(); return; }
    const v = (k) => String(form.elements[k].value || '').trim();
    const e = { fecha: state.hoy, autor: autor(), nivel: v('nivel'), motivo: v('motivo'), hecho: v('hecho'), impacto: v('impacto'), necesita: v('necesita') };
    const errores = {};
    if (!NIVELES_ESCALAMIENTO.includes(e.nivel)) errores.nivel = 'Selecciona a quién se escala.';
    if (!MOTIVOS_ESCALAMIENTO.includes(e.motivo)) errores.motivo = 'Selecciona el motivo.';
    if (e.hecho.length < 5) errores.hecho = 'Cuenta qué se ha hecho hasta ahora.';
    if (e.necesita.length < 5) errores.necesita = 'Indica qué se necesita del KAM o de Gerencia.';
    if (Object.keys(errores).length) { mostrarErrores(form, errores); return; }
    p.escalamientos = [...(p.escalamientos || []), e];
    p.seguimiento.push({ fecha: state.hoy, autor: autor(), texto: `Escalado a ${e.nivel} (${e.motivo}). Se necesita: ${e.necesita}`, visible_cliente: false });
    persistir([opGuardar('pendientes', p)]);
    Modal.cerrar();
    UI.toast(`${p.id} escalado a ${e.nivel}.`, 'ok');
    renderTodo();
}

function moverAHistorial(p) {
    state.pendientes = state.pendientes.filter((x) => x !== p);
    const h = {
        id: p.id, titulo: p.titulo, empresa_id: p.empresa_id, grupo_id: p.grupo_id || null, tipo: p.tipo, responsable: p.responsable, prioridad: p.prioridad,
        fecha_carga: p.fecha_carga, fecha_solicitud: fechaSol(p), fecha_limite: p.fecha_limite, nota_fecha: p.nota_fecha || '', fecha_cierre: state.hoy,
        documentos: p.adjuntos.slice(), descripcion: p.descripcion, seguimiento: p.seguimiento, estado: 'Cerrado', acta_id: p.acta_id || null,
        canal_entrada: p.canal_entrada || '', tipo_solicitud: p.tipo_solicitud || '', escalamientos: p.escalamientos || [], evidencia_cierre: p.evidencia_cierre || null,
    };
    state.historial.unshift(h);
    return h;
}

function agregarComentario(form) {
    const p = state.pendientes.find((x) => x.id === form.dataset.id);
    const texto = String(form.elements.texto.value || '').trim();
    if (!p) return;
    if (texto.length < 3) { UI.toast('Escribe el seguimiento antes de agregarlo.', 'error'); return; }
    const visible = form.elements.visible_cliente.checked;
    p.seguimiento.push({ fecha: state.hoy, autor: autor(), texto, visible_cliente: visible });
    persistir([opGuardar('pendientes', p)]);
    UI.toast(visible ? 'Seguimiento agregado. El cliente lo verá en su vista y en el acta.' : 'Seguimiento interno agregado.', 'ok');
    verPendiente(p.id);
}

// ---------------------------------------------------------------------------
// VISTA CLIENTE (para presentar: sin datos internos)
// ---------------------------------------------------------------------------
function solicitudesCliente(f) {
    const desde30 = sumarDias(state.hoy, -30);
    return [...state.pendientes, ...state.historial]
        .filter((p) => grupoDe(p) && coincideCliente(p, { grupo: f.grupo, empresa: f.empresa }))
        .filter((p) => {
            if (f.alcance === 'abiertas') return p.estado !== 'Cerrado';
            if (f.alcance === '30') return p.estado !== 'Cerrado' || (p.fecha_cierre && p.fecha_cierre >= desde30);
            return true;
        })
        .sort((a, b) => (a.estado === 'Cerrado') - (b.estado === 'Cerrado') || String(a.fecha_limite).localeCompare(String(b.fecha_limite)));
}

function renderVistaCliente() {
    const f = state.filtrosCli;
    $$('[data-requiere-cliente]').forEach((b) => { b.disabled = !f.grupo; });
    const cont = region('vista-cliente');
    if (!f.grupo) {
        render(cont, UI.vacio('Selecciona el grupo empresarial del cliente para preparar la presentación.', 'fa-desktop'));
        return;
    }
    const grupo = state.mapaGrupos.get(f.grupo);
    const empresa = f.empresa ? state.mapaEmpresas.get(f.empresa) : null;
    const lista = solicitudesCliente(f);
    const abiertas = lista.filter((p) => p.estado !== 'Cerrado');
    const requiereInfo = abiertas.filter((p) => p.estado === 'Pendiente cliente');
    const resueltas = lista.filter((p) => p.estado === 'Cerrado');
    const aTiempo = resueltas.filter((p) => !esFecha(p.fecha_limite) || p.fecha_cierre <= p.fecha_limite).length;
    const variasEmpresas = !empresa && empresasDeGrupo(f.grupo).length > 1;
    const alcanceTxt = { 30: 'Solicitudes en curso y resueltas en los últimos 30 días', abiertas: 'Solicitudes en curso', todo: 'Todo el historial de solicitudes' }[f.alcance];

    render(cont, html`
        <div class="dcl-pres">
            <header class="dcl-pres__head">
                <div>
                    <img src="assets/logo-bymedia-blanco.png" alt="By Media" class="dcl-pres__marca">
                    <h2 class="dcl-pres__cliente">${empresa ? empresa.nombre : grupo.nombre}</h2>
                    <p class="dcl-pres__sub">${alcanceTxt} · corte ${fmtFechaActa(state.hoy)}</p>
                </div>
            </header>

            <div class="dcl-kpis">
                <div class="dcl-kpi dcl-kpi--azul"><span class="dcl-kpi__label">Solicitudes</span><span class="dcl-kpi__value">${lista.length}</span><span class="dcl-kpi__foot">En el alcance seleccionado</span></div>
                <div class="dcl-kpi dcl-kpi--azul"><span class="dcl-kpi__label">En proceso</span><span class="dcl-kpi__value">${abiertas.length - requiereInfo.length}</span><span class="dcl-kpi__foot">Las estamos gestionando</span></div>
                <div class="dcl-kpi dcl-kpi--naranja"><span class="dcl-kpi__label">Requieren información suya</span><span class="dcl-kpi__value">${requiereInfo.length}</span><span class="dcl-kpi__foot">Necesitamos un dato o documento</span></div>
                <div class="dcl-kpi dcl-kpi--verde"><span class="dcl-kpi__label">Resueltas</span><span class="dcl-kpi__value">${resueltas.length}</span><span class="dcl-kpi__foot">${resueltas.length ? `${pct(aTiempo, resueltas.length)} % dentro de la fecha compromiso` : 'Sin resueltas en el periodo'}</span></div>
            </div>

            ${requiereInfo.length ? html`
            <div class="dcl-pres__aviso" role="note">
                <h3><i class="fa fa-hand-paper-o" aria-hidden="true"></i> Necesitamos su apoyo con ${requiereInfo.length} ${plural(requiereInfo.length, 'solicitud', 'solicitudes')}</h3>
                <ul>${requiereInfo.map((p) => {
        // Lo que necesitamos: último comentario visible (sin el de registro) o, si no hay, la descripción.
        const ult = (p.seguimiento || []).filter((s) => s.visible_cliente).slice(1).slice(-1)[0];
        const detalle = ult ? ult.texto : p.descripcion;
        return html`<li><strong>${p.id} · ${p.titulo}</strong>${detalle ? html` — ${detalle}` : ''}</li>`;
    })}</ul>
            </div>` : ''}

            ${lista.length ? html`
            <div class="dcl-table-wrap">
                <table class="dcl-table dcl-table--cliente">
                    <thead><tr>
                        <th scope="col">Solicitud</th>${variasEmpresas ? html`<th scope="col">Empresa</th>` : ''}<th scope="col">Servicio</th>
                        <th scope="col">Solicitada</th><th scope="col">Fecha compromiso</th><th scope="col">Estado</th>
                        <th scope="col">Resuelta</th><th scope="col">Documentos</th><th scope="col"><span class="sr-only">Detalle</span></th>
                    </tr></thead>
                    <tbody>${lista.map((p) => {
        const docs = (p.adjuntos || p.documentos || []).length;
        return html`
                        <tr>
                            <td><span class="dcl-mono">${p.id}</span><span class="dcl-cell-main" style="display:block">${p.titulo}</span></td>
                            ${variasEmpresas ? html`<td>${nombreEmpresa(p)}</td>` : ''}
                            <td>${p.tipo}</td>
                            <td>${fmtFecha(fechaSol(p))}</td>
                            <td>${fmtFecha(p.fecha_limite)}</td>
                            <td><span class="dcl-pill ${estadoClase(p.estado)}">${ESTADO_CLIENTE[p.estado] || p.estado}</span></td>
                            <td>${fmtFecha(p.fecha_cierre)}</td>
                            <td>${docs ? html`<i class="fa fa-paperclip" aria-hidden="true"></i> ${docs}` : '—'}</td>
                            <td><button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="ver-cliente" data-id="${p.id}">Ver</button></td>
                        </tr>`;
    })}
                    </tbody>
                </table>
            </div>` : UI.vacio('Este cliente no tiene solicitudes en el alcance seleccionado.', 'fa-check-circle')}
        </div>`);
}

function pantallaCompleta() {
    const el = $('#dcl-presentacion');
    if (document.fullscreenElement) { document.exitFullscreen(); return; }
    if (el.requestFullscreen) el.requestFullscreen().catch(() => UI.toast('El navegador no permitió la pantalla completa.', 'info'));
}

// ---------------------------------------------------------------------------
// PROSPECTOS
// ---------------------------------------------------------------------------
const nombreEtapa = (id) => (TODAS_ETAPAS.find((e) => e.id === id) || { nombre: id }).nombre;
const pasoEtapa = (id) => ETAPAS.findIndex((e) => e.id === id) + 1;

function prospectosFiltrados() {
    const f = state.filtrosPros;
    const q = norm(f.q);
    return state.prospectos.filter((p) => {
        if (!f.perdidos && p.etapa === 'perdido') return false;
        if (q && !norm(`${p.empresa} ${p.nit} ${p.contacto}`).includes(q)) return false;
        if (f.asesor && p.asesor !== f.asesor) return false;
        if (f.canal && p.canal !== f.canal) return false;
        if (f.modelo === 'afiliaciones' && !p.modelos.afiliaciones) return false;
        if (f.modelo === 'software' && !p.modelos.software) return false;
        if ((f.modelo === 'Transaccional' || f.modelo === 'Recaudo') && p.modelos.recobros !== f.modelo) return false;
        return true;
    });
}

function renderProspectos() {
    const lista = prospectosFiltrados();
    const enProceso = lista.filter((p) => ETAPAS_ACTIVAS.includes(p.etapa));
    const valor = enProceso.reduce((s, p) => s + (Number(p.valor_estimado) || 0), 0);
    const pond = enProceso.reduce((s, p) => s + ponderado(p), 0);
    const ganados = lista.filter((p) => p.etapa === 'ganado');
    const vencidos = enProceso.filter((p) => esFecha(p.proximo_seguimiento) && p.proximo_seguimiento < state.hoy).length;
    const sinGestion = enProceso.filter(faltaGestion).length;

    render(region('resumen-embudo'), html`
        <span><strong>${enProceso.length}</strong> en proceso</span>
        <span><strong>${fmtCOP(valor)}</strong> bruto</span>
        <span title="Valor × probabilidad de la etapa"><strong>${fmtCOP(pond)}</strong> ponderado</span>
        <span><strong>${ganados.length}</strong> ${plural(ganados.length, 'cliente activo', 'clientes activos')}</span>
        ${vencidos ? html`<span class="dcl-seg-vencido"><i class="fa fa-exclamation-circle" aria-hidden="true"></i> ${vencidos} ${plural(vencidos, 'seguimiento vencido', 'seguimientos vencidos')}</span>` : ''}
        ${sinGestion ? html`<span class="dcl-txt-naranja"><i class="fa fa-flag" aria-hidden="true"></i> ${sinGestion} sin próxima acción o fecha</span>` : ''}`);

    $$('[data-action="vista-prospectos"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.vista === state.vistaProspectos)));

    if (!lista.length) {
        render(region('prospectos'), UI.vacio('No hay prospectos que coincidan con los filtros.', 'fa-search'));
        return;
    }
    if (state.vistaProspectos === 'tabla') renderProspectosTabla(lista);
    else renderProspectosKanban(lista);
}

function tarjetaProspecto(p) {
    const activo = ETAPAS_ACTIVAS.includes(p.etapa);
    return html`
        <article class="dcl-pcard ${p.grupo_id ? 'dcl-pcard--cross' : ''}" draggable="true" data-pid="${p.id}" aria-label="${p.empresa}">
            <div class="dcl-pcard__empresa">${p.empresa}</div>
            <div class="dcl-pcard__meta"><i class="fa fa-user" aria-hidden="true"></i> ${p.asesor} · ${p.canal || 'Sin canal'}</div>
            ${modelosChips(p.modelos)}
            ${p.radicacion_mes || p.estado_contrato === 'Firmado' ? html`<div class="dcl-pcard__meta">${p.radicacion_mes ? html`<i class="fa fa-files-o" aria-hidden="true"></i> ${p.radicacion_mes} radicaciones/mes` : ''}${p.estado_contrato === 'Firmado' ? html` <span class="dcl-pill dcl-pill--verde">Contrato firmado</span>` : ''}</div>` : ''}
            <div class="dcl-pcard__valor">${fmtCOP(p.valor_estimado)}${activo ? html` <span class="dcl-pcard__pond" title="Ponderado al ${probEtapa(p.etapa)} %">→ ${fmtCOPCorto(ponderado(p))}</span>` : ''}</div>
            ${p.etapa === 'perdido' ? html`<div class="dcl-pcard__meta">Motivo: ${p.motivo_perdida || 'Sin registrar'}</div>`
        : p.etapa === 'ganado' ? html`<div class="dcl-pcard__meta"><i class="fa fa-check-circle" aria-hidden="true"></i> Cliente activo</div>`
            : html`
                ${p.proxima_accion ? html`<div class="dcl-pcard__accion"><i class="fa fa-arrow-right" aria-hidden="true"></i> ${p.proxima_accion}</div>` : ''}
                ${seguimientoTexto(p.proximo_seguimiento)}
                ${p.bloqueador ? html`<div class="dcl-pcard__bloq"><i class="fa fa-ban" aria-hidden="true"></i> ${p.bloqueador}</div>` : ''}
                ${faltaGestion(p) ? html`<span class="dcl-pill dcl-pill--naranja">Falta gestión</span>` : ''}`}
            <div class="dcl-pcard__foot">
                <span class="dcl-mono">${p.id}</span>
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="editar-prospecto" data-id="${p.id}">Abrir</button>
            </div>
        </article>`;
}

function renderProspectosKanban(lista) {
    const columnas = state.filtrosPros.perdidos ? TODAS_ETAPAS : ETAPAS;
    render(region('prospectos'), html`
        <p class="dcl-card__hint"><i class="fa fa-arrows" aria-hidden="true"></i> Arrastra una tarjeta a otra columna para cambiar su etapa, o ábrela para editarla.</p>
        <div class="dcl-kanban">${columnas.map((e, i) => {
        const items = lista.filter((p) => p.etapa === e.id);
        const suma = items.reduce((s, p) => s + (Number(p.valor_estimado) || 0), 0);
        return html`
            <section class="dcl-col dcl-col--${e.id}" data-etapa="${e.id}" aria-label="${e.nombre}">
                <header class="dcl-col__head">
                    <div class="dcl-col__step">${e.id === 'perdido' ? 'Cerrado' : `Etapa ${i + 1} de ${ETAPAS.length} · ${e.prob} %`}</div>
                    <h3 class="dcl-col__title">${e.nombre}<span class="dcl-col__count">${items.length}</span></h3>
                    <div class="dcl-col__sum">${fmtCOPCorto(suma)}${e.id !== 'perdido' && e.id !== 'ganado' ? ` · pond. ${fmtCOPCorto((suma * e.prob) / 100)}` : ''}</div>
                </header>
                <div class="dcl-col__body">${items.length ? items.map(tarjetaProspecto) : html`<div class="dcl-col__empty">Sin prospectos</div>`}</div>
            </section>`;
    })}
        </div>`);
}

function renderProspectosTabla(lista) {
    const ordenados = lista.slice().sort((a, b) => TODAS_ETAPAS.findIndex((e) => e.id === b.etapa) - TODAS_ETAPAS.findIndex((e) => e.id === a.etapa));
    render(region('prospectos'), html`
        <div class="dcl-table-wrap">
            <table class="dcl-table">
                <thead><tr>
                    <th scope="col">Empresa</th><th scope="col">Modelos</th><th scope="col">Asesor / canal</th>
                    <th scope="col">Etapa</th><th scope="col">Valor</th><th scope="col">Ponderado</th>
                    <th scope="col">Próxima acción</th><th scope="col">Bloqueador</th><th scope="col"><span class="sr-only">Acciones</span></th>
                </tr></thead>
                <tbody>${ordenados.map((p) => {
        const paso = pasoEtapa(p.etapa);
        const activo = ETAPAS_ACTIVAS.includes(p.etapa);
        return html`
                    <tr>
                        <td><span class="dcl-cell-main">${p.empresa}</span><span class="dcl-cell-sub">NIT ${p.nit || '—'} · ${p.contacto || 'Sin contacto'}</span></td>
                        <td>${modelosChips(p.modelos)}</td>
                        <td>${p.asesor}<span class="dcl-cell-sub">${p.canal || 'Sin canal'}</span></td>
                        <td style="min-width:170px">
                            <span class="dcl-pill ${p.etapa === 'ganado' ? 'dcl-pill--verde' : p.etapa === 'perdido' ? 'dcl-pill--rojo' : 'dcl-pill--azul'}">${nombreEtapa(p.etapa)} · ${probEtapa(p.etapa)} %</span>
                            ${p.etapa === 'perdido' ? '' : html`<div class="dcl-progress" aria-label="Etapa ${paso} de ${ETAPAS.length}">${ETAPAS.map((e, i) => html`<span class="${i < paso ? 'on' : ''}"></span>`)}</div>`}
                        </td>
                        <td>${fmtCOP(p.valor_estimado)}</td>
                        <td><strong>${activo ? fmtCOP(ponderado(p)) : '—'}</strong></td>
                        <td>${activo ? html`${p.proxima_accion || html`<span class="dcl-pill dcl-pill--naranja">Falta gestión</span>`}<span class="dcl-cell-sub">${seguimientoTexto(p.proximo_seguimiento)}</span>` : '—'}</td>
                        <td>${p.bloqueador ? html`<span class="dcl-txt-naranja">${p.bloqueador}</span>` : '—'}</td>
                        <td><div class="dcl-actions"><button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="editar-prospecto" data-id="${p.id}">Abrir</button></div></td>
                    </tr>`;
    })}
                </tbody>
            </table>
        </div>`);
}

const CAMPOS_PROSPECTO = ['id', 'grupo_id', 'empresa', 'nit', 'contacto', 'telefono', 'correo', 'asesor', 'canal', 'empleados', 'valor_estimado', 'etapa',
    'ultimo_contacto', 'proxima_accion', 'proximo_seguimiento', 'bloqueador', 'motivo_perdida', 'observaciones', 'radicacion_mes', 'estado_contrato'];

function abrirFormProspecto(id = null, preset = null) {
    const form = $('#dcl-form-prospecto');
    form.reset();
    limpiarErrores(form);
    const p = id ? state.prospectos.find((x) => x.id === id) : preset;
    $('#dcl-modal-prospecto-titulo').textContent = id && p ? p.empresa : (preset ? 'Nuevo prospecto de venta cruzada' : 'Nuevo prospecto');
    if (p) {
        CAMPOS_PROSPECTO.forEach((k) => { form.elements[k].value = p[k] ?? ''; });
        if (!id) form.elements.id.value = '';
        form.elements.mod_afiliaciones.checked = !!p.modelos.afiliaciones;
        form.elements.mod_recobros.checked = !!p.modelos.recobros;
        form.elements.mod_software.checked = !!p.modelos.software;
        $$('input[name="recobros_tipo"]', form).forEach((r) => { r.checked = r.value === p.modelos.recobros; });
    } else {
        form.elements.id.value = '';
        form.elements.grupo_id.value = '';
        form.elements.etapa.value = 'nuevo';
        form.elements.estado_contrato.value = 'No aplica';
        form.elements.ultimo_contacto.value = state.hoy;
        form.elements.asesor.value = state.usuarioActual;
    }
    sincronizarRecobros(form);
    sincronizarMotivo(form);
    Modal.abrir('dcl-modal-prospecto');
}

function sincronizarRecobros(form) {
    const activo = form.elements.mod_recobros.checked;
    const fs = $('.dcl-recobros-tipo', form);
    fs.disabled = !activo;
    if (!activo) $$('input[name="recobros_tipo"]', form).forEach((r) => { r.checked = false; });
}

function sincronizarMotivo(form) {
    const etapa = form.elements.etapa.value;
    $('[data-motivo-perdida]', form).hidden = etapa !== 'perdido';
    const ayuda = $('[data-region="prob-etapa"]', form);
    if (ayuda) ayuda.textContent = etapa ? `Probabilidad de cierre en esta etapa: ${probEtapa(etapa)} %` : '';
}

function guardarProspecto(form) {
    limpiarErrores(form);
    const v = (k) => String(form.elements[k].value || '').trim();
    const recobrosTipo = ($('input[name="recobros_tipo"]:checked', form) || {}).value || null;
    const datos = {
        id: v('id'), grupo_id: v('grupo_id') || null, empresa: v('empresa'), nit: v('nit'), contacto: v('contacto'), telefono: v('telefono'),
        correo: v('correo'), asesor: v('asesor'), canal: v('canal'), etapa: v('etapa'), ultimo_contacto: v('ultimo_contacto'),
        proxima_accion: v('proxima_accion'), proximo_seguimiento: v('proximo_seguimiento'), bloqueador: v('bloqueador'),
        motivo_perdida: v('motivo_perdida'), observaciones: v('observaciones'),
        radicacion_mes: v('radicacion_mes'), estado_contrato: v('estado_contrato') || 'No aplica',
        empleados: v('empleados') === '' ? 0 : Number(v('empleados')),
        valor_estimado: v('valor_estimado') === '' ? 0 : Number(v('valor_estimado')),
        modelos: {
            afiliaciones: form.elements.mod_afiliaciones.checked,
            recobros: form.elements.mod_recobros.checked ? recobrosTipo : null,
            software: form.elements.mod_software.checked,
        },
    };
    const errores = {};
    if (datos.empresa.length < 2) errores.empresa = 'Escribe el nombre de la empresa.';
    if (datos.nit && !/^[0-9.-]{5,15}$/.test(datos.nit)) errores.nit = 'NIT no válido (solo números, puntos y guion).';
    if (datos.telefono && !/^[0-9+\s()-]{7,20}$/.test(datos.telefono)) errores.telefono = 'Teléfono no válido.';
    if (datos.correo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(datos.correo)) errores.correo = 'Correo no válido.';
    if (datos.asesor.length < 3) errores.asesor = 'Escribe el nombre del asesor responsable.';
    if (!CANALES.includes(datos.canal)) errores.canal = 'Selecciona el canal de origen.';
    if (!ESTADOS_CONTRATO.includes(datos.estado_contrato)) errores.estado_contrato = 'Estado de contrato no válido.';
    if (!TODAS_ETAPAS.some((e) => e.id === datos.etapa)) errores.etapa = 'Selecciona la etapa.';
    if (!datos.modelos.afiliaciones && !form.elements.mod_recobros.checked && !datos.modelos.software) {
        errores.modelos = 'Selecciona al menos un modelo de negocio.';
    } else if (form.elements.mod_recobros.checked && !recobrosTipo) {
        errores.modelos = 'Indica si recobros es Transaccional o Recaudo (solo una).';
    }
    if (!Number.isInteger(datos.empleados) || datos.empleados < 0) errores.empleados = 'Número de empleados no válido.';
    if (!Number.isFinite(datos.valor_estimado) || datos.valor_estimado < 0) errores.valor_estimado = 'Valor no válido.';
    if (datos.ultimo_contacto && !fechaValida(datos.ultimo_contacto)) errores.ultimo_contacto = 'Fecha no válida.';
    if (datos.proximo_seguimiento && !fechaValida(datos.proximo_seguimiento)) errores.proximo_seguimiento = 'Fecha no válida.';
    if (datos.etapa === 'perdido' && datos.motivo_perdida.length < 3) errores.motivo_perdida = 'Indica el motivo de la pérdida.';
    if (Object.keys(errores).length) { mostrarErrores(form, errores); return; }

    if (datos.etapa !== 'perdido') datos.motivo_perdida = '';
    const existente = datos.id ? state.prospectos.find((x) => x.id === datos.id) : null;
    if (existente) {
        const antes = existente.etapa;
        Object.assign(existente, datos);
        persistir([opGuardar('prospectos', existente)]);
        agregarAlCatalogo('asesores', [datos.asesor]);
        UI.toast(antes !== datos.etapa ? `${existente.empresa} pasó a "${nombreEtapa(datos.etapa)}".` : `${existente.empresa} actualizado.`, 'ok');
    } else {
        state.secuencia.pro += 1;
        const nuevo = { ...datos, id: `PRO-${state.secuencia.pro}` };
        state.prospectos.unshift(nuevo);
        persistir([opGuardar('prospectos', nuevo, true)]);
        agregarAlCatalogo('asesores', [datos.asesor]);
        UI.toast(`${datos.empresa} agregado a "${nombreEtapa(datos.etapa)}".`, 'ok');
    }
    if (!datos.proxima_accion && ETAPAS_ACTIVAS.includes(datos.etapa)) UI.toast('Recuerda definir la próxima acción: sin ella el prospecto queda marcado como «Falta gestión».', 'aviso');
    Modal.cerrar();
    renderTodo();
}

function moverProspecto(id, etapa) {
    const p = state.prospectos.find((x) => x.id === id);
    if (!p || p.etapa === etapa) return;
    if (etapa === 'perdido') {
        // Perdido exige motivo: se completa en el formulario.
        abrirFormProspecto(id);
        const form = $('#dcl-form-prospecto');
        form.elements.etapa.value = 'perdido';
        sincronizarMotivo(form);
        setTimeout(() => form.elements.motivo_perdida.focus(), 80);
        return;
    }
    p.etapa = etapa;
    p.ultimo_contacto = state.hoy;
    persistir([opGuardar('prospectos', p)]);
    UI.toast(etapa === 'ganado' ? `¡${p.empresa} ahora es cliente activo!` : `${p.empresa} pasó a "${nombreEtapa(etapa)}" (${probEtapa(etapa)} %).`, 'ok');
    renderTodo();
}

// ---------------------------------------------------------------------------
// PORTAFOLIO Y VENTA CRUZADA
// ---------------------------------------------------------------------------
const servicioEmpresa = (s) => state.mapaEmpresas.get(s.empresa_id);

/** Por grupo: qué líneas tiene (activo/piloto), cuáles están en el embudo y cuáles son huecos. */
function matrizVentaCruzada() {
    // "POR IDENTIFICAR" agrupa NIT sin empresa confirmada: no es un cliente para venta cruzada.
    return state.grupos.filter((g) => g.nombre !== 'POR IDENTIFICAR').map((g) => {
        const empresas = empresasDeGrupo(g.id);
        const ids = new Set(empresas.map((e) => e.id));
        const servicios = state.portafolio.filter((s) => ids.has(s.empresa_id));
        const celdas = LINEAS.map((linea) => {
            const sl = servicios.filter((s) => s.linea === linea);
            const n = new Set(sl.map((s) => s.empresa_id)).size;
            if (sl.some((s) => s.estado === 'Activo')) return { linea, estado: 'activo', n };
            if (sl.length) return { linea, estado: 'piloto', n };
            const m = LINEA_A_MODELOS[linea];
            const pros = state.prospectos.find((p) => p.grupo_id === g.id && ETAPAS_ACTIVAS.includes(p.etapa)
                && ((m.afiliaciones && p.modelos.afiliaciones) || (m.software && p.modelos.software) || (m.recobros && p.modelos.recobros === m.recobros)));
            if (pros) return { linea, estado: 'pipeline', prospecto: pros };
            return { linea, estado: 'hueco' };
        });
        const tiene = celdas.filter((c) => c.estado === 'activo' || c.estado === 'piloto').map((c) => c.linea);
        return { grupo: g, empresas, servicios, celdas, tiene, peso: empresas.length * (g.segmento === 'Enterprise' ? 2 : 1) };
    }).sort((a, b) => b.empresas.length - a.empresas.length || a.grupo.nombre.localeCompare(b.grupo.nombre));
}

function explorarVentaCruzada(grupoId, linea) {
    const g = state.mapaGrupos.get(grupoId);
    if (!g) return;
    const ids = new Set(empresasDeGrupo(grupoId).map((e) => e.id));
    const kam = (state.portafolio.find((s) => ids.has(s.empresa_id) && state.usuarios.asesores.includes(s.kam)) || {}).kam || '';
    activarTab('prospectos');
    abrirFormProspecto(null, {
        grupo_id: g.id, empresa: `${g.nombre} (cliente actual)`, nit: '', contacto: '', telefono: '', correo: '',
        asesor: kam, canal: 'Venta cruzada', empleados: 0, valor_estimado: 0, etapa: 'nuevo', ultimo_contacto: state.hoy,
        proxima_accion: `Presentar ${LINEA_CORTA[linea]} al grupo`, proximo_seguimiento: sumarDias(state.hoy, 7), bloqueador: '',
        motivo_perdida: '', observaciones: `Venta cruzada: el grupo aún no tiene ${linea}.`, modelos: { ...LINEA_A_MODELOS[linea] },
    });
}

function renovacionBadge(fecha) {
    if (!esFecha(fecha)) return html`<span class="dcl-cell-sub">Por definir</span>`;
    const d = diasEntre(state.hoy, fecha);
    if (d < 0) return html`<span class="dcl-pill dcl-pill--rojo">Vencida hace ${-d} ${plural(-d, 'día', 'días')}</span>`;
    if (d <= 30) return html`<span class="dcl-pill dcl-pill--naranja">${fmtFecha(fecha)} · ${d} días</span>`;
    if (d <= 90) return html`<span class="dcl-pill dcl-pill--azul">${fmtFecha(fecha)} · ${d} días</span>`;
    return fmtFecha(fecha);
}

function renderPortafolio() {
    const matriz = matrizVentaCruzada();
    const total = state.portafolio.length;
    const pilotos = state.portafolio.filter((s) => s.estado === 'Piloto').length;
    const conServicio = new Set(state.portafolio.map((s) => s.empresa_id)).size;
    const tenidas = matriz.reduce((s, g) => s + g.tiene.length, 0);
    const posibles = matriz.length * LINEAS.length;
    const renov = state.portafolio.filter((s) => esFecha(s.renovacion) && diasEntre(state.hoy, s.renovacion) <= 90);
    const renovVencidas = renov.filter((s) => s.renovacion < state.hoy).length;
    const huecos = matriz.reduce((s, g) => s + g.celdas.filter((c) => c.estado === 'hueco').length, 0);

    render(region('kpis-portafolio'), html`
        <div class="dcl-kpi dcl-kpi--azul"><span class="dcl-kpi__label">Grupos empresariales</span><span class="dcl-kpi__value">${matriz.length}</span><span class="dcl-kpi__foot">${conServicio} empresas con servicio</span></div>
        <div class="dcl-kpi dcl-kpi--azul"><span class="dcl-kpi__label">Servicios contratados</span><span class="dcl-kpi__value">${total}</span><span class="dcl-kpi__foot">${total - pilotos} activos · ${pilotos} en piloto</span></div>
        <div class="dcl-kpi dcl-kpi--verde"><span class="dcl-kpi__label">Penetración de líneas</span><span class="dcl-kpi__value">${pct(tenidas, posibles)} %</span><span class="dcl-kpi__foot">${tenidas} de ${posibles} combinaciones grupo × línea</span></div>
        <div class="dcl-kpi dcl-kpi--amarillo"><span class="dcl-kpi__label">Huecos de venta cruzada</span><span class="dcl-kpi__value">${huecos}</span><span class="dcl-kpi__foot">Líneas sin gestionar en grupos actuales</span></div>
        <div class="dcl-kpi ${renovVencidas ? 'dcl-kpi--rojo' : 'dcl-kpi--naranja'}"><span class="dcl-kpi__label">Renovaciones ≤ 90 días</span><span class="dcl-kpi__value">${renov.length}</span><span class="dcl-kpi__foot">${renovVencidas ? `${renovVencidas} ya vencidas` : 'Ninguna vencida'}</span></div>`);

    render(region('matriz'), html`
        <div class="dcl-table-wrap">
            <table class="dcl-table dcl-matriz">
                <thead><tr><th scope="col">Grupo</th>${LINEAS.map((l) => html`<th scope="col">${LINEA_CORTA[l]}</th>`)}<th scope="col">Penetración</th></tr></thead>
                <tbody>${matriz.map((g) => html`
                    <tr>
                        <td><button type="button" class="dcl-link dcl-cell-main" data-action="ficha" data-grupo="${g.grupo.id}" title="Ver ficha del cliente">${abcBadge(g.grupo.id)}${g.grupo.nombre}</button><span class="dcl-cell-sub">${g.empresas.filter((e) => e.activa).length}/${g.empresas.length} empresas activas · ${g.grupo.segmento}</span></td>
                        ${g.celdas.map((c) => {
        if (c.estado === 'activo') return html`<td><span class="dcl-cell dcl-cell--activo" title="${c.n} ${plural(c.n, 'empresa', 'empresas')} con ${c.linea}">Activo · ${c.n}</span></td>`;
        if (c.estado === 'piloto') return html`<td><span class="dcl-cell dcl-cell--piloto" title="${c.n} en piloto">Piloto · ${c.n}</span></td>`;
        if (c.estado === 'pipeline') return html`<td><button type="button" class="dcl-cell dcl-cell--pipeline" data-action="editar-prospecto" data-id="${c.prospecto.id}" title="${nombreEtapa(c.prospecto.etapa)} · ${c.prospecto.proxima_accion || 'sin próxima acción'}">En embudo</button></td>`;
        return html`<td><button type="button" class="dcl-cell dcl-cell--hueco" data-action="explorar" data-grupo="${g.grupo.id}" data-linea="${c.linea}" title="Crear prospecto de ${c.linea} para ${g.grupo.nombre}">+ Explorar</button></td>`;
    })}
                        <td><span class="dcl-pen" aria-hidden="true"><b style="width:${(g.tiene.length / LINEAS.length) * 100}%"></b></span> ${g.tiene.length}/${LINEAS.length}</td>
                    </tr>`)}
                </tbody>
            </table>
        </div>`);

    // Acordeón grupo → empresas → servicios
    const f = state.filtrosPort;
    const q = norm(f.q);
    const servicios = state.portafolio.filter((s) => {
        const e = servicioEmpresa(s);
        const g = grupoDeEmpresa(e);
        return (!f.linea || s.linea === f.linea) && (!f.estado || s.estado === f.estado)
            && (!q || norm(`${g ? g.nombre : ''} ${e ? e.nombre : ''} ${e ? e.nit : ''} ${s.tarifa} ${s.modelo} ${s.factura_a}`).includes(q));
    });
    const gruposVisibles = matriz.filter((g) => servicios.some((s) => g.empresas.some((e) => e.id === s.empresa_id))
        || (!f.linea && !f.estado && (!q || norm(g.grupo.nombre).includes(q))));
    if (!gruposVisibles.length) {
        render(region('portafolio'), UI.vacio('No hay servicios que coincidan con los filtros.', 'fa-search'));
        return;
    }
    render(region('portafolio'), html`<div class="dcl-acordeon">${gruposVisibles.map((g) => {
        const abierto = state.portAbiertos.has(g.grupo.id);
        const sGrupo = servicios.filter((s) => g.empresas.some((e) => e.id === s.empresa_id));
        const piloto = g.servicios.some((s) => s.estado === 'Piloto');
        return html`
        <section class="dcl-acc ${abierto ? 'dcl-acc--abierto' : ''}">
            <button type="button" class="dcl-acc__head" data-action="port-toggle" data-grupo="${g.grupo.id}" aria-expanded="${String(abierto)}">
                <span class="dcl-acc__main">
                    <span class="dcl-acc__titulo">${abcBadge(g.grupo.id)}${g.grupo.nombre}</span>
                    <span class="dcl-acc__meta">${g.empresas.filter((e) => e.activa).length} activas de ${g.empresas.length} ${plural(g.empresas.length, 'empresa', 'empresas')} · ${g.grupo.segmento} · ${g.tiene.map((l) => LINEA_CORTA[l]).join(' · ') || 'Sin servicios'}</span>
                </span>
                ${!g.servicios.length ? html`<span class="dcl-pill">Sin servicios</span>`
        : html`<span class="dcl-pill ${piloto ? 'dcl-pill--naranja' : 'dcl-pill--verde'}">${piloto ? 'Con pilotos' : 'Activo'}</span>`}
                <i class="fa fa-chevron-right dcl-acc__icono" aria-hidden="true"></i>
            </button>
            ${abierto ? html`<div class="dcl-acc__body">
                <div class="dcl-acc__acciones"><button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="ficha" data-grupo="${g.grupo.id}"><i class="fa fa-id-card-o" aria-hidden="true"></i> Ver ficha del cliente</button></div>
                ${g.grupo.observacion ? html`<p class="dcl-acc__obs"><i class="fa fa-info-circle" aria-hidden="true"></i> ${g.grupo.observacion}</p>` : ''}${g.empresas.slice().sort((a, b) => b.activa - a.activa).map((e) => {
            const se = sGrupo.filter((s) => s.empresa_id === e.id);
            if (!se.length && (f.linea || f.estado || q)) return '';
            return html`
                <div class="dcl-empresa">
                    <div class="dcl-empresa__head">
                        <div><strong>${e.nombre}</strong>${e.activa ? '' : html` <span class="dcl-pill">Inactiva</span>`}<span class="dcl-cell-sub">${e.nit ? `NIT ${e.nit}` : ''}${e.nit && e.servicios ? ' · ' : ''}${e.servicios ? textoServicios(e.servicios) : ''}</span></div>
                        <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="req-empresa" data-empresa="${e.id}"><i class="fa fa-plus" aria-hidden="true"></i> Requerimiento</button>
                    </div>
                    ${se.length ? html`<div class="dcl-table-wrap"><table class="dcl-table dcl-table--compacta">
                        <thead><tr><th scope="col">Línea</th><th scope="col">Modelo de cobro</th><th scope="col">Tarifa vigente</th><th scope="col">Factura a</th><th scope="col">Estado</th><th scope="col">Renovación</th><th scope="col">KAM</th></tr></thead>
                        <tbody>${se.map((s) => html`<tr>
                            <td><strong>${s.linea}</strong></td><td>${s.modelo}</td><td>${s.tarifa}</td><td>${s.factura_a}</td>
                            <td><span class="dcl-pill ${s.estado === 'Piloto' ? 'dcl-pill--naranja' : 'dcl-pill--verde'}">${s.estado}</span></td>
                            <td>${renovacionBadge(s.renovacion)}</td><td>${s.kam || '—'}</td></tr>`)}
                        </tbody></table></div>` : html`<p class="dcl-help" style="margin:0">Sin servicios contratados.</p>`}
                </div>`;
        })}</div>` : ''}
        </section>`;
    })}</div>`);
}

// ---------------------------------------------------------------------------
// FICHA DEL CLIENTE (interna): clasificación, servicios, alcance, contactos, canales y empresas.
// ---------------------------------------------------------------------------
const siNo = (v) => (v ? html`<span class="dcl-pill dcl-pill--verde">Sí</span>` : html`<span class="dcl-pill">No</span>`);
const textoServicios = (sv) => [sv.afiliaciones.length ? `Afiliaciones: ${sv.afiliaciones.join(', ')}` : '', sv.recaudo ? 'Recaudo' : '', sv.transaccional ? 'Transaccional' : '']
    .filter(Boolean).join(' · ');

function abrirFicha(gid) {
    const g = state.mapaGrupos.get(gid);
    if (!g) return;
    const ficha = state.fichas[gid] || null;
    const c = abcDe(gid);
    const empresas = empresasDeGrupo(gid).slice().sort((a, b) => (b.activa - a.activa) || a.nombre.localeCompare(b.nombre));
    const activas = empresas.filter((e) => e.activa);
    const canales = state.canales.filter((x) => x.grupo_id === gid);
    const abiertos = pendientesActivos().filter((p) => (grupoDe(p) || {}).id === gid);

    $('#dcl-modal-ficha-titulo').textContent = `Ficha del cliente · ${g.nombre}`;
    render(region('ficha'), html`
        <div class="dcl-ficha">
            <div class="dcl-ficha__resumen">
                <div><span class="dcl-ficha__k">Tipo de cliente</span>${c ? html`<span>${abcBadge(gid)} ${c.lineas.map((l) => html`<span class="dcl-ficha__linea">${l.linea}: <strong>${l.tipo}</strong></span>`)}</span>` : html`<span>Sin clasificación</span>`}</div>
                <div><span class="dcl-ficha__k">Empresas</span><span>${activas.length} activas de ${empresas.length}</span></div>
                <div><span class="dcl-ficha__k">Requerimientos abiertos</span><span>${abiertos.length}</span></div>
                <div><span class="dcl-ficha__k">Segmento</span><span>${g.segmento}</span></div>
            </div>
            ${g.observacion ? html`<p class="dcl-acc__obs"><i class="fa fa-info-circle" aria-hidden="true"></i> ${g.observacion}</p>` : ''}

            <h3 class="dcl-subtitulo">Contrato y alcance del servicio de afiliaciones</h3>
            ${ficha ? html`
            <dl class="dcl-detail-grid">
                <div><dt>Responsable de la cuenta</dt><dd>${ficha.responsable_cuenta || '—'}</dd></div>
                <div><dt>KAM</dt><dd>${ficha.kam || 'Por definir'}</dd></div>
                <div><dt>Tipo de contrato</dt><dd>${ficha.tipo_contrato || '—'}</dd></div>
                <div><dt>Fecha de inicio</dt><dd>${ficha.fecha_inicio ? fmtFecha(ficha.fecha_inicio) : (ficha.nota_inicio || '—')}</dd></div>
                <div><dt>Afiliaciones</dt><dd>${siNo(ficha.lineas.afiliaciones)}</dd></div>
                <div><dt>Incapacidades</dt><dd>${siNo(ficha.lineas.incapacidades)}</dd></div>
                <div><dt>Transaccional</dt><dd>${siNo(ficha.lineas.transaccional)}</dd></div>
            </dl>
            <div class="dcl-alcance">
                <div><h4><i class="fa fa-file-text-o" aria-hidden="true"></i> ¿Qué se contrató?</h4><p>${ficha.contratado || '—'}</p></div>
                <div><h4><i class="fa fa-check" aria-hidden="true"></i> ¿Qué hacemos?</h4><p>${ficha.hacemos || '—'}</p></div>
                <div><h4><i class="fa fa-flag-checkered" aria-hidden="true"></i> ¿Hasta dónde llegamos?</h4><p>${ficha.limite || '—'}</p></div>
                <div class="dcl-alcance--no"><h4><i class="fa fa-ban" aria-hidden="true"></i> ¿Qué NO hacemos?</h4><p>${ficha.no_hacemos || '—'}</p></div>
            </div>

            <h3 class="dcl-subtitulo">Contactos del cliente</h3>
            ${ficha.contactos.length ? html`<ul class="dcl-contactos">${ficha.contactos.map((k) => html`<li>
                <strong>${k.nombre}</strong>
                ${k.correo ? html`<a href="mailto:${k.correo}"><i class="fa fa-envelope-o" aria-hidden="true"></i> ${k.correo}</a>` : ''}
                ${k.telefono ? html`<a href="tel:+57${k.telefono}"><i class="fa fa-phone" aria-hidden="true"></i> ${k.telefono}</a>` : ''}
            </li>`)}</ul>` : html`<p class="dcl-help">Sin contactos registrados.</p>`}` : html`<p class="dcl-help">Este cliente no tiene ficha de alcance (el formato de alcance cubre solo los clientes de afiliaciones).</p>`}

            <h3 class="dcl-subtitulo">Canales de atención (${canales.length})</h3>
            ${canales.length ? html`<div class="dcl-table-wrap"><table class="dcl-table dcl-table--compacta">
                <thead><tr><th scope="col">Canal</th><th scope="col">Responsable</th><th scope="col">Contacto del cliente</th><th scope="col">Frecuencia</th><th scope="col">¿Se responde a tiempo?</th></tr></thead>
                <tbody>${canales.map((x) => html`<tr>
                    <td><span class="dcl-cell-main">${x.nombre}</span><span class="dcl-cell-sub">${x.plataforma} · ${x.participantes}${x.personal ? html` · <span class="dcl-txt-naranja">celular personal</span>` : ''}</span></td>
                    <td>${x.responsable || html`<span class="dcl-txt-naranja">Sin responsable</span>`}${x.suplente ? html`<span class="dcl-cell-sub">Suplente: ${x.suplente}</span>` : ''}</td>
                    <td>${x.contacto_cliente || '—'}</td>
                    <td>${x.frecuencia}</td>
                    <td>${x.oportunidad ? html`<span class="dcl-pill ${x.oportunidad === 'Sí' ? 'dcl-pill--verde' : x.oportunidad === 'No' ? 'dcl-pill--rojo' : 'dcl-pill--naranja'}">${x.oportunidad}</span>` : '—'}${x.observacion ? html`<span class="dcl-cell-sub">${x.observacion}</span>` : ''}</td>
                </tr>`)}</tbody></table></div>` : html`<p class="dcl-help">Sin canales registrados en el inventario.</p>`}

            <h3 class="dcl-subtitulo">Empresas del grupo</h3>
            <div class="dcl-table-wrap"><table class="dcl-table dcl-table--compacta">
                <thead><tr><th scope="col">Empresa</th><th scope="col">NIT</th><th scope="col">Servicios</th><th scope="col">Estado</th></tr></thead>
                <tbody>${empresas.map((e) => html`<tr>
                    <td>${e.nombre}</td><td class="dcl-mono">${e.nit || '—'}</td>
                    <td>${e.servicios ? textoServicios(e.servicios) : '—'}</td>
                    <td>${e.activa ? html`<span class="dcl-pill dcl-pill--verde">Activa</span>` : html`<span class="dcl-pill">Inactiva</span>`}</td>
                </tr>`)}</tbody></table></div>
        </div>`);
    Modal.abrir('dcl-modal-ficha');
}

// ---------------------------------------------------------------------------
// HISTORIAL
// ---------------------------------------------------------------------------
function historialFiltrado() {
    const f = state.filtrosHist;
    const q = norm(f.q);
    return state.historial.filter((h) => coincideCliente(h, f)
        && (!q || norm(`${h.id} ${h.titulo} ${nombreEmpresa(h)} ${nombreGrupo(h)} ${h.responsable}`).includes(q)));
}

function renderHistorial() {
    const lista = historialFiltrado();
    if (!lista.length) {
        render(region('historial'), UI.vacio('No hay registros en el historial con ese criterio.', 'fa-search'));
        return;
    }
    const paginas = Math.max(1, Math.ceil(lista.length / HIST_POR_PAGINA));
    state.histPagina = Math.min(Math.max(1, state.histPagina), paginas);
    const desde = (state.histPagina - 1) * HIST_POR_PAGINA;
    const pagina = lista.slice(desde, desde + HIST_POR_PAGINA);

    render(region('historial'), html`
        <div class="dcl-table-wrap">
            <table class="dcl-table">
                <thead><tr>
                    <th scope="col">ID</th><th scope="col">Requerimiento / empresa</th><th scope="col">Línea</th><th scope="col">Responsable</th>
                    <th scope="col">Fecha límite</th><th scope="col">Cerrado</th><th scope="col">Cumplimiento</th><th scope="col">Documentos</th>
                    <th scope="col"><span class="sr-only">Acciones</span></th>
                </tr></thead>
                <tbody>${pagina.map((h) => {
        const retraso = esFecha(h.fecha_limite) ? diasEntre(h.fecha_limite, h.fecha_cierre) : 0;
        return html`
                    <tr>
                        <td class="dcl-mono">${h.id}</td>
                        <td><span class="dcl-cell-main">${h.titulo}</span><span class="dcl-cell-sub">${clienteSub(h)}</span></td>
                        <td>${h.tipo}</td>
                        <td>${h.responsable || '—'}</td>
                        <td>${fmtFecha(h.fecha_limite)}</td>
                        <td>${fmtFecha(h.fecha_cierre)}</td>
                        <td>${retraso > 0
            ? html`<span class="dcl-pill dcl-pill--rojo">Con retraso (${retraso} ${plural(retraso, 'día', 'días')})</span>`
            : html`<span class="dcl-pill dcl-pill--verde">A tiempo</span>`}</td>
                        <td><ul class="dcl-files">${(h.documentos || []).map((d) => html`
                            <li><button type="button" class="dcl-file" data-action="descargar" data-archivo="${d}" title="${d}"><i class="fa ${iconoArchivo(d)}" aria-hidden="true"></i><span class="sr-only">${d}</span></button></li>`)}</ul></td>
                        <td><div class="dcl-actions"><button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="ver-pendiente" data-id="${h.id}" aria-label="Ver ${h.id}" title="Ver detalle"><i class="fa fa-eye" aria-hidden="true"></i></button></div></td>
                    </tr>`;
    })}
                </tbody>
            </table>
        </div>
        <nav class="dcl-pagination" aria-label="Paginación del historial">
            <span>Mostrando ${desde + 1}–${desde + pagina.length} de ${lista.length} registros</span>
            <div class="dcl-pages">
                <button type="button" class="dcl-page" data-action="hist-pagina" data-pagina="${state.histPagina - 1}" ${state.histPagina === 1 ? raw('disabled') : ''} aria-label="Página anterior">‹</button>
                ${Array.from({ length: paginas }, (_, i) => i + 1).map((n) => html`
                <button type="button" class="dcl-page" data-action="hist-pagina" data-pagina="${n}" ${n === state.histPagina ? raw('aria-current="page"') : ''}>${n}</button>`)}
                <button type="button" class="dcl-page" data-action="hist-pagina" data-pagina="${state.histPagina + 1}" ${state.histPagina === paginas ? raw('disabled') : ''} aria-label="Página siguiente">›</button>
            </div>
        </nav>`);
}

function exportarHistorial() {
    const lista = historialFiltrado();
    if (!lista.length) { UI.toast('No hay registros para exportar con esos filtros.', 'info'); return; }
    const filas = [['ID', 'Requerimiento', 'Grupo', 'Empresa', 'NIT', 'Línea', 'Responsable', 'Prioridad', 'Solicitado', 'Cargado', 'Fecha límite', 'Cerrado', 'Días de retraso', 'Cumplimiento']];
    lista.forEach((h) => {
        const e = empresaDe(h);
        const retraso = esFecha(h.fecha_limite) ? Math.max(0, diasEntre(h.fecha_limite, h.fecha_cierre)) : 0;
        filas.push([h.id, h.titulo, nombreGrupo(h), nombreEmpresa(h), e ? e.nit : '', h.tipo, h.responsable || '', h.prioridad || '',
            fechaSol(h) || '', h.fecha_carga || '', h.fecha_limite, h.fecha_cierre, retraso, retraso ? 'Con retraso' : 'A tiempo']);
    });
    descargarBlob(crearXlsx([{ nombre: 'Historial', filas, anchos: [11, 44, 22, 34, 15, 14, 18, 10, 12, 12, 12, 12, 10, 14] }]), `historial_requerimientos_${state.hoy}.xlsx`);
    UI.toast(`Se exportaron ${lista.length} registros.`, 'ok');
}

// ---------------------------------------------------------------------------
// CARGA MASIVA DESDE EXCEL
// ---------------------------------------------------------------------------
function descargarPlantilla() {
    const encabezados = PLANTILLA.map((c) => c[1]);
    const n = Math.max(TIPOS.length, PRIORIDADES.length, state.usuarios.responsables.length, state.empresas.length, TIPOS_SOLICITUD.length);
    const valores = [['Línea de negocio', 'Prioridad', 'Responsable', 'Canal de entrada', 'Tipo de solicitud', '', 'Empresa', 'Grupo', 'NIT', 'Activa']];
    for (let i = 0; i < n; i += 1) {
        const e = state.empresas[i];
        valores.push([TIPOS[i] || '', PRIORIDADES[i] || '', state.usuarios.responsables[i] || '', CANALES_ENTRADA[i] || '', TIPOS_SOLICITUD[i] || '', '',
            e ? e.nombre : '', e ? (state.mapaGrupos.get(e.grupo_id) || {}).nombre : '', e ? e.nit : '', e ? (e.activa ? 'Sí' : 'No') : '']);
    }
    const ejemplo = state.empresas[0];
    const instrucciones = [
        ['Cómo diligenciar la plantilla'],
        ['1. Escribe un requerimiento por fila en la hoja «Requerimientos», sin cambiar los encabezados.'],
        ['2. Los campos con * son obligatorios. Si el requerimiento es de un cliente, escribe el NIT de la empresa (con o sin dígito de verificación) o su nombre tal como aparece en la hoja «Valores válidos».'],
        ['3. Si aplica a varias empresas del mismo grupo, escribe sus NIT separados por guion (900111222 - 800333444) o el nombre del grupo: se carga para todo el grupo.'],
        ['4. Si es un requerimiento interno, usa la línea «Interno» y deja NIT y Empresa vacíos.'],
        ['5. Fechas: AAAA-MM-DD o DD/MM/AAAA. La fecha de solicitud no puede ser futura; vacía = fecha de carga. La fecha límite es opcional: si es recurrente escribe el texto (p. ej. «Continuo» o «Mensual»).'],
        ['6. Responsable es opcional: si se deja vacío, el requerimiento queda «Pendiente por asignar». Varias personas: sepáralas con «/».'],
        ['7. Prioridad vacía se carga como «Media». «Crítica» es para lo que bloquea la operación del cliente o compromete ingresos.'],
        ['8. Canal de entrada y Tipo de solicitud son opcionales: usa los valores de la hoja «Valores válidos».'],
        [''],
        ['Ejemplo de fila:'],
        encabezados,
        ['Afiliación EPS de 5 trabajadores', 'Ingresos de la semana', 'Afiliaciones', ejemplo ? ejemplo.nit : '', ejemplo ? ejemplo.nombre : '', 'Alta', state.hoy, sumarDias(state.hoy, 5), state.usuarios.responsables[0] || '', 'Correo', TIPOS_SOLICITUD[0]],
    ];
    descargarBlob(crearXlsx([
        { nombre: 'Requerimientos', filas: [encabezados], anchos: [42, 40, 20, 16, 40, 12, 18, 16, 20, 16, 30] },
        { nombre: 'Valores válidos', filas: valores, anchos: [20, 12, 26, 16, 36, 3, 50, 18, 16, 8] },
        { nombre: 'Instrucciones', filas: instrucciones, anchos: [42, 30, 20, 16, 40, 12, 18, 16, 20], encabezado: false },
    ]), 'plantilla_carga_requerimientos.xlsx');
}

function abrirCargaMasiva() {
    state.masiva = { paso: 'inicio', archivo: '', filas: [], soloErrores: false, error: '' };
    renderMasiva();
    Modal.abrir('dcl-modal-masiva');
}

function renderMasiva() {
    const m = state.masiva;
    if (!m) return;
    const foot = region('masiva-foot');
    if (m.paso === 'inicio') {
        render(region('masiva'), html`
            <ol class="dcl-pasos">
                <li><strong>Descarga la plantilla</strong> y no cambies los encabezados.
                    <div><button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="masiva-plantilla" style="margin-top:6px"><i class="fa fa-download" aria-hidden="true"></i> Descargar plantilla (.xlsx)</button></div></li>
                <li><strong>Diligénciala</strong>: un requerimiento por fila. La hoja «Valores válidos» trae las líneas, prioridades, responsables y el nombre de cada empresa.</li>
                <li><strong>Súbela</strong>. Antes de guardar verás una vista previa con las filas que tienen errores.</li>
            </ol>
            <div class="dcl-drop">
                <label for="dcl-masiva-archivo" class="dcl-field__label">Archivo (.xlsx o .csv, máximo 5 MB y ${MASIVA_MAX_FILAS} filas)</label>
                <input type="file" id="dcl-masiva-archivo" class="dcl-input dcl-input--file" accept=".xlsx,.csv" data-action="masiva-archivo">
                ${m.error ? html`<span class="dcl-error" role="alert">${m.error}</span>` : ''}
            </div>
            <table class="dcl-table dcl-table--compacta dcl-table--spec" style="min-width:0;margin-top:14px">
                <thead><tr><th scope="col">Columna</th><th scope="col">Regla</th></tr></thead>
                <tbody>
                    <tr><td>Requerimiento *</td><td>Entre 3 y 150 caracteres.</td></tr>
                    <tr><td>Línea de negocio *</td><td>${TIPOS.join(', ')}. «Recaudo» y «Transaccional» se cargan como Recobros.</td></tr>
                    <tr><td>NIT empresa / Empresa</td><td>Uno de los dos, salvo en «Interno». El nombre debe ser igual al de la hoja «Valores válidos» (no importan tildes, puntos ni mayúsculas). Varios NIT del mismo grupo o el nombre del grupo = todo el grupo.</td></tr>
                    <tr><td>Prioridad</td><td>Alta, Media o Baja. Vacía = Media.</td></tr>
                    <tr><td>Fecha de solicitud</td><td>Cuándo la pidió el cliente. Hoy o anterior. Vacía = fecha de carga.</td></tr>
                    <tr><td>Fecha límite</td><td>No antes de la fecha de solicitud. Vacía o con texto («Continuo», «Mensual»…) = sin fecha límite.</td></tr>
                    <tr><td>Responsable</td><td>Opcional. Vacío = pendiente por asignar. Si no está registrado, se agrega como responsable nuevo.</td></tr>
                </tbody>
            </table>`);
        render(foot, html`<button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>`);
        return;
    }

    if (m.paso === 'procesando') {
        render(region('masiva'), UI.loader(`Leyendo ${m.archivo}…`));
        render(foot, html``);
        return;
    }

    const ok = m.filas.filter((f) => !f.errores.length);
    const conAviso = ok.filter((f) => f.avisos.length);
    const malas = m.filas.filter((f) => f.errores.length);

    if (m.paso === 'previa') {
        const visibles = m.soloErrores ? malas : m.filas;
        render(region('masiva'), html`
            <div class="dcl-masiva-resumen">
                <span><i class="fa fa-file-excel-o" aria-hidden="true"></i> <strong>${m.archivo}</strong> · ${m.filas.length} ${plural(m.filas.length, 'fila leída', 'filas leídas')}</span>
                <span class="dcl-pill dcl-pill--verde">${ok.length} ${plural(ok.length, 'lista', 'listas')}</span>
                ${conAviso.length ? html`<span class="dcl-pill dcl-pill--naranja">${conAviso.length} con aviso</span>` : ''}
                <span class="dcl-pill ${malas.length ? 'dcl-pill--rojo' : ''}">${malas.length} con error</span>
                ${malas.length ? html`<label class="dcl-check" style="margin-left:auto"><input type="checkbox" data-action="masiva-solo-errores" ${m.soloErrores ? raw('checked') : ''}> Ver solo filas con error</label>` : ''}
            </div>
            ${malas.length ? html`<p class="dcl-help">Se cargarán solo las filas correctas. Al terminar podrás descargar un Excel con las filas rechazadas y el motivo, para corregirlas y volver a subirlas.</p>` : ''}
            <div class="dcl-table-wrap" style="max-height:380px;overflow:auto">
                <table class="dcl-table dcl-table--compacta">
                    <thead><tr><th scope="col">Fila</th><th scope="col">Estado</th><th scope="col">Requerimiento</th><th scope="col">Empresa</th><th scope="col">Línea</th><th scope="col">Solicitud</th><th scope="col">Fecha límite</th><th scope="col">Responsable</th><th scope="col">Observación</th></tr></thead>
                    <tbody>${visibles.map((f) => html`
                        <tr class="${f.errores.length ? 'dcl-fila--error' : ''}">
                            <td class="dcl-mono">${f.n}</td>
                            <td>${f.errores.length ? html`<span class="dcl-pill dcl-pill--rojo"><i class="fa fa-times" aria-hidden="true"></i> Error</span>`
        : f.avisos.length ? html`<span class="dcl-pill dcl-pill--naranja"><i class="fa fa-exclamation" aria-hidden="true"></i> Aviso</span>`
            : html`<span class="dcl-pill dcl-pill--verde"><i class="fa fa-check" aria-hidden="true"></i> Lista</span>`}</td>
                            <td>${f.datos.titulo || '—'}</td>
                            <td>${f.empresa ? f.empresa.nombre : f.grupo ? `${f.grupo.nombre} (todo el grupo)` : (f.datos.tipo === 'Interno' ? 'Interno' : f.original.empresa || f.original.nit || '—')}</td>
                            <td>${f.datos.tipo || f.original.tipo || '—'}</td>
                            <td>${f.datos.fecha_solicitud ? fmtFecha(f.datos.fecha_solicitud) : (f.original.fecha_solicitud || '—')}</td>
                            <td>${f.datos.fecha_limite ? fmtFecha(f.datos.fecha_limite) : (f.datos.nota_fecha || f.original.fecha_limite || '—')}</td>
                            <td>${f.datos.responsable || html`<span class="dcl-txt-naranja">Sin asignar</span>`}</td>
                            <td>${f.errores.length
        ? f.errores.map((e) => html`<span class="dcl-error" style="display:block">${e}</span>`)
        : f.avisos.map((a) => html`<span class="dcl-help" style="display:block">${a}</span>`)}</td>
                        </tr>`)}
                    </tbody>
                </table>
            </div>`);
        render(foot, html`
            <button type="button" class="dcl-btn dcl-btn--ghost" data-action="masiva-reiniciar">Elegir otro archivo</button>
            <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
            <button type="button" class="dcl-btn dcl-btn--primary" data-action="masiva-confirmar" ${ok.length ? '' : raw('disabled')}>
                <i class="fa fa-upload" aria-hidden="true"></i> Cargar ${ok.length} ${plural(ok.length, 'requerimiento', 'requerimientos')}</button>`);
        return;
    }

    // Resultado
    render(region('masiva'), html`
        <div class="dcl-resultado">
            <i class="fa fa-check-circle dcl-resultado__icono" aria-hidden="true"></i>
            <h3>${m.cargados.length} ${plural(m.cargados.length, 'requerimiento cargado', 'requerimientos cargados')}</h3>
            <p class="dcl-help">${m.cargados.filter((p) => !p.responsable).length} quedaron pendientes por asignar responsable.</p>
        </div>
        ${malas.length ? html`
        <div class="dcl-alerta dcl-alerta--rojo" role="alert">
            <i class="fa fa-exclamation-triangle" aria-hidden="true"></i>
            <div><strong>${malas.length} ${plural(malas.length, 'fila no se cargó', 'filas no se cargaron')}.</strong>
                Descarga el Excel de rechazados: trae las mismas columnas y una columna «Motivo del rechazo». Corrígelo y súbelo de nuevo.
                <div style="margin-top:8px"><button type="button" class="dcl-btn dcl-btn--primary dcl-btn--sm" data-action="masiva-rechazados"><i class="fa fa-download" aria-hidden="true"></i> Descargar filas rechazadas (.xlsx)</button></div>
            </div>
        </div>` : ''}`);
    render(foot, html`
        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="masiva-reiniciar">Cargar otro archivo</button>
        <button type="button" class="dcl-btn dcl-btn--primary" data-action="cerrar-modal">Listo</button>`);
}

function parsearFechaCelda(v) {
    const s = String(v || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    if (/^\d+(\.\d+)?$/.test(s) && Number(s) > 20000 && Number(s) < 80000) return serialExcelAFecha(Number(s));
    return s;
}

function buscarEmpresaPorNit(nit) {
    const d = soloDigitos(nit);
    if (!d) return null;
    return state.empresas.find((e) => { const full = soloDigitos(e.nit); return full && (d === full || d === full.slice(0, -1)); }) || null;
}

/** Busca por nombre ignorando mayúsculas, tildes, puntos y espacios ("S.A.S." = "SAS"). */
const claveNombre = (s) => norm(s).replace(/[^a-z0-9]/g, '');
function buscarEmpresasPorNombre(nombre) {
    const k = claveNombre(nombre);
    return k ? state.empresas.filter((e) => claveNombre(e.nombre) === k) : [];
}
/** Grupo por nombre: acepta «GRUPO SUNSHINE (Sunshine Bouquet)» o «PERMODA (Permoda)». */
function buscarGrupoPorNombre(nombre) {
    const k = claveNombre(String(nombre).split('(')[0].replace(/^\s*grupo\s+/i, ''));
    return k ? state.grupos.find((g) => claveNombre(g.nombre) === k) || null : null;
}

/** Línea de negocio desde el texto del archivo («RECAUDO», «Transaccional» → Recobros). */
function lineaDesdeTexto(texto) {
    const t = norm(texto);
    const exacta = TIPOS.find((x) => norm(x) === t);
    if (exacta) return exacta;
    if (/recaudo|transaccional|recobro/.test(t)) return 'Recobros';
    if (/afiliacion/.test(t)) return 'Afiliaciones';
    if (/software/.test(t)) return 'Software';
    return '';
}

/** "Danna Hernandez - Miguel Martinez" → "Danna Hernandez / Miguel Martinez". */
const normalizarResponsable = (s) => String(s || '').split(/\s+-\s+|\s*\/\s*/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ');

/**
 * Empresa o grupo de una fila: por NIT (uno o varios) o por nombre de empresa o de grupo.
 * Devuelve { empresa, grupo, error, aviso }: con grupo y sin empresa, el requerimiento es de todo el grupo.
 */
function resolverCliente(original) {
    const nits = original.nit.split(/\s+-\s+|[,;/|\n]+/).map((x) => x.trim()).filter((x) => soloDigitos(x));
    if (nits.length === 1) {
        const e = buscarEmpresaPorNit(nits[0]);
        if (e) return { empresa: e };
    } else if (nits.length > 1) {
        const halladas = nits.map(buscarEmpresaPorNit).filter(Boolean);
        const grupos = new Set(halladas.map((e) => e.grupo_id));
        if (grupos.size > 1) return { error: 'Los NIT pertenecen a grupos empresariales distintos: carga una fila por grupo.' };
        if (grupos.size === 1) {
            const g = state.mapaGrupos.get([...grupos][0]);
            return { grupo: g, aviso: `Varios NIT: se carga para todo el grupo ${g.nombre}.` };
        }
    }
    if (original.empresa) {
        const porNombre = buscarEmpresasPorNombre(original.empresa);
        if (porNombre.length === 1) return { empresa: porNombre[0], aviso: nits.length ? `NIT ${original.nit} no registrado: se tomó la empresa por su nombre.` : '' };
        if (porNombre.length > 1) return { error: `Hay varias empresas llamadas «${original.empresa}»: escribe el NIT.` };
        const g = buscarGrupoPorNombre(original.empresa);
        if (g) {
            const empresas = empresasDeGrupo(g.id);
            if (empresas.length === 1 && nits.length <= 1) return { empresa: empresas[0], aviso: `Se tomó la única empresa del grupo ${g.nombre}.` };
            return { grupo: g, aviso: `Se carga para todo el grupo ${g.nombre}.` };
        }
        return { error: `No existe la empresa «${original.empresa}». Cópiala tal cual de la hoja «Valores válidos».` };
    }
    if (nits.length) return { error: `No existe una empresa con NIT ${original.nit}.` };
    return {};
}

function validarFilasMasiva(filas) {
    const idxEnc = filas.findIndex((f) => f.some((c) => String(c).trim() !== ''));
    if (idxEnc < 0) throw new Error('El archivo está vacío.');
    const enc = filas[idxEnc].map((c) => norm(String(c).replace(/\*/g, '')));
    const columnas = {};
    PLANTILLA.forEach(([clave, , alias]) => {
        const i = enc.findIndex((h) => alias.includes(h));
        if (i >= 0) columnas[clave] = i;
    });
    const faltan = PLANTILLA.filter(([clave, nombre]) => nombre.includes('*') && columnas[clave] === undefined).map((c) => c[1].replace(' *', ''));
    if (faltan.length) throw new Error(`El archivo no tiene las columnas de la plantilla. Faltan: ${faltan.join(', ')}.`);

    const datosFilas = filas.slice(idxEnc + 1)
        .map((f, i) => ({ celdas: f, n: idxEnc + i + 2 }))
        .filter(({ celdas }) => celdas.some((c) => String(c).trim() !== ''));
    if (datosFilas.length > MASIVA_MAX_FILAS) throw new Error(`El archivo tiene ${datosFilas.length} filas; el máximo por carga es ${MASIVA_MAX_FILAS}.`);
    if (!datosFilas.length) throw new Error('La plantilla no tiene requerimientos debajo de los encabezados.');

    const vistos = new Map();
    return datosFilas.map(({ celdas, n }) => {
        const original = {};
        PLANTILLA.forEach(([clave]) => { original[clave] = columnas[clave] !== undefined ? String(celdas[columnas[clave]] ?? '').trim() : ''; });
        const errores = [];
        const avisos = [];
        const datos = {
            titulo: original.titulo.replace(/\s+/g, ' '), descripcion: original.descripcion.slice(0, 1000), tipo: '', empresa_id: null, grupo_id: null,
            prioridad: '', fecha_solicitud: '', fecha_limite: null, nota_fecha: '', responsable: '', canal_entrada: '', tipo_solicitud: '',
        };
        // Columnas opcionales del protocolo CX: si el valor no está en la lista, se deja vacío con aviso.
        [['canal_entrada', CANALES_ENTRADA, 'Canal'], ['tipo_solicitud', TIPOS_SOLICITUD, 'Tipo de solicitud']].forEach(([campo, lista, nombre]) => {
            if (!original[campo]) return;
            datos[campo] = lista.find((x) => norm(x) === norm(original[campo])) || '';
            if (!datos[campo]) avisos.push(`${nombre} «${original[campo]}» no está en la lista: se deja vacío.`);
        });

        if (datos.titulo.length < 3) errores.push('Falta el requerimiento (mínimo 3 caracteres).');
        else if (datos.titulo.length > 150) errores.push('El requerimiento supera 150 caracteres.');

        // «TRANSVERSAL»: aplica a todos los clientes, se registra como interno.
        const transversal = [original.empresa, original.nit].some((x) => norm(x) === 'transversal');
        datos.tipo = transversal ? 'Interno' : lineaDesdeTexto(original.tipo);
        if (!original.tipo) errores.push('Falta la línea de negocio.');
        else if (!datos.tipo) errores.push(`Línea de negocio «${original.tipo}» no válida.`);
        else if (transversal) avisos.push('Transversal (todos los clientes): se carga como requerimiento interno.');
        else if (norm(datos.tipo) !== norm(original.tipo)) avisos.push(`Línea «${original.tipo}» se carga como ${datos.tipo}.`);

        let empresa = null;
        let grupo = null;
        if (!transversal && (original.nit || original.empresa)) {
            const r = resolverCliente(original);
            if (r.error) errores.push(r.error);
            if (r.aviso) avisos.push(r.aviso);
            empresa = r.empresa || null;
            grupo = empresa ? null : r.grupo || null;
        } else if (!transversal && datos.tipo && datos.tipo !== 'Interno') errores.push('Falta la empresa (NIT o nombre).');
        datos.empresa_id = empresa ? empresa.id : null;
        datos.grupo_id = grupo ? grupo.id : null;

        if (!original.prioridad) { datos.prioridad = 'Media'; avisos.push('Sin prioridad: se carga como Media.'); } else {
            datos.prioridad = PRIORIDADES.find((p) => norm(p) === norm(original.prioridad)) || '';
            if (!datos.prioridad) errores.push(`Prioridad «${original.prioridad}» no válida.`);
        }

        if (!original.fecha_solicitud) { datos.fecha_solicitud = state.hoy; avisos.push('Sin fecha de solicitud: se usa la fecha de hoy.'); } else {
            const sol = parsearFechaCelda(original.fecha_solicitud);
            if (!fechaValida(sol)) errores.push(`Fecha de solicitud «${original.fecha_solicitud}» no válida.`);
            else if (sol > state.hoy) errores.push('La fecha de solicitud no puede ser futura.');
            else datos.fecha_solicitud = sol;
        }

        // Fecha límite: una fecha, o un texto para los recurrentes («Continuo», «Mensual»…).
        const fecha = parsearFechaCelda(original.fecha_limite);
        if (!original.fecha_limite) { datos.nota_fecha = 'Por definir'; avisos.push('Sin fecha límite: queda «Por definir».'); } else if (fechaValida(fecha)) {
            if (datos.fecha_solicitud && fecha < datos.fecha_solicitud) errores.push('La fecha límite es anterior a la fecha de solicitud.');
            else {
                datos.fecha_limite = fecha;
                if (fecha < state.hoy) avisos.push('La fecha límite ya pasó: entra como vencido.');
            }
        } else if (/^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$/.test(original.fecha_limite)) {
            errores.push(`Fecha límite «${original.fecha_limite}» no válida.`);
        } else {
            datos.nota_fecha = original.fecha_limite.replace(/\s+/g, ' ').slice(0, 120);
            avisos.push(`Sin fecha límite: «${datos.nota_fecha}».`);
        }

        if (original.responsable) {
            const nombre = normalizarResponsable(original.responsable);
            datos.responsable = state.usuarios.responsables.find((r) => norm(r) === norm(nombre)) || nombre;
            if (!state.usuarios.responsables.includes(datos.responsable)) avisos.push(`«${datos.responsable}» se agrega como responsable nuevo.`);
        } else avisos.push('Sin responsable: quedará pendiente por asignar.');

        const clave = `${norm(datos.titulo)}|${norm(datos.descripcion)}|${datos.empresa_id || datos.grupo_id}|${datos.fecha_limite}`;
        if (!errores.length && vistos.has(clave)) errores.push(`Duplicada de la fila ${vistos.get(clave)}.`);
        else vistos.set(clave, n);

        return { n, original, datos, empresa, grupo, errores, avisos };
    });
}

async function procesarArchivoMasiva(input) {
    const file = input.files[0];
    const m = state.masiva;
    if (!file || !m) return;
    const ext = file.name.split('.').pop().toLowerCase();
    if (!['xlsx', 'csv'].includes(ext)) { m.error = 'Formato no permitido. Sube la plantilla en .xlsx o un .csv.'; renderMasiva(); return; }
    if (file.size > MASIVA_MAX_BYTES) { m.error = 'El archivo supera los 5 MB.'; renderMasiva(); return; }
    m.archivo = file.name;
    m.paso = 'procesando';
    renderMasiva();
    try {
        const filas = await leerHoja(file);
        m.filas = validarFilasMasiva(filas);
        m.paso = 'previa';
        m.error = '';
    } catch (err) {
        m.paso = 'inicio';
        m.error = err.message || 'No fue posible leer el archivo.';
    }
    renderMasiva();
}

function confirmarMasiva() {
    const m = state.masiva;
    if (!m) return;
    const ok = m.filas.filter((f) => !f.errores.length);
    m.cargados = ok.slice().reverse().map((f) => crearRequerimiento({ ...f.datos }, [], `Cargado por carga masiva (${m.archivo}, fila ${f.n}).`)).reverse();
    persistir(m.cargados.map((p) => opGuardar('pendientes', p, true)));
    agregarAlCatalogo('responsables', m.cargados.map((p) => p.responsable));
    m.paso = 'resultado';
    const malas = m.filas.length - ok.length;
    renderMasiva();
    renderTodo();
    UI.toast(malas
        ? `${ok.length} requerimientos cargados. ${malas} ${plural(malas, 'fila no se cargó', 'filas no se cargaron')}: descarga el Excel de rechazados.`
        : `${ok.length} requerimientos cargados correctamente.`, malas ? 'aviso' : 'ok', 7000);
}

function descargarRechazados() {
    const m = state.masiva;
    if (!m) return;
    const malas = m.filas.filter((f) => f.errores.length);
    const filas = [[...PLANTILLA.map((c) => c[1]), 'Motivo del rechazo', 'Fila original']];
    malas.forEach((f) => filas.push([...PLANTILLA.map(([clave]) => f.original[clave]), f.errores.join(' '), f.n]));
    const base = m.archivo.replace(/\.[^.]+$/, '');
    descargarBlob(crearXlsx([{ nombre: 'Rechazados', filas, anchos: [42, 40, 20, 16, 40, 12, 18, 16, 20, 16, 30, 50, 10] }]), `${base}_rechazados.xlsx`);
}

// ---------------------------------------------------------------------------
// ACTA DE GESTIÓN (cliente o interna) → PDF (impresión) o Excel
// ---------------------------------------------------------------------------
function abrirActa(preset = {}) {
    const form = $('#dcl-form-acta');
    form.reset();
    limpiarErrores(form);
    form.elements.desde.value = inicioMes(state.hoy);
    form.elements.hasta.value = state.hoy;
    $$('input[name="tipo"]', form).forEach((r) => { r.checked = r.value === (preset.tipo || 'cliente'); });
    form.elements.grupo.value = preset.grupo || '';
    poblarEmpresas(form.elements.empresa);
    form.elements.empresa.value = preset.empresa || '';
    form.elements.responsable.value = preset.responsable || '';
    Modal.abrir('dcl-modal-acta');
}

function leerConfigActa(form) {
    limpiarErrores(form);
    const cfg = {
        tipo: ($('input[name="tipo"]:checked', form) || {}).value === 'interna' ? 'interna' : 'cliente',
        grupo: form.elements.grupo.value, empresa: form.elements.empresa.value, responsable: form.elements.responsable.value,
        estado: form.elements.estado.value, desde: form.elements.desde.value, hasta: form.elements.hasta.value,
        observaciones: String(form.elements.observaciones.value || '').trim(),
    };
    const errores = {};
    if (!fechaValida(cfg.desde)) errores.desde = 'Indica la fecha inicial.';
    if (!fechaValida(cfg.hasta)) errores.hasta = 'Indica la fecha final.';
    else if (fechaValida(cfg.desde) && cfg.desde > cfg.hasta) errores.hasta = 'Debe ser posterior a la fecha inicial.';
    if (Object.keys(errores).length) { mostrarErrores(form, errores); return null; }
    return cfg;
}

function construirActa(cfg) {
    const enRango = (f) => esFecha(f) && f >= cfg.desde && f <= cfg.hasta;
    const items = [...state.pendientes, ...state.historial]
        .filter((p) => coincideCliente(p, cfg))
        .filter((p) => (cfg.grupo || cfg.empresa || cfg.tipo === 'cliente' ? !!grupoDe(p) : true))
        .filter((p) => (cfg.estado === 'abiertos' ? p.estado !== 'Cerrado' : cfg.estado === 'cerrados' ? p.estado === 'Cerrado' : true))
        .filter((p) => enRango(p.fecha_carga) || enRango(p.fecha_cierre))
        .map((p) => {
            const cerrado = p.estado === 'Cerrado';
            const conFecha = esFecha(p.fecha_limite);
            const retraso = !conFecha ? 0 : cerrado ? diasEntre(p.fecha_limite, p.fecha_cierre) : diasEntre(p.fecha_limite, state.hoy);
            const sem = semaforo(p, state.hoy);
            return {
                ...p,
                empresaNombre: nombreEmpresa(p),
                estadoCliente: ESTADO_CLIENTE[p.estado] || p.estado,
                diasGestion: diasEntre(p.fecha_carga, cerrado ? p.fecha_cierre : state.hoy),
                cumplimiento: cerrado ? (retraso > 0 ? `Con retraso (${retraso} d)` : 'A tiempo') : sem.detalle,
                aTiempo: cerrado ? retraso <= 0 : sem.nivel !== 'rojo',
                comentarios: (p.seguimiento || []).filter((s) => cfg.tipo === 'interna' || s.visible_cliente),
            };
        })
        .sort((a, b) => String(a.fecha_carga).localeCompare(String(b.fecha_carga)) || a.id.localeCompare(b.id));

    const resueltos = items.filter((p) => p.estado === 'Cerrado');
    const abiertos = items.filter((p) => p.estado !== 'Cerrado');
    const grupo = cfg.grupo ? state.mapaGrupos.get(cfg.grupo) : null;
    const empresa = cfg.empresa ? state.mapaEmpresas.get(cfg.empresa) : null;
    const porResp = cfg.tipo === 'interna' ? state.usuarios.responsables.concat(['']).map((r) => {
        const l = items.filter((p) => (p.responsable || '') === r);
        const res = l.filter((p) => p.estado === 'Cerrado');
        return {
            nombre: r || 'Sin asignar', total: l.length, resueltos: res.length,
            aTiempo: pct(res.filter((p) => p.aTiempo).length, res.length), vencidos: l.filter((p) => p.estado !== 'Cerrado' && !p.aTiempo).length,
        };
    }).filter((r) => r.total) : [];
    const alcance = empresa ? empresa.nombre : grupo ? grupo.nombre : 'Todos los clientes';
    return {
        cfg, items, resueltos, abiertos, porResp, alcance,
        titulo: cfg.tipo === 'interna' ? 'Acta interna de gestión de requerimientos' : 'Acta de gestión de solicitudes',
        resumen: {
            total: items.length,
            resueltos: resueltos.length,
            enProceso: abiertos.filter((p) => p.estado !== 'Pendiente cliente').length,
            requiereInfo: abiertos.filter((p) => p.estado === 'Pendiente cliente').length,
            aTiempo: pct(resueltos.filter((p) => p.aTiempo).length, resueltos.length),
            vencidos: abiertos.filter((p) => !p.aTiempo).length,
            promedio: resueltos.length ? (resueltos.reduce((s, p) => s + p.diasGestion, 0) / resueltos.length) : 0,
            sinAsignar: abiertos.filter((p) => !p.responsable).length,
            escalados: items.filter((p) => (p.escalamientos || []).length).length,
        },
        nombreArchivo: `Acta_${cfg.tipo}_${alcance.replace(/[^\p{L}\p{N}]+/gu, '_')}_${cfg.desde}_a_${cfg.hasta}`,
    };
}

function mostrarActa(acta) {
    cerrarActa();
    const { cfg, items, resumen: r } = acta;
    const interna = cfg.tipo === 'interna';
    const resp = cfg.responsable ? html` · Encargado: <strong>${cfg.responsable}</strong>` : '';
    const doc = html`
        <article class="dcl-acta" aria-label="${acta.titulo}">
            <header class="dcl-acta__head">
                <img src="assets/logo-bymedia.png" alt="By Media" class="dcl-acta__marca">
                <div class="dcl-acta__tipo">${interna ? 'Documento interno' : 'Documento para el cliente'}</div>
            </header>
            <h1 class="dcl-acta__titulo">${acta.titulo}</h1>
            <dl class="dcl-acta__datos">
                <div><dt>Cliente</dt><dd>${acta.alcance}</dd></div>
                <div><dt>Periodo</dt><dd>${fmtFechaActa(cfg.desde)} al ${fmtFechaActa(cfg.hasta)}</dd></div>
                <div><dt>Generada</dt><dd>${fmtFechaActa(state.hoy)}${state.usuarioActual ? ` por ${state.usuarioActual}` : ''}</dd></div>
            </dl>
            <p class="dcl-acta__nota">Incluye las solicitudes registradas o resueltas dentro del periodo${resp}.</p>

            <h2 class="dcl-acta__h2">1. Resumen</h2>
            <div class="dcl-acta__kpis">
                <div><span>${r.total}</span>Solicitudes</div>
                <div><span>${r.resueltos}</span>Resueltas</div>
                <div><span>${r.enProceso}</span>En proceso</div>
                <div><span>${r.requiereInfo}</span>Requieren información del cliente</div>
                <div><span>${r.resueltos ? `${r.aTiempo} %` : '—'}</span>Resueltas a tiempo</div>
                ${interna ? html`<div><span>${r.vencidos}</span>Abiertas vencidas</div>
                <div><span>${r.resueltos ? r.promedio.toLocaleString('es-CO', { maximumFractionDigits: 1 }) : '—'}</span>Días promedio de cierre</div>
                <div><span>${r.sinAsignar}</span>Sin responsable</div>
                <div><span>${r.escalados}</span>Casos escalados</div>` : ''}
            </div>

            ${interna && acta.porResp.length ? html`
            <h2 class="dcl-acta__h2">2. Gestión por responsable</h2>
            <table class="dcl-acta__tabla">
                <thead><tr><th>Responsable</th><th>Solicitudes</th><th>Resueltas</th><th>% a tiempo</th><th>Abiertas vencidas</th></tr></thead>
                <tbody>${acta.porResp.map((x) => html`<tr><td>${x.nombre}</td><td>${x.total}</td><td>${x.resueltos}</td><td>${x.resueltos ? `${x.aTiempo} %` : '—'}</td><td>${x.vencidos}</td></tr>`)}</tbody>
            </table>` : ''}

            <h2 class="dcl-acta__h2">${interna && acta.porResp.length ? '3' : '2'}. Detalle de solicitudes</h2>
            ${items.length ? html`
            <table class="dcl-acta__tabla">
                <thead><tr>
                    <th>ID</th><th>Solicitud</th>${!cfg.empresa ? html`<th>Empresa</th>` : ''}<th>Solicitada</th><th>Compromiso</th><th>Estado</th><th>Resuelta</th>
                    ${interna ? html`<th>Responsable</th><th>Prioridad</th><th>Cumplimiento</th>` : ''}
                </tr></thead>
                <tbody>${items.map((p) => html`
                    <tr>
                        <td class="dcl-acta__mono">${p.id}</td>
                        <td><strong>${p.titulo}</strong>${p.comentarios.length ? html`<ul class="dcl-acta__coment">${p.comentarios.map((s) => html`<li>${fmtFecha(s.fecha)}${interna ? ` · ${s.autor}${s.visible_cliente ? '' : ' (interno)'}` : ''}: ${s.texto}</li>`)}</ul>` : ''}</td>
                        ${!cfg.empresa ? html`<td>${p.empresaNombre}</td>` : ''}
                        <td>${fmtFecha(fechaSol(p))}</td><td>${fmtFecha(p.fecha_limite)}</td>
                        <td>${interna ? p.estado : p.estadoCliente}</td><td>${fmtFecha(p.fecha_cierre)}</td>
                        ${interna ? html`<td>${p.responsable || 'Sin asignar'}</td><td>${p.prioridad || '—'}</td><td class="${p.aTiempo ? '' : 'dcl-acta__rojo'}">${p.cumplimiento}</td>` : ''}
                    </tr>`)}
                </tbody>
            </table>` : html`<p>No hay solicitudes en el periodo y filtros seleccionados.</p>`}

            <h2 class="dcl-acta__h2">Observaciones</h2>
            <div class="dcl-acta__obs">${cfg.observaciones || ' '}</div>

            <div class="dcl-acta__firmas">
                <div><span></span>${interna ? 'Elaboró' : 'Por By Media'}</div>
                <div><span></span>${interna ? 'Revisó' : 'Por el cliente'}</div>
            </div>
        </article>`;

    const overlay = document.createElement('div');
    overlay.className = 'dcl-acta-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', acta.titulo);
    overlay.innerHTML = html`
        <div class="dcl-acta-toolbar">
            <span><i class="fa fa-file-text-o" aria-hidden="true"></i> Vista previa del acta · ${items.length} ${plural(items.length, 'solicitud', 'solicitudes')}</span>
            <div>
                <button type="button" data-acta="imprimir" class="dcl-acta-btn dcl-acta-btn--primario"><i class="fa fa-print" aria-hidden="true"></i> Imprimir / Guardar PDF</button>
                <button type="button" data-acta="excel" class="dcl-acta-btn"><i class="fa fa-file-excel-o" aria-hidden="true"></i> Excel</button>
                <button type="button" data-acta="cerrar" class="dcl-acta-btn" aria-label="Cerrar vista previa"><i class="fa fa-times" aria-hidden="true"></i> Cerrar</button>
            </div>
        </div>
        ${doc}`[RAW];
    overlay.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-acta]');
        if (!b) return;
        if (b.dataset.acta === 'imprimir') imprimirActa();
        if (b.dataset.acta === 'excel') exportarActaExcel(acta);
        if (b.dataset.acta === 'cerrar') cerrarActa();
    });
    document.body.appendChild(overlay);
    document.body.classList.add('dcl-con-acta');
    state.acta = { acta, overlay, tituloDoc: document.title };
    overlay.querySelector('[data-acta="imprimir"]').focus();
}

function imprimirActa() {
    if (!state.acta) return;
    // El nombre del documento es el nombre sugerido al "Guardar como PDF".
    document.title = state.acta.acta.nombreArchivo;
    window.print();
    setTimeout(() => { if (state.acta) document.title = state.acta.tituloDoc; }, 500);
}

function cerrarActa() {
    if (!state.acta) return;
    document.title = state.acta.tituloDoc;
    state.acta.overlay.remove();
    document.body.classList.remove('dcl-con-acta');
    state.acta = null;
}

function exportarActaExcel(acta) {
    const { cfg, items, resumen: r } = acta;
    const interna = cfg.tipo === 'interna';
    const resumen = [
        [acta.titulo, ''],
        ['Cliente', acta.alcance],
        ['Periodo', `${cfg.desde} a ${cfg.hasta}`],
        ['Encargado', cfg.responsable || 'Todos'],
        ['Generada', `${state.hoy}${state.usuarioActual ? ` por ${state.usuarioActual}` : ''}`],
        ['', ''],
        ['Solicitudes', r.total], ['Resueltas', r.resueltos], ['En proceso', r.enProceso], ['Requieren información del cliente', r.requiereInfo],
        ['% resueltas a tiempo', r.resueltos ? r.aTiempo : ''],
        ...(interna ? [['Abiertas vencidas', r.vencidos], ['Días promedio de cierre', Math.round(r.promedio * 10) / 10], ['Sin responsable', r.sinAsignar], ['Casos escalados', r.escalados]] : []),
        ['', ''],
        ['Observaciones', cfg.observaciones],
    ];
    const enc = ['ID', 'Solicitud', 'Grupo', 'Empresa', 'Línea', 'Solicitada', 'Compromiso', 'Estado', 'Resuelta'];
    if (interna) enc.push('Responsable', 'Prioridad', 'Cumplimiento', 'Días de gestión');
    enc.push(interna ? 'Seguimiento' : 'Comentarios');
    const detalle = [enc];
    items.forEach((p) => {
        const fila = [p.id, p.titulo, nombreGrupo(p), p.empresaNombre, p.tipo, fechaSol(p), p.fecha_limite, interna ? p.estado : p.estadoCliente, p.fecha_cierre || ''];
        if (interna) fila.push(p.responsable || 'Sin asignar', p.prioridad || '', p.cumplimiento, p.diasGestion);
        fila.push(p.comentarios.map((s) => `${s.fecha}${interna ? ` ${s.autor}${s.visible_cliente ? '' : ' (interno)'}` : ''}: ${s.texto}`).join(' | '));
        detalle.push(fila);
    });
    const hojas = [
        { nombre: 'Resumen', filas: resumen, anchos: [34, 60], encabezado: false },
        { nombre: 'Detalle', filas: detalle, anchos: interna ? [11, 44, 22, 32, 14, 12, 12, 18, 12, 18, 10, 18, 10, 80] : [11, 44, 22, 32, 14, 12, 12, 24, 12, 80] },
    ];
    if (interna && acta.porResp.length) {
        hojas.push({ nombre: 'Por responsable', filas: [['Responsable', 'Solicitudes', 'Resueltas', '% a tiempo', 'Abiertas vencidas'], ...acta.porResp.map((x) => [x.nombre, x.total, x.resueltos, x.resueltos ? x.aTiempo : '', x.vencidos])], anchos: [22, 12, 12, 12, 16] });
    }
    descargarBlob(crearXlsx(hojas), `${acta.nombreArchivo}.xlsx`);
}

// ---------------------------------------------------------------------------
// ACTA DE REUNIÓN: se diligencia durante la reunión con el cliente.
//   - El borrador se guarda solo en este navegador mientras se escribe (sobrevive a cambiar de
//     pestaña o recargar). Hay un solo borrador por usuario.
//   - «Cerrar y guardar acta» registra el acta y crea sus requerimientos en el CRM.
// ---------------------------------------------------------------------------
// Datos de contacto de By Media en el acta: vienen de los parámetros de la base (aplicarListas).
const CONTACTO_BYMEDIA = [];
const claveBorrador = () => `crm_acta_reunion_${state.usuarioActual || 'usuario'}`;
const reqReunionVacio = () => ({ titulo: '', descripcion: '', tipo: '', empresa_id: '', prioridad: 'Media', responsable: '', fecha_limite: '' });
const puntoVacio = () => ({ titulo: '', desarrollo: '', existentes: [], requerimientos: [] });
const lineasDe = (texto) => String(texto || '').split('\n').map((l) => l.trim()).filter(Boolean);
const tiposCliente = () => TIPOS.filter((t) => t !== 'Interno');
let temporizadorBorrador = null;

function guardarBorrador({ inmediato = false } = {}) {
    clearTimeout(temporizadorBorrador);
    const escribir = () => {
        try {
            if (state.reunion) localStorage.setItem(claveBorrador(), JSON.stringify(state.reunion));
            else localStorage.removeItem(claveBorrador());
        } catch (e) { /* almacenamiento no disponible: el borrador vive solo en esta pestaña */ }
    };
    if (inmediato) escribir(); else temporizadorBorrador = setTimeout(escribir, 300);
    renderAvisoReunion();
}

function leerBorrador() {
    try {
        const b = JSON.parse(localStorage.getItem(claveBorrador()) || 'null');
        return b && state.mapaGrupos.has(b.grupo_id) && Array.isArray(b.puntos) ? b : null;
    } catch (e) {
        return null;
    }
}

function renderAvisoReunion() {
    const r = state.reunion;
    const cont = region('reunion-aviso');
    cont.hidden = !r;
    if (!r) return;
    const g = state.mapaGrupos.get(r.grupo_id);
    render(cont, html`
        <i class="fa fa-pencil-square-o" aria-hidden="true"></i>
        <span><strong>${r.editando ? `Editando ${r.editando}` : 'Acta de reunión en curso'}</strong> · ${g ? g.nombre : ''}${r.asunto ? ` · ${r.asunto}` : ''}</span>
        <button type="button" class="dcl-btn dcl-btn--primary dcl-btn--sm" data-action="reunion-continuar">Continuar</button>`);
}

function nuevaReunion(grupoId, empresaId) {
    const r = state.reunion;
    if (r) {
        const g = state.mapaGrupos.get(r.grupo_id);
        if (r.grupo_id !== grupoId || r.editando) {
            UI.toast(`Ya tienes un acta en curso (${g ? g.nombre : ''}). Termínala o descártala antes de iniciar otra.`, 'aviso', 7000);
        }
        abrirReunion();
        return;
    }
    state.reunion = {
        editando: null, grupo_id: grupoId, empresa_id: empresaId || '', asunto: '', fecha: state.hoy, hora: '', lugar: 'Virtual',
        asistentes_cliente: '', asistentes_bm: state.usuarioActual, proxima_reunion: '', puntos: [puntoVacio()],
    };
    guardarBorrador({ inmediato: true });
    abrirReunion();
}

function editarReunion(id) {
    const a = state.actas.find((x) => x.id === id);
    if (!a) return;
    if (state.reunion && state.reunion.editando !== id) {
        if (!window.confirm('Tienes otra acta en curso. ¿Descartar ese borrador para editar esta acta?')) return;
    }
    if (!state.reunion || state.reunion.editando !== id) {
        state.reunion = {
            editando: a.id, grupo_id: a.grupo_id, empresa_id: a.empresa_id || '', asunto: a.asunto, fecha: a.fecha, hora: a.hora || '', lugar: a.lugar || '',
            asistentes_cliente: (a.asistentes_cliente || []).join('\n'), asistentes_bm: (a.asistentes_bm || []).join('\n'), proxima_reunion: a.proxima_reunion || '',
            puntos: (a.puntos || []).map((p) => ({ titulo: p.titulo, desarrollo: p.desarrollo || '', existentes: (p.requerimientos || []).slice(), requerimientos: [] })),
        };
        guardarBorrador({ inmediato: true });
    }
    abrirReunion();
}

function abrirReunion() {
    renderReunion();
    Modal.abrir('dcl-modal-reunion');
}

/** Lee y escribe campos del borrador con rutas como "puntos.0.requerimientos.1.titulo". */
function asignarRuta(obj, ruta, valor) {
    const partes = ruta.split('.');
    const ultimo = partes.pop();
    const destino = partes.reduce((o, k) => (o ? o[k] : undefined), obj);
    if (destino && Object.prototype.hasOwnProperty.call(destino, ultimo)) destino[ultimo] = valor;
}

function renderReunion() {
    const r = state.reunion;
    if (!r) return;
    const g = state.mapaGrupos.get(r.grupo_id);
    const ficha = state.fichas[r.grupo_id] || null;
    const empresas = empresasDeGrupo(r.grupo_id);
    const opciones = (lista, actual, vacio) => html`${vacio !== undefined ? html`<option value="">${vacio}</option>` : ''}${lista.map(([v, t]) => html`<option value="${v}" ${v === actual ? raw('selected') : ''}>${t}</option>`)}`;
    const empresasOpc = empresas.map((e) => [e.id, e.nombre]);
    const campo = (ruta, etiqueta, control, { full = false, ayuda = '' } = {}) => html`
        <div class="dcl-field ${full ? 'dcl-field--full' : ''}">
            <label for="dcl-r-${ruta.replace(/\./g, '-')}">${etiqueta}</label>${control}${ayuda ? html`<small class="dcl-help">${ayuda}</small>` : ''}
        </div>`;
    const id = (ruta) => `dcl-r-${ruta.replace(/\./g, '-')}`;

    $('#dcl-modal-reunion-titulo').textContent = r.editando ? `Editar acta ${r.editando}` : 'Acta de reunión';
    render(region('reunion'), html`
        <div class="dcl-reunion">
            <p class="dcl-reunion__intro"><i class="fa fa-floppy-o" aria-hidden="true"></i>
                Cliente: <strong>${g ? g.nombre : ''}</strong>. Lo que escribes se guarda solo como borrador en este navegador:
                puedes cerrar esta ventana y navegar por el CRM. El acta y sus requerimientos quedan registrados al dar <strong>Cerrar y guardar acta</strong>.</p>

            ${ficha ? html`<details class="dcl-reunion__alcance">
                <summary><i class="fa fa-id-card-o" aria-hidden="true"></i> Alcance contratado por ${g.nombre} (para no comprometer lo que no está incluido)</summary>
                <div class="dcl-alcance">
                    <div><h4>¿Qué hacemos?</h4><p>${ficha.hacemos || '—'}</p></div>
                    <div><h4>¿Hasta dónde llegamos?</h4><p>${ficha.limite || '—'}</p></div>
                    <div class="dcl-alcance--no"><h4>¿Qué NO hacemos?</h4><p>${ficha.no_hacemos || '—'}</p></div>
                </div>
            </details>` : ''}

            <fieldset class="dcl-reunion__bloque">
                <legend>Datos de la reunión</legend>
                <div class="dcl-form-grid">
                    ${campo('asunto', 'Asunto *', html`<input type="text" id="${id('asunto')}" class="dcl-input" data-r="asunto" maxlength="120" value="${r.asunto}" placeholder="Ej.: Cierre mes septiembre">`, { full: true })}
                    ${campo('fecha', 'Fecha *', html`<input type="date" id="${id('fecha')}" class="dcl-input" data-r="fecha" max="${state.hoy}" value="${r.fecha}">`)}
                    ${campo('hora', 'Hora', html`<input type="time" id="${id('hora')}" class="dcl-input" data-r="hora" value="${r.hora}">`)}
                    ${campo('lugar', 'Lugar', html`<input type="text" id="${id('lugar')}" class="dcl-input" data-r="lugar" maxlength="120" value="${r.lugar}" list="dcl-lista-lugares">
                        <datalist id="dcl-lista-lugares"><option value="Virtual"></option><option value="Presencial"></option></datalist>`)}
                    ${campo('empresa_id', 'Empresa', html`<select id="${id('empresa_id')}" class="dcl-input" data-r="empresa_id">${opciones(empresasOpc, r.empresa_id, 'Todas las del grupo')}</select>`)}
                    ${campo('asistentes_cliente', `Asistentes de ${g ? g.nombre : 'el cliente'}`, html`<textarea id="${id('asistentes_cliente')}" class="dcl-input" data-r="asistentes_cliente" rows="3" maxlength="1000">${r.asistentes_cliente}</textarea>
                        ${ficha && ficha.contactos.length ? html`<div class="dcl-sugerencias"><span>Agregar:</span>${ficha.contactos.map((k) => html`<button type="button" class="dcl-chip-btn" data-action="reunion-asistente" data-nombre="${k.nombre}">+ ${k.nombre}</button>`)}</div>` : ''}`, { ayuda: 'Uno por línea.' })}
                    ${campo('asistentes_bm', 'Asistentes By Media', html`<textarea id="${id('asistentes_bm')}" class="dcl-input" data-r="asistentes_bm" rows="3" maxlength="1000">${r.asistentes_bm}</textarea>`, { ayuda: 'Uno por línea.' })}
                    ${campo('proxima_reunion', 'Próxima reunión', html`<input type="date" id="${id('proxima_reunion')}" class="dcl-input" data-r="proxima_reunion" min="${r.fecha || state.hoy}" value="${r.proxima_reunion}">`, { ayuda: 'Opcional.' })}
                </div>
            </fieldset>

            <h3 class="dcl-reunion__h3">Orden del día y puntos tratados</h3>
            ${r.puntos.map((p, i) => html`
            <section class="dcl-reunion__punto" aria-label="Punto ${i + 1}">
                <header class="dcl-reunion__punto-head">
                    <span class="dcl-reunion__num">${i + 1}</span>
                    <input type="text" id="${id(`puntos.${i}.titulo`)}" class="dcl-input" data-r="puntos.${i}.titulo" maxlength="150" value="${p.titulo}" placeholder="Título del punto *" aria-label="Título del punto ${i + 1}">
                    ${r.puntos.length > 1 && !p.existentes.length ? html`<button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="reunion-punto-quitar" data-i="${i}" title="Quitar punto" aria-label="Quitar punto ${i + 1}"><i class="fa fa-trash-o" aria-hidden="true"></i></button>` : ''}
                </header>
                <textarea id="${id(`puntos.${i}.desarrollo`)}" class="dcl-input" data-r="puntos.${i}.desarrollo" rows="4" maxlength="5000" placeholder="Lo que se habló y se acordó. Las líneas que empiezan con «-» salen como viñetas." aria-label="Desarrollo del punto ${i + 1}">${p.desarrollo}</textarea>

                ${p.existentes.length ? html`<ul class="dcl-reunion__existentes">${p.existentes.map((rid) => {
        const req = buscarReq(rid);
        return html`<li><span class="dcl-mono">${rid}</span> ${req ? req.titulo : '(ya no existe)'} <small class="dcl-help">· se gestiona en Requerimientos</small></li>`;
    })}</ul>` : ''}

                ${p.requerimientos.map((q, j) => {
        const base = `puntos.${i}.requerimientos.${j}`;
        return html`
                <div class="dcl-reunion__req">
                    <div class="dcl-reunion__req-head">
                        <strong><i class="fa fa-thumb-tack" aria-hidden="true"></i> Requerimiento nuevo</strong>
                        <button type="button" class="dcl-link dcl-link--sm" data-action="reunion-req-quitar" data-i="${i}" data-j="${j}">Quitar</button>
                    </div>
                    <div class="dcl-form-grid">
                        ${campo(`${base}.titulo`, 'Requerimiento *', html`<input type="text" id="${id(`${base}.titulo`)}" class="dcl-input" data-r="${base}.titulo" maxlength="150" value="${q.titulo}">`, { full: true })}
                        ${campo(`${base}.tipo`, 'Línea de negocio *', html`<select id="${id(`${base}.tipo`)}" class="dcl-input" data-r="${base}.tipo">${opciones(tiposCliente().map((t) => [t, t]), q.tipo, 'Selecciona…')}</select>`)}
                        ${campo(`${base}.empresa_id`, 'Empresa', html`<select id="${id(`${base}.empresa_id`)}" class="dcl-input" data-r="${base}.empresa_id">${opciones(empresasOpc, q.empresa_id, 'Todas las del grupo')}</select>`)}
                        ${campo(`${base}.prioridad`, 'Prioridad', html`<select id="${id(`${base}.prioridad`)}" class="dcl-input" data-r="${base}.prioridad">${opciones(PRIORIDADES.map((x) => [x, x]), q.prioridad)}</select>`)}
                        ${campo(`${base}.descripcion`, 'Descripción', html`<textarea id="${id(`${base}.descripcion`)}" class="dcl-input" data-r="${base}.descripcion" rows="2" maxlength="1000">${q.descripcion}</textarea>`, { full: true })}
                    </div>
                    <details class="dcl-reunion__interno" ${q.responsable || q.fecha_limite ? raw('open') : ''}>
                        <summary><i class="fa fa-lock" aria-hidden="true"></i> Asignación interna (opcional)</summary>
                        <div class="dcl-form-grid">
                            ${campo(`${base}.responsable`, 'Responsable', html`<select id="${id(`${base}.responsable`)}" class="dcl-input" data-r="${base}.responsable">${opciones(state.usuarios.responsables.map((x) => [x, x]), q.responsable, 'Sin asignar')}</select>`)}
                            ${campo(`${base}.fecha_limite`, 'Fecha límite', html`<input type="date" id="${id(`${base}.fecha_limite`)}" class="dcl-input" data-r="${base}.fecha_limite" min="${r.fecha || ''}" value="${q.fecha_limite}">`)}
                        </div>
                        <small class="dcl-help">Si no se asignan, el requerimiento queda pendiente por asignar responsable y fecha.</small>
                    </details>
                </div>`;
    })}
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="reunion-req-agregar" data-i="${i}"><i class="fa fa-plus" aria-hidden="true"></i> Agregar requerimiento</button>
            </section>`)}
            <button type="button" class="dcl-btn dcl-btn--ghost" data-action="reunion-punto-agregar"><i class="fa fa-plus" aria-hidden="true"></i> Agregar punto</button>
        </div>`);
    render(region('reunion-foot'), html`
        <button type="button" class="dcl-btn dcl-btn--ghost dcl-reunion__descartar" data-action="reunion-descartar"><i class="fa fa-trash-o" aria-hidden="true"></i> ${r.editando ? 'Descartar cambios' : 'Descartar borrador'}</button>
        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Seguir después</button>
        <button type="button" class="dcl-btn dcl-btn--primary" data-action="reunion-guardar"><i class="fa fa-check" aria-hidden="true"></i> Cerrar y guardar acta</button>`);
}

/** Cambios de estructura (agregar o quitar puntos y requerimientos): se re-dibuja y se conserva el scroll. */
function cambiarEstructuraReunion(cambio, enfocar) {
    const cuerpo = $('#dcl-modal-reunion .dcl-modal__body');
    const scroll = cuerpo ? cuerpo.scrollTop : 0;
    cambio(state.reunion);
    guardarBorrador({ inmediato: true });
    renderReunion();
    if (cuerpo) cuerpo.scrollTop = scroll;
    if (enfocar) { const el = $(`[data-r="${enfocar}"]`); if (el) el.focus(); }
}

function validarReunion(r) {
    const errores = {};
    if (String(r.asunto).trim().length < 3) errores.asunto = 'Escribe el asunto de la reunión.';
    if (!fechaValida(r.fecha)) errores.fecha = 'Indica la fecha de la reunión.';
    else if (r.fecha > state.hoy) errores.fecha = 'La fecha de la reunión no puede ser futura.';
    if (r.proxima_reunion && (!fechaValida(r.proxima_reunion) || r.proxima_reunion < r.fecha)) errores.proxima_reunion = 'Debe ser posterior a la reunión.';
    const conContenido = r.puntos.filter((p) => p.titulo.trim() || p.desarrollo.trim() || p.requerimientos.length || p.existentes.length);
    if (!conContenido.length) errores['puntos.0.titulo'] = 'Registra al menos un punto tratado.';
    r.puntos.forEach((p, i) => {
        if (!conContenido.includes(p)) return;
        if (p.titulo.trim().length < 3) errores[`puntos.${i}.titulo`] = 'Escribe el título del punto.';
        p.requerimientos.forEach((q, j) => {
            const base = `puntos.${i}.requerimientos.${j}`;
            if (q.titulo.trim().length < 3) errores[`${base}.titulo`] = 'Escribe el requerimiento (mínimo 3 caracteres).';
            if (!tiposCliente().includes(q.tipo)) errores[`${base}.tipo`] = 'Selecciona la línea de negocio.';
            if (q.fecha_limite && (!fechaValida(q.fecha_limite) || (fechaValida(r.fecha) && q.fecha_limite < r.fecha))) errores[`${base}.fecha_limite`] = 'No puede ser anterior a la reunión.';
        });
    });
    return { errores, puntos: conContenido };
}

function mostrarErroresReunion(errores) {
    const cont = region('reunion');
    $$('.dcl-error', cont).forEach((e) => e.remove());
    $$('[aria-invalid]', cont).forEach((e) => e.removeAttribute('aria-invalid'));
    let primero = null;
    Object.entries(errores).forEach(([ruta, texto]) => {
        const el = $(`[data-r="${ruta}"]`, cont);
        if (!el) return;
        const det = el.closest('details');
        if (det) det.open = true;
        el.setAttribute('aria-invalid', 'true');
        const msg = document.createElement('span');
        msg.className = 'dcl-error';
        msg.textContent = texto;
        el.insertAdjacentElement('afterend', msg);
        if (!primero) primero = el;
    });
    if (primero) primero.focus();
    UI.toast('Revisa los campos marcados en el acta.', 'error');
}

function guardarReunion() {
    const r = state.reunion;
    if (!r) return;
    const { errores, puntos } = validarReunion(r);
    if (Object.keys(errores).length) { mostrarErroresReunion(errores); return; }
    const nuevos = puntos.reduce((n, p) => n + p.requerimientos.length, 0);
    if (!window.confirm(`¿Cerrar y guardar el acta?${nuevos ? ` Se crearán ${nuevos} ${plural(nuevos, 'requerimiento', 'requerimientos')} en el CRM.` : ''}`)) return;

    const previa = r.editando ? state.actas.find((a) => a.id === r.editando) : null;
    if (r.editando && !previa) { UI.toast('El acta que estabas editando ya no existe.', 'error'); return; }
    let idActa = previa ? previa.id : null;
    if (!idActa) { state.secuencia.act += 1; idActa = `ACT-${state.secuencia.act}`; }

    const creados = [];
    const puntosActa = puntos.map((p) => {
        const ids = p.existentes.slice();
        p.requerimientos.forEach((q) => {
            const req = crearRequerimiento({
                titulo: q.titulo.trim(), descripcion: q.descripcion.trim(), tipo: q.tipo, empresa_id: q.empresa_id || null,
                grupo_id: q.empresa_id ? null : r.grupo_id, responsable: q.responsable, prioridad: q.prioridad || 'Media',
                fecha_solicitud: r.fecha, fecha_limite: q.fecha_limite || null, nota_fecha: q.fecha_limite ? '' : 'Por definir', acta_id: idActa, canal_entrada: 'Reunión',
            }, [], `Creado desde el acta de reunión ${idActa} («${r.asunto.trim()}»).`);
            creados.push(req);
            ids.push(req.id);
        });
        return { titulo: p.titulo.trim(), desarrollo: p.desarrollo.trim(), requerimientos: ids };
    });

    const ahora = isoLocal(ahoraMs());
    const acta = {
        ...(previa || {}),
        id: idActa, grupo_id: r.grupo_id, empresa_id: r.empresa_id || null, asunto: r.asunto.trim(), fecha: r.fecha, hora: r.hora, lugar: r.lugar.trim(),
        asistentes_cliente: lineasDe(r.asistentes_cliente), asistentes_bm: lineasDe(r.asistentes_bm), proxima_reunion: r.proxima_reunion || '',
        puntos: puntosActa,
        elaboro: previa ? previa.elaboro : { nombre: autor(), ...state.firma },
        creado_en: previa ? previa.creado_en : ahora,
        ediciones: previa ? [...(previa.ediciones || []), { fecha: ahora, autor: autor() }] : [],
    };
    if (previa) Object.assign(previa, acta); else state.actas.unshift(acta);

    persistir([...creados.map((p) => opGuardar('pendientes', p, true)), opGuardar('actas', acta, !previa)]);
    state.reunion = null;
    guardarBorrador({ inmediato: true });
    Modal.cerrar();
    renderTodo();
    UI.toast(`${acta.id} guardada${creados.length ? ` con ${creados.length} ${plural(creados.length, 'requerimiento nuevo', 'requerimientos nuevos')}` : ''}.`, 'ok', 6000);
    mostrarActaReunion(acta);
}

function descartarReunion() {
    const r = state.reunion;
    if (!r) return;
    if (!window.confirm(r.editando ? `¿Descartar los cambios a ${r.editando}?` : '¿Descartar el borrador del acta? Se perderá lo escrito.')) return;
    state.reunion = null;
    guardarBorrador({ inmediato: true });
    Modal.cerrar();
    UI.toast(r.editando ? 'Cambios descartados.' : 'Borrador descartado.', 'info');
}

const horaAmPm = (h) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(h || '');
    if (!m) return '';
    const n = Number(m[1]);
    return `${((n + 11) % 12) + 1}:${m[2]} ${n < 12 ? 'AM' : 'PM'}`;
};

/** Texto del punto: líneas con «-», «•» o «*» al inicio salen como viñetas; las demás, como párrafos. */
function textoConVinetas(texto) {
    const bloques = [];
    lineasDe(texto).forEach((l) => {
        const vineta = /^[-•*]\s*/.test(l);
        const limpio = l.replace(/^[-•*]\s*/, '');
        const ultimo = bloques[bloques.length - 1];
        if (vineta && ultimo && ultimo.lista) ultimo.items.push(limpio);
        else bloques.push(vineta ? { lista: true, items: [limpio] } : { lista: false, texto: limpio });
    });
    return html`${bloques.map((b) => (b.lista ? html`<ul>${b.items.map((i) => html`<li>${i}</li>`)}</ul>` : html`<p>${b.texto}</p>`))}`;
}

function mostrarActaReunion(acta) {
    cerrarActa();
    const g = state.mapaGrupos.get(acta.grupo_id);
    const e = acta.empresa_id ? state.mapaEmpresas.get(acta.empresa_id) : null;
    const cliente = e ? e.nombre : g ? g.nombre : '';
    const reqs = acta.puntos.flatMap((p) => p.requerimientos).map(buscarReq).filter(Boolean);
    const firma = acta.elaboro || {};
    const datos = [
        ['Fecha', fmtFechaActa(acta.fecha)], ['Hora', horaAmPm(acta.hora)], ['Lugar', acta.lugar],
        [`Asistentes ${cliente}`, (acta.asistentes_cliente || []).join(', ')], ['Asistentes By Media', (acta.asistentes_bm || []).join(', ')],
    ].filter(([, v]) => v);
    const doc = html`
        <article class="dcl-acta dcl-minuta" aria-label="Acta ${acta.id}">
            <header class="dcl-acta__head">
                <img src="assets/logo-bymedia.png" alt="By Media" class="dcl-acta__marca">
                <div class="dcl-acta__tipo">Acta de reunión · ${acta.id}</div>
            </header>
            <h1 class="dcl-minuta__titulo">ACTA</h1>
            <p class="dcl-minuta__asunto">${acta.asunto.toUpperCase()}</p>
            <ul class="dcl-minuta__datos">${datos.map(([k, v]) => html`<li><strong>${k}:</strong> ${v}</li>`)}</ul>

            <h2 class="dcl-minuta__h2">Orden del día y puntos tratados</h2>
            ${acta.puntos.map((p, i) => html`
            <section class="dcl-minuta__punto">
                <h3>${i + 1}. ${p.titulo}</h3>
                ${textoConVinetas(p.desarrollo)}
                ${p.requerimientos.length ? html`<p class="dcl-minuta__compromiso"><strong>Requerimientos:</strong> ${p.requerimientos.map((rid, k) => { const q = buscarReq(rid); return html`${k ? '; ' : ''}${rid}${q ? ` · ${q.titulo}` : ''}`; })}.</p>` : ''}
            </section>`)}

            ${reqs.length ? html`
            <h2 class="dcl-minuta__h2">Compromisos y requerimientos</h2>
            <table class="dcl-acta__tabla">
                <thead><tr><th>ID</th><th>Requerimiento</th><th>Empresa</th><th>Fecha compromiso</th><th>Estado</th></tr></thead>
                <tbody>${reqs.map((q) => html`<tr>
                    <td class="dcl-acta__mono">${q.id}</td><td><strong>${q.titulo}</strong>${q.descripcion ? html`<div class="dcl-acta__coment">${q.descripcion}</div>` : ''}</td>
                    <td>${nombreEmpresa(q)}</td><td>${esFecha(q.fecha_limite) ? fmtFecha(q.fecha_limite) : (q.nota_fecha || 'Por definir')}</td>
                    <td>${ESTADO_CLIENTE[q.estado] || q.estado}</td></tr>`)}</tbody>
            </table>` : ''}

            ${acta.proxima_reunion ? html`<p class="dcl-minuta__proxima"><strong>Próxima reunión:</strong> ${fmtFechaActa(acta.proxima_reunion)}</p>` : ''}

            <div class="dcl-minuta__firma">
                <strong>${firma.nombre || ''}</strong>
                ${['cargo', 'telefono', 'correo'].filter((k) => firma[k]).map((k) => html`<span>${firma[k]}</span>`)}
            </div>
            <footer class="dcl-minuta__pie">${CONTACTO_BYMEDIA.map(([icono, texto]) => html`<span><i class="fa ${icono}" aria-hidden="true"></i> ${texto}</span>`)}</footer>
        </article>`;

    const overlay = document.createElement('div');
    overlay.className = 'dcl-acta-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', `Acta ${acta.id}`);
    overlay.innerHTML = html`
        <div class="dcl-acta-toolbar">
            <span><i class="fa fa-file-text-o" aria-hidden="true"></i> Acta de reunión ${acta.id} · ${cliente}</span>
            <div>
                <button type="button" data-acta="imprimir" class="dcl-acta-btn dcl-acta-btn--primario"><i class="fa fa-print" aria-hidden="true"></i> Imprimir / Guardar PDF</button>
                <button type="button" data-acta="editar" class="dcl-acta-btn"><i class="fa fa-pencil" aria-hidden="true"></i> Editar</button>
                <button type="button" data-acta="cerrar" class="dcl-acta-btn" aria-label="Cerrar vista previa"><i class="fa fa-times" aria-hidden="true"></i> Cerrar</button>
            </div>
        </div>
        ${doc}`[RAW];
    overlay.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-acta]');
        if (!b) return;
        if (b.dataset.acta === 'imprimir') imprimirActa();
        if (b.dataset.acta === 'editar') { cerrarActa(); editarReunion(acta.id); }
        if (b.dataset.acta === 'cerrar') cerrarActa();
    });
    document.body.appendChild(overlay);
    document.body.classList.add('dcl-con-acta');
    const nombreArchivo = `Acta_${acta.id}_${cliente.replace(/[^\p{L}\p{N}]+/gu, '_')}_${acta.fecha}`;
    state.acta = { acta: { nombreArchivo }, overlay, tituloDoc: document.title };
    overlay.querySelector('[data-acta="imprimir"]').focus();
}

/** Listado de actas de reunión en «Historial y actas» (usa los mismos filtros de cliente y búsqueda). */
function renderActasReunion() {
    const f = state.filtrosHist;
    const q = norm(f.q);
    const lista = state.actas.filter((a) => coincideCliente({ empresa_id: a.empresa_id, grupo_id: a.grupo_id }, { grupo: f.grupo, empresa: f.empresa })
        && (!q || norm(`${a.id} ${a.asunto} ${(state.mapaGrupos.get(a.grupo_id) || {}).nombre}`).includes(q)))
        .sort((a, b) => b.fecha.localeCompare(a.fecha) || b.id.localeCompare(a.id, 'es', { numeric: true }));
    if (!lista.length) {
        render(region('actas-reunion'), UI.vacio(state.actas.length ? 'No hay actas de reunión con ese criterio.' : 'Aún no hay actas de reunión. Se crean desde la Vista cliente.', 'fa-users'));
        return;
    }
    render(region('actas-reunion'), html`
        <div class="dcl-table-wrap">
            <table class="dcl-table">
                <thead><tr><th scope="col">ID</th><th scope="col">Fecha</th><th scope="col">Cliente / asunto</th><th scope="col">Requerimientos</th><th scope="col">Elaboró</th><th scope="col"><span class="sr-only">Acciones</span></th></tr></thead>
                <tbody>${lista.map((a) => {
        const n = a.puntos.reduce((s, p) => s + p.requerimientos.length, 0);
        const ult = (a.ediciones || []).slice(-1)[0];
        return html`<tr>
                    <td class="dcl-mono">${a.id}</td>
                    <td class="dcl-nowrap">${fmtFecha(a.fecha)}</td>
                    <td><span class="dcl-cell-main">${a.asunto}</span><span class="dcl-cell-sub">${clienteSub(a)}</span></td>
                    <td>${n}</td>
                    <td>${(a.elaboro || {}).nombre || '—'}${ult ? html`<span class="dcl-cell-sub">Editada ${fmtFecha(ult.fecha.slice(0, 10))} por ${ult.autor}</span>` : ''}</td>
                    <td><div class="dcl-actions">
                        <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="reunion-ver" data-id="${a.id}" aria-label="Ver ${a.id}" title="Ver / PDF"><i class="fa fa-file-pdf-o" aria-hidden="true"></i></button>
                        <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon" data-action="reunion-editar" data-id="${a.id}" aria-label="Editar ${a.id}" title="Editar"><i class="fa fa-pencil" aria-hidden="true"></i></button>
                    </div></td>
                </tr>`;
    })}</tbody>
            </table>
        </div>`);
}

// ---------------------------------------------------------------------------
// Validación de formularios: errores bajo cada campo
// ---------------------------------------------------------------------------
function limpiarErrores(form) {
    $$('.dcl-error', form).forEach((e) => e.remove());
    $$('[aria-invalid]', form).forEach((e) => e.removeAttribute('aria-invalid'));
}

function mostrarErrores(form, errores) {
    let primero = null;
    Object.entries(errores).forEach(([campo, texto]) => {
        // Grupos de opciones (radios) o campos compuestos: el error va bajo el contenedor marcado con data-campo.
        const el = form.elements[campo];
        const destino = campo === 'modelos' || !el || el instanceof RadioNodeList ? $(`[data-campo="${campo}"]`, form) : el;
        if (!destino) return;
        destino.setAttribute('aria-invalid', 'true');
        const msg = document.createElement('span');
        msg.className = 'dcl-error';
        msg.textContent = texto;
        msg.id = `dcl-err-${form.getAttribute('id')}-${campo}`;
        destino.setAttribute('aria-describedby', msg.id);
        destino.insertAdjacentElement('afterend', msg);
        if (!primero) primero = destino;
    });
    if (primero && primero.focus) primero.focus();
    UI.toast('Revisa los campos marcados.', 'error');
}

// ---------------------------------------------------------------------------
// Agenda compartida (reuniones y seguimientos)
//   Todos ven todos los eventos; cada evento sale en la agenda de cada asistente.
//   Solo quien lo creó o un administrador lo edita (el servidor también lo verifica).
// ---------------------------------------------------------------------------
const AG_HORA_INI = 6;   // primera hora visible en día/semana
const AG_HORA_FIN = 21;  // última hora visible
const AG_ALTO_HORA = 52; // px por hora (coincide con --ag-hora en el CSS)
const AG_COLORES = ['#2b59d1', '#d9480f', '#2b8a3e', '#7048e8', '#c2255c', '#0b7285', '#b35c00', '#4263eb', '#862e9c', '#5c940d'];
const AG_DIAS_CORTOS = ['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'];
const AG_HORAS = (() => {
    const lista = [];
    for (let m = AG_HORA_INI * 60; m <= AG_HORA_FIN * 60; m += 30) lista.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
    return lista;
})();

const agMin = (h) => { const [a, b] = String(h).split(':').map(Number); return a * 60 + b; };
const agHora = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const agHora12 = (h) => {
    const m = agMin(h);
    const hh = Math.floor(m / 60);
    return `${((hh + 11) % 12) + 1}:${String(m % 60).padStart(2, '0')} ${hh < 12 ? 'a. m.' : 'p. m.'}`;
};
/** La agenda usa el reloj de quien la mira (el servidor puede estar en otra zona horaria). */
const agHoy = () => isoLocal(Date.now()).slice(0, 10);
const agAhoraMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const agLunes = (f) => sumarDias(f, -((new Date(parseFecha(f)).getUTCDay() + 6) % 7));
const agDiaSemana = (f) => (new Date(parseFecha(f)).getUTCDay() + 6) % 7; // 0 = lunes

const cuenta = (u) => state.cuentas.find((c) => c.usuario === u) || null;
const nombreCuenta = (u) => (cuenta(u) || { nombre: u }).nombre;
const primerNombre = (u) => nombreCuenta(u).split(' ')[0];
function colorDe(u) {
    const i = state.cuentas.findIndex((c) => c.usuario === u);
    return i < 0 ? '#868e96' : AG_COLORES[i % AG_COLORES.length];
}
const puedeEditarEvento = (ev) => state.yo.admin || ev.creador === state.yo.usuario;

function eventosVisibles() {
    const { ocultos, soloMios } = state.ag;
    return state.agenda.filter((ev) => {
        const personas = ev.asistentes || [];
        if (soloMios && !personas.includes(state.yo.usuario) && ev.creador !== state.yo.usuario) return false;
        return personas.some((p) => !ocultos.has(p));
    });
}
const eventosDelDia = (lista, f) => lista.filter((ev) => ev.fecha === f).sort((a, b) => a.inicio.localeCompare(b.inicio) || a.fin.localeCompare(b.fin));

/** Eventos que se cruzan van lado a lado: columna y número de columnas de cada uno. */
function acomodarDia(evs) {
    const out = [];
    let grupo = [];
    let finGrupo = -1;
    const cerrar = () => {
        const cols = [];
        grupo.forEach((ev) => {
            let c = cols.findIndex((fin) => fin <= agMin(ev.inicio));
            if (c < 0) { c = cols.length; cols.push(0); }
            cols[c] = agMin(ev.fin);
            out.push({ ev, col: c });
        });
        out.slice(out.length - grupo.length).forEach((o) => { o.cols = cols.length; });
        grupo = [];
    };
    evs.forEach((ev) => {
        if (grupo.length && agMin(ev.inicio) >= finGrupo) cerrar();
        grupo.push(ev);
        finGrupo = Math.max(finGrupo, agMin(ev.fin));
    });
    if (grupo.length) cerrar();
    return out;
}

function tituloAgenda() {
    const { vista, fecha } = state.ag;
    if (vista === 'dia') return fmtFechaLarga(fecha);
    if (vista === 'mes') {
        const [y, m] = fecha.split('-').map(Number);
        return `${MESES_LARGOS[m - 1].replace(/^./, (c) => c.toUpperCase())} ${y}`;
    }
    const ini = agLunes(fecha);
    const fin = sumarDias(ini, 6);
    const [y1, m1, d1] = ini.split('-').map(Number);
    const [y2, m2, d2] = fin.split('-').map(Number);
    if (m1 === m2) return `${d1} – ${d2} ${MESES[m2 - 1]} ${y2}`;
    return `${d1} ${MESES[m1 - 1]}${y1 !== y2 ? ` ${y1}` : ''} – ${d2} ${MESES[m2 - 1]} ${y2}`;
}

function textoAsistentes(ev) {
    const p = ev.asistentes || [];
    if (!p.length) return '';
    return p.length === 1 ? primerNombre(p[0]) : `${primerNombre(p[0])} +${p.length - 1}`;
}

function bloqueEvento(o) {
    const { ev } = o;
    const top = ((agMin(ev.inicio) - AG_HORA_INI * 60) / 60) * AG_ALTO_HORA;
    const alto = Math.max(22, ((agMin(ev.fin) - agMin(ev.inicio)) / 60) * AG_ALTO_HORA - 2);
    // Eventos que se cruzan: cada uno se corre a la derecha y se monta sobre el anterior (como Google Calendar),
    // así el título sigue siendo legible aunque haya varios a la misma hora.
    const paso = 100 / o.cols;
    const izq = o.col * paso;
    const ancho = o.cols === 1 ? 100 : Math.min(100 - izq, paso * 1.7);
    const corto = alto < 44;
    const icono = ev.tipo === 'Seguimiento' ? 'fa-phone' : 'fa-users';
    return html`<button type="button" class="dcl-ag-ev${corto ? ' dcl-ag-ev--corto' : ''}${ev.tipo === 'Seguimiento' ? ' dcl-ag-ev--seg' : ''}"
        style="top:${top}px;height:${alto}px;left:calc(${izq}% + 2px);width:calc(${ancho}% - 4px);z-index:${2 + o.col};--c:${colorDe(ev.creador)}"
        data-action="agenda-ver" data-id="${ev.id}" title="${ev.titulo} · ${agHora12(ev.inicio)} – ${agHora12(ev.fin)} · ${(ev.asistentes || []).map(nombreCuenta).join(', ')}">
        <span class="dcl-ag-ev__titulo"><i class="fa ${icono}" aria-hidden="true"></i> ${ev.titulo}</span>
        <span class="dcl-ag-ev__meta">${corto ? agHora12(ev.inicio) : html`${agHora12(ev.inicio)} – ${agHora12(ev.fin)} · ${textoAsistentes(ev)}`}</span>
    </button>`;
}

function vistaColumnas(dias) {
    const visibles = eventosVisibles();
    const hoy = agHoy();
    const horas = [];
    for (let h = AG_HORA_INI; h < AG_HORA_FIN; h += 1) horas.push(h);
    const altoTotal = (AG_HORA_FIN - AG_HORA_INI) * AG_ALTO_HORA;
    const ahora = agAhoraMin();
    const lineaAhora = ahora >= AG_HORA_INI * 60 && ahora <= AG_HORA_FIN * 60 ? ((ahora - AG_HORA_INI * 60) / 60) * AG_ALTO_HORA : null;
    // La fila de los días va dentro de la misma zona con scroll (fija arriba): así ambas tienen siempre el mismo
    // ancho, aunque la barra de desplazamiento ocupe espacio (Windows), y las columnas quedan alineadas.
    return html`<div class="dcl-ag-sem" style="--dias:${dias.length}">
      <div class="dcl-ag-sem__scroll" data-ag-scroll>
        <div class="dcl-ag-sem__ancho">
            <div class="dcl-ag-sem__cab">
                <div class="dcl-ag-sem__gutter" aria-hidden="true"></div>
                ${dias.map((f) => {
                    const [, , d] = f.split('-').map(Number);
                    return html`<button type="button" class="dcl-ag-sem__dia${f === hoy ? ' is-hoy' : ''}" data-action="agenda-dia" data-fecha="${f}" title="Ver el día">
                        <span>${AG_DIAS_CORTOS[agDiaSemana(f)]}</span><strong>${d}</strong></button>`;
                })}
            </div>
                <div class="dcl-ag-sem__grid" style="height:${altoTotal}px">
                    <div class="dcl-ag-sem__horas" aria-hidden="true">
                        ${horas.map((h) => html`<span style="top:${(h - AG_HORA_INI) * AG_ALTO_HORA}px">${agHora12(agHora(h * 60)).replace(':00', '')}</span>`)}
                    </div>
                    ${dias.map((f) => html`<div class="dcl-ag-col${f === hoy ? ' is-hoy' : ''}${f < hoy ? ' is-pasado' : ''}">
                        ${AG_HORAS.slice(0, -1).map((h) => html`<button type="button" class="dcl-ag-slot" data-action="agenda-slot" data-fecha="${f}" data-hora="${h}"
                            aria-label="Agregar evento el ${fmtFechaLarga(f)} a las ${agHora12(h)}"></button>`)}
                        ${acomodarDia(eventosDelDia(visibles, f)).map(bloqueEvento)}
                        ${f === hoy && lineaAhora !== null ? html`<div class="dcl-ag-ahora" style="top:${lineaAhora}px" aria-hidden="true"></div>` : ''}
                    </div>`)}
                </div>
        </div>
      </div>
    </div>`;
}

function vistaMes() {
    const visibles = eventosVisibles();
    const hoy = agHoy();
    const [y, m] = state.ag.fecha.split('-').map(Number);
    const primero = `${y}-${String(m).padStart(2, '0')}-01`;
    const inicio = agLunes(primero);
    const celdas = Array.from({ length: 42 }, (_, i) => sumarDias(inicio, i));
    return html`<div class="dcl-ag-mes">
        <div class="dcl-ag-mes__cab">${AG_DIAS_CORTOS.map((d) => html`<span>${d}</span>`)}</div>
        <div class="dcl-ag-mes__grid">
            ${celdas.map((f) => {
                const evs = eventosDelDia(visibles, f);
                const otroMes = Number(f.slice(5, 7)) !== m;
                return html`<div class="dcl-ag-mes__celda${otroMes ? ' is-otro' : ''}${f === hoy ? ' is-hoy' : ''}">
                    <button type="button" class="dcl-ag-mes__num" data-action="agenda-dia" data-fecha="${f}" aria-label="Ver el ${fmtFechaLarga(f)}">${Number(f.slice(8))}</button>
                    ${evs.slice(0, 3).map((ev) => html`<button type="button" class="dcl-ag-chip" style="--c:${colorDe(ev.creador)}" data-action="agenda-ver" data-id="${ev.id}" title="${ev.titulo}">
                        <span class="dcl-ag-chip__hora">${ev.inicio}</span> ${ev.titulo}</button>`)}
                    ${evs.length > 3 ? html`<button type="button" class="dcl-ag-mas" data-action="agenda-dia" data-fecha="${f}">+${evs.length - 3} más</button>` : ''}
                    <button type="button" class="dcl-ag-mes__agregar" data-action="agenda-slot" data-fecha="${f}" data-hora="" aria-label="Agregar evento el ${fmtFechaLarga(f)}"><i class="fa fa-plus" aria-hidden="true"></i></button>
                </div>`;
            })}
        </div>
    </div>`;
}

function proximosEventos() {
    const hoy = agHoy();
    const ahora = agHora(agAhoraMin());
    return eventosVisibles()
        .filter((ev) => ev.fecha > hoy || (ev.fecha === hoy && ev.fin > ahora))
        .sort((a, b) => a.fecha.localeCompare(b.fecha) || a.inicio.localeCompare(b.inicio))
        .slice(0, 5);
}

function renderAgenda() {
    const cont = region('agenda');
    if (!cont || !state.hoy) return;
    // Se conserva la posición del scroll entre renderizados (solo si la agenda está a la vista).
    const scroll = $('[data-ag-scroll]', cont);
    if (scroll && scroll.dataset.listo) state.ag.scroll = scroll.scrollTop;
    const { vista, fecha, ocultos, soloMios } = state.ag;
    let cuerpo;
    if (vista === 'mes') cuerpo = vistaMes();
    else if (vista === 'dia') cuerpo = vistaColumnas([fecha]);
    else cuerpo = vistaColumnas(Array.from({ length: 7 }, (_, i) => sumarDias(agLunes(fecha), i)));
    const proximos = proximosEventos();
    const hoy = agHoy();

    render(cont, html`<div class="dcl-card dcl-ag__card">
        <div class="dcl-ag__barra">
            <div class="dcl-ag__nav">
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--sm" data-action="agenda-hoy">Hoy</button>
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon dcl-btn--sm" data-action="agenda-mover" data-dir="-1" aria-label="Anterior"><i class="fa fa-chevron-left" aria-hidden="true"></i></button>
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon dcl-btn--sm" data-action="agenda-mover" data-dir="1" aria-label="Siguiente"><i class="fa fa-chevron-right" aria-hidden="true"></i></button>
                <h2 class="dcl-ag__titulo" aria-live="polite">${tituloAgenda()}</h2>
            </div>
            <div class="dcl-ag__acciones">
                <div class="dcl-segmented" role="group" aria-label="Vista del calendario">
                    ${[['dia', 'Día'], ['semana', 'Semana'], ['mes', 'Mes']].map(([v, t]) => html`<button type="button" class="dcl-segmented__btn" data-action="agenda-vista" data-vista="${v}" aria-pressed="${String(vista === v)}">${t}</button>`)}
                </div>
                <button type="button" class="dcl-btn dcl-btn--ghost dcl-btn--icon dcl-btn--sm" data-action="agenda-actualizar" aria-label="Actualizar" title="Ver los eventos que otros acaban de agregar"><i class="fa fa-refresh" aria-hidden="true"></i></button>
                <button type="button" class="dcl-btn dcl-btn--primary" data-action="agenda-nuevo"><i class="fa fa-plus" aria-hidden="true"></i> Nuevo evento</button>
            </div>
        </div>
        <div class="dcl-ag__cuerpo">
            <aside class="dcl-ag__lado">
                <h3 class="dcl-ag__subt">Personas</h3>
                <p class="dcl-help">Toca un nombre para ocultar o mostrar su agenda.</p>
                <ul class="dcl-ag-gente">
                    ${state.cuentas.map((c) => {
                        const on = !ocultos.has(c.usuario);
                        return html`<li><button type="button" class="dcl-ag-persona${on ? '' : ' is-off'}" style="--c:${colorDe(c.usuario)}" data-action="agenda-persona" data-usuario="${c.usuario}" aria-pressed="${String(on)}">
                            <span class="dcl-ag-persona__dot" aria-hidden="true"></span>${c.nombre}${c.usuario === state.yo.usuario ? html` <small>(tú)</small>` : ''}</button></li>`;
                    })}
                </ul>
                <button type="button" class="dcl-ag-solo${soloMios ? ' is-on' : ''}" data-action="agenda-solo-mios" aria-pressed="${String(soloMios)}">
                    <i class="fa ${soloMios ? 'fa-check-square' : 'fa-square-o'}" aria-hidden="true"></i> Solo mis eventos</button>
                <h3 class="dcl-ag__subt" style="margin-top:22px">Próximos</h3>
                ${proximos.length ? html`<ul class="dcl-ag-prox">${proximos.map((ev) => html`<li><button type="button" data-action="agenda-ver" data-id="${ev.id}" style="--c:${colorDe(ev.creador)}">
                    <span class="dcl-ag-prox__cuando">${ev.fecha === hoy ? 'Hoy' : ev.fecha === sumarDias(hoy, 1) ? 'Mañana' : fmtFecha(ev.fecha)} · ${agHora12(ev.inicio)}</span>
                    <span class="dcl-ag-prox__titulo">${ev.titulo}</span>
                    <span class="dcl-ag-prox__quien">${(ev.asistentes || []).map(primerNombre).join(', ')}</span></button></li>`)}</ul>`
                    : html`<p class="dcl-help">No hay eventos próximos.</p>`}
            </aside>
            <div class="dcl-ag__vista">${cuerpo}</div>
        </div>
    </div>`);

    const nuevoScroll = $('[data-ag-scroll]', cont);
    if (nuevoScroll && nuevoScroll.offsetParent) {
        nuevoScroll.scrollTop = state.ag.scroll ?? (8 - AG_HORA_INI) * AG_ALTO_HORA - 10; // abre en las 8 a. m.
        nuevoScroll.dataset.listo = '1';
    }
}

function moverAgenda(dir) {
    const { vista, fecha } = state.ag;
    if (vista === 'dia') state.ag.fecha = sumarDias(fecha, dir);
    else if (vista === 'semana') state.ag.fecha = sumarDias(fecha, dir * 7);
    else {
        const [y, m] = fecha.split('-').map(Number);
        const d = new Date(Date.UTC(y, m - 1 + dir, 1));
        state.ag.fecha = d.toISOString().slice(0, 10);
    }
    renderAgenda();
}

// --- Formulario de evento -------------------------------------------------
function renderAsistentesForm(seleccion) {
    render(region('evento-asistentes'), html`${state.cuentas.map((c) => html`<label class="dcl-ag-asis" style="--c:${colorDe(c.usuario)}">
        <input type="checkbox" name="asistentes" value="${c.usuario}"${seleccion.includes(c.usuario) ? raw(' checked') : ''}>
        <span><span class="dcl-ag-persona__dot" aria-hidden="true"></span>${c.nombre}</span></label>`)}`);
}

function abrirEvento(id = null, { fecha = '', hora = '' } = {}) {
    const form = $('#dcl-form-evento');
    const ev = id ? state.agenda.find((x) => x.id === id) : null;
    if (id && (!ev || !puedeEditarEvento(ev))) return;
    form.reset();
    limpiarErrores(form);
    delete form.dataset.confirmado;
    const choque = region('evento-choque');
    choque.hidden = true;
    render(region('evento-guardar'), html`<i class="fa fa-check" aria-hidden="true"></i> Guardar`);
    $('#dcl-modal-evento-titulo').textContent = ev ? 'Editar evento' : 'Nuevo evento';
    $('.dcl-ag-eliminar', form).hidden = !ev;

    let inicio = hora;
    if (!ev && !inicio) {
        // Por defecto: la próxima media hora si es hoy; si no, 9:00 a. m.
        const f = fecha || state.ag.fecha;
        const prox = Math.ceil((agAhoraMin() + 1) / 30) * 30;
        inicio = f === agHoy() && prox >= AG_HORA_INI * 60 && prox < AG_HORA_FIN * 60 ? agHora(prox) : '09:00';
    }
    const datos = ev || {
        id: '', tipo: 'Reunión', titulo: '', fecha: fecha || state.ag.fecha, inicio,
        fin: agHora(Math.min(agMin(inicio) + 60, AG_HORA_FIN * 60)), asistentes: [state.yo.usuario], grupo_id: '', empresa_id: '', lugar: '', nota: '',
    };
    form.elements.id.value = datos.id;
    $$('input[name="tipo"]', form).forEach((r) => { r.checked = r.value === datos.tipo; });
    form.elements.titulo.value = datos.titulo;
    form.elements.fecha.value = datos.fecha;
    form.elements.inicio.value = datos.inicio;
    form.elements.fin.value = datos.fin;
    form.dataset.inicioPrevio = datos.inicio;
    renderAsistentesForm(datos.asistentes || []);
    form.elements.grupo_id.value = datos.grupo_id || '';
    poblarEmpresas(form.elements.empresa_id);
    form.elements.empresa_id.value = datos.empresa_id || '';
    form.elements.lugar.value = datos.lugar || '';
    form.elements.nota.value = datos.nota || '';
    Modal.abrir('dcl-modal-evento');
}

/** Al mover la hora de inicio, la de fin se corre igual para conservar la duración (como Google Calendar). */
function ajustarFinEvento(form) {
    const ini = agMin(form.elements.inicio.value);
    const previo = agMin(form.dataset.inicioPrevio || form.elements.inicio.value);
    const duracion = Math.max(30, agMin(form.elements.fin.value) - previo);
    form.elements.fin.value = agHora(Math.min(ini + duracion, AG_HORA_FIN * 60));
    if (agMin(form.elements.fin.value) <= ini) form.elements.fin.value = agHora(Math.min(ini + 30, AG_HORA_FIN * 60));
    form.dataset.inicioPrevio = form.elements.inicio.value;
}

function cruces(ev) {
    return state.agenda.filter((x) => x.id !== ev.id && x.fecha === ev.fecha && x.inicio < ev.fin && ev.inicio < x.fin
        && (x.asistentes || []).some((p) => ev.asistentes.includes(p)));
}

function guardarEvento(form) {
    limpiarErrores(form);
    const id = form.elements.id.value;
    const previo = id ? state.agenda.find((x) => x.id === id) : null;
    const tipo = ($('input[name="tipo"]:checked', form) || {}).value || '';
    const datos = {
        tipo,
        titulo: form.elements.titulo.value.trim(),
        fecha: form.elements.fecha.value,
        inicio: form.elements.inicio.value,
        fin: form.elements.fin.value,
        asistentes: $$('input[name="asistentes"]:checked', form).map((c) => c.value),
        grupo_id: form.elements.grupo_id.value || null,
        empresa_id: form.elements.empresa_id.value || null,
        lugar: form.elements.lugar.value.trim(),
        nota: form.elements.nota.value.trim(),
    };
    const errores = {};
    if (!datos.titulo) errores.titulo = 'Escribe un título.';
    if (!fechaValida(datos.fecha)) errores.fecha = 'Elige la fecha.';
    if (!datos.inicio) errores.inicio = 'Elige la hora.';
    if (!datos.fin || agMin(datos.fin) <= agMin(datos.inicio)) errores.fin = 'Debe ser después de la hora de inicio.';
    if (!datos.asistentes.length) errores.asistentes = 'Marca al menos una persona.';
    if (Object.keys(errores).length) {
        if (errores.asistentes) {
            const cont = region('evento-asistentes');
            const msg = document.createElement('span');
            msg.className = 'dcl-error';
            msg.textContent = errores.asistentes;
            cont.insertAdjacentElement('afterend', msg);
            delete errores.asistentes;
        }
        mostrarErrores(form, errores);
        if (!Object.keys(errores).length) UI.toast('Revisa los campos marcados.', 'error');
        return;
    }

    const ev = previo
        ? { ...previo, ...datos }
        : { ...datos, id: `EVT-${state.secuencia.evt + 1}`, creador: state.yo.usuario, creador_nombre: state.yo.nombre, creado: isoLocal(Date.now()) };

    // Aviso (no bloqueo) si alguno de los asistentes ya tiene algo a esa hora.
    const choques = cruces(ev);
    if (choques.length && !form.dataset.confirmado) {
        const choque = region('evento-choque');
        render(choque, html`<i class="fa fa-exclamation-triangle" aria-hidden="true"></i>
            <div><strong>Hay cruce de horario:</strong>
            <ul>${choques.map((x) => html`<li>${(x.asistentes || []).filter((p) => ev.asistentes.includes(p)).map(nombreCuenta).join(', ')} ya tiene «${x.titulo}» de ${agHora12(x.inicio)} a ${agHora12(x.fin)}</li>`)}</ul>
            Si igual quieres guardarlo, vuelve a dar clic en el botón.</div>`);
        choque.hidden = false;
        form.dataset.confirmado = '1';
        render(region('evento-guardar'), html`<i class="fa fa-check" aria-hidden="true"></i> Guardar de todos modos`);
        return;
    }

    if (previo) {
        state.agenda = state.agenda.map((x) => (x.id === ev.id ? ev : x));
    } else {
        state.secuencia.evt += 1;
        state.agenda.push(ev);
    }
    persistir([opGuardar('agenda', ev, !previo)]);
    Modal.cerrar();
    state.ag.fecha = ev.fecha;
    renderAgenda();
    UI.toast(previo ? 'Evento actualizado.' : `Evento agregado a la agenda de ${ev.asistentes.map(primerNombre).join(', ')}.`, 'ok');
}

function eliminarEvento(id) {
    const ev = state.agenda.find((x) => x.id === id);
    if (!ev || !puedeEditarEvento(ev)) return;
    if (!window.confirm(`¿Eliminar «${ev.titulo}» de la agenda? Se quitará para todos los asistentes.`)) return;
    state.agenda = state.agenda.filter((x) => x.id !== id);
    persistir([opEliminar('agenda', id)]);
    Modal.cerrar();
    renderAgenda();
    UI.toast('Evento eliminado.', 'ok');
}

function verEvento(id) {
    const ev = state.agenda.find((x) => x.id === id);
    if (!ev) return;
    const e = ev.empresa_id ? state.mapaEmpresas.get(ev.empresa_id) : null;
    const g = ev.grupo_id ? state.mapaGrupos.get(ev.grupo_id) : null;
    const cliente = [g && g.nombre, e && e.nombre].filter(Boolean).join(' · ');
    const esEnlace = /^https?:\/\//i.test(ev.lugar || '');
    $('#dcl-modal-evento-ver-titulo').textContent = ev.tipo;
    render(region('evento-ver'), html`<div class="dcl-ag-det" style="--c:${colorDe(ev.creador)}">
        <span class="dcl-ag-det__tipo"><i class="fa ${ev.tipo === 'Seguimiento' ? 'fa-phone' : 'fa-users'}" aria-hidden="true"></i> ${ev.tipo}</span>
        <h3 class="dcl-detail-titulo">${ev.titulo}</h3>
        <p class="dcl-ag-det__cuando"><i class="fa fa-clock-o" aria-hidden="true"></i> ${fmtFechaLarga(ev.fecha)} · ${agHora12(ev.inicio)} – ${agHora12(ev.fin)}</p>
        <h4 class="dcl-subtitulo">Asistentes</h4>
        <ul class="dcl-ag-det__gente">${(ev.asistentes || []).map((p) => html`<li style="--c:${colorDe(p)}"><span class="dcl-ag-persona__dot" aria-hidden="true"></span>${nombreCuenta(p)}</li>`)}</ul>
        ${cliente ? html`<h4 class="dcl-subtitulo">Cliente</h4><p>${cliente}</p>` : ''}
        ${ev.lugar ? html`<h4 class="dcl-subtitulo">Lugar o enlace</h4><p>${esEnlace ? html`<a class="dcl-link" href="${ev.lugar}" target="_blank" rel="noopener noreferrer">${ev.lugar}</a>` : ev.lugar}</p>` : ''}
        ${ev.nota ? html`<h4 class="dcl-subtitulo">Nota</h4><p class="dcl-detail-desc">${ev.nota}</p>` : ''}
        <p class="dcl-help" style="margin-top:16px">Creado por ${ev.creador_nombre || nombreCuenta(ev.creador)}${ev.creado ? ` · ${fmtFecha(ev.creado.slice(0, 10))}` : ''}</p>
    </div>`);
    render(region('evento-ver-foot'), puedeEditarEvento(ev)
        ? html`<button type="button" class="dcl-btn dcl-btn--ghost" data-action="agenda-eliminar" data-id="${ev.id}"><i class="fa fa-trash" aria-hidden="true"></i> Eliminar</button>
            <button type="button" class="dcl-btn dcl-btn--primary" data-action="agenda-editar" data-id="${ev.id}"><i class="fa fa-pencil" aria-hidden="true"></i> Editar</button>`
        : html`<span class="dcl-help">Solo ${ev.creador_nombre || nombreCuenta(ev.creador)} o un administrador puede cambiarlo.</span>
            <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cerrar</button>`);
    Modal.abrir('dcl-modal-evento-ver');
}

/** Trae los eventos que otras personas agregaron (sin tocar lo demás de la pantalla). */
async function refrescarAgenda({ avisar = false } = {}) {
    if (!state.hoy || guardadosEnCurso > 0 || Modal.abierto || Pendientes.lista.length) return;
    try {
        const data = await Api.cargarTodo(root.dataset.endpoint);
        if (!data || guardadosEnCurso > 0) return;
        state.agenda = Array.isArray(data.agenda) ? data.agenda : state.agenda;
        state.cuentas = Array.isArray(data.cuentas) ? data.cuentas : state.cuentas;
        state.secuencia.evt = Math.max(state.secuencia.evt, ...state.agenda.map((x) => Number(String(x.id).replace('EVT-', '')) || 0));
        renderAgenda();
        if (avisar) UI.toast('Agenda actualizada.', 'ok', 2500);
    } catch (err) {
        if (avisar) UI.toast(err.message || 'No fue posible actualizar la agenda.', 'error');
    }
}

function accionAgenda(btn) {
    const { action, id } = btn.dataset;
    switch (action) {
        case 'agenda-hoy': state.ag.fecha = agHoy(); renderAgenda(); break;
        case 'agenda-mover': moverAgenda(Number(btn.dataset.dir)); break;
        case 'agenda-vista': state.ag.vista = btn.dataset.vista; state.ag.scroll = null; renderAgenda(); break;
        case 'agenda-dia': state.ag.vista = 'dia'; state.ag.fecha = btn.dataset.fecha; state.ag.scroll = null; renderAgenda(); break;
        case 'agenda-nuevo': abrirEvento(null, { fecha: state.ag.vista === 'dia' ? state.ag.fecha : '' }); break;
        case 'agenda-slot': abrirEvento(null, { fecha: btn.dataset.fecha, hora: btn.dataset.hora }); break;
        case 'agenda-ver': verEvento(id); break;
        case 'agenda-editar': abrirEvento(id); break;
        case 'agenda-eliminar': eliminarEvento(id || $('#dcl-form-evento').elements.id.value); break;
        case 'agenda-persona': {
            const u = btn.dataset.usuario;
            if (state.ag.ocultos.has(u)) state.ag.ocultos.delete(u); else state.ag.ocultos.add(u);
            renderAgenda();
            break;
        }
        case 'agenda-solo-mios': state.ag.soloMios = !state.ag.soloMios; renderAgenda(); break;
        case 'agenda-actualizar': refrescarAgenda({ avisar: true }); break;
        default: return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// Pestañas
// ---------------------------------------------------------------------------
const TABS = ['resumen', 'pendientes', 'cliente', 'prospectos', 'portafolio', 'historial', 'agenda'];

function activarTab(tab, { foco = false } = {}) {
    if (!TABS.includes(tab)) tab = 'resumen';
    state.tab = tab;
    $$('[data-dcl-tab]').forEach((b) => {
        const on = b.dataset.dclTab === tab;
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
        if (on && foco) b.focus();
    });
    TABS.forEach((t) => { $(`#dcl-panel-${t}`).hidden = t !== tab; });
    if (tab === 'agenda') { renderAgenda(); refrescarAgenda(); }
    if (window.location.hash !== `#${tab}`) {
        try { history.replaceState(null, '', `#${tab}`); } catch (e) { /* p. ej. archivo abierto localmente */ }
    }
}

// ---------------------------------------------------------------------------
// Render general y llenado de selects
// ---------------------------------------------------------------------------
function renderTodo() {
    renderResumen();
    renderPendientes();
    renderVistaCliente();
    renderProspectos();
    renderPortafolio();
    renderHistorial();
    renderActasReunion();
    renderAvisoReunion();
    renderEliminados();
    renderAgenda();
}

function llenarSelects() {
    const fuentes = {
        responsables: state.usuarios.responsables.map((n) => [n, n]),
        asesores: state.usuarios.asesores.map((n) => [n, n]),
        tipos: TIPOS.map((t) => [t, t]),
        etapas: TODAS_ETAPAS.map((e) => [e.id, `${e.nombre} (${e.prob} %)`]),
        canales: CANALES.map((c) => [c, c]),
        canalesEntrada: CANALES_ENTRADA.map((c) => [c, c]),
        tiposSolicitud: TIPOS_SOLICITUD.map((c) => [c, c]),
        estadosContrato: ESTADOS_CONTRATO.map((c) => [c, c]),
        prioridades: PRIORIDADES.map((c) => [c, c]),
        grupos: state.grupos.map((g) => [g.id, g.nombre]),
        lineas: LINEAS.map((l) => [l, l]),
        horas: AG_HORAS.map((h) => [h, agHora12(h)]),
    };
    // Se puede llamar de nuevo (p. ej. al aparecer un responsable nuevo): reemplaza las opciones cargadas antes.
    $$('[data-opciones]').forEach((sel) => {
        const previo = sel.value;
        $$('option[data-cat]', sel).forEach((o) => o.remove());
        (fuentes[sel.dataset.opciones] || []).forEach(([valor, texto]) => {
            const o = document.createElement('option');
            o.value = valor;
            o.textContent = texto;
            o.dataset.cat = '1';
            sel.appendChild(o);
        });
        if (sel.tagName === 'SELECT') sel.value = previo;
    });
    $$('select[data-empresas-de]').forEach(poblarEmpresas);
}

/** Agrega nombres nuevos a un catálogo (responsables o asesores) y refresca las listas. */
function agregarAlCatalogo(clave, nombres) {
    const lista = state.usuarios[clave];
    const nuevos = [...new Set(nombres.filter((n) => n && !lista.includes(n)))];
    if (!nuevos.length) return;
    lista.push(...nuevos);
    lista.sort((a, b) => a.localeCompare(b, 'es'));
    llenarSelects();
}

function mostrarCargando() {
    ['kpis', 'kpis-portafolio'].forEach((r) => render(region(r), html`${Array.from({ length: 5 }, () => html`<div class="dcl-skeleton" aria-hidden="true"></div>`)}`));
    ['urgentes', 'sin-asignar', 'embudo', 'responsables', 'seguimientos', 'cross-top', 'tabla-pendientes', 'vista-cliente', 'prospectos', 'matriz', 'portafolio', 'historial', 'agenda']
        .forEach((r) => render(region(r), UI.loader()));
}

function mostrarError(mensaje) {
    ['kpis', 'kpis-portafolio'].forEach((r) => render(region(r), html``));
    ['urgentes', 'tabla-pendientes', 'vista-cliente', 'prospectos', 'portafolio', 'historial', 'agenda'].forEach((r) => render(region(r), UI.error(mensaje)));
    ['sin-asignar', 'embudo', 'responsables', 'seguimientos', 'cross-top', 'matriz'].forEach((r) => render(region(r), html``));
}

// ---------------------------------------------------------------------------
// Eventos (delegados sobre el contenedor del módulo)
// ---------------------------------------------------------------------------
function accion(btn) {
    const { action, id } = btn.dataset;
    switch (action) {
        case 'ir-tab': activarTab(btn.dataset.tab); break;
        case 'filtrar-semaforo':
            limpiarFiltrosPend();
            state.filtrosPend.semaforo = btn.dataset.nivel;
            $('[data-filtro-pend="semaforo"]').value = btn.dataset.nivel;
            renderPendientes();
            activarTab('pendientes');
            break;
        case 'filtrar-sin-asignar':
            limpiarFiltrosPend();
            state.filtrosPend.responsable = SIN_ASIGNAR;
            $('[data-filtro-pend="responsable"]').value = SIN_ASIGNAR;
            renderPendientes();
            activarTab('pendientes');
            break;
        case 'periodo':
            state.filtrosPend.periodo = btn.dataset.periodo;
            if (btn.dataset.periodo === 'rango' && !state.filtrosPend.desde) {
                state.filtrosPend.desde = state.hoy;
                $('[data-filtro-pend="desde"]').value = state.hoy;
            }
            renderPendientes();
            break;
        case 'limpiar-filtros-pend': limpiarFiltrosPend(); break;
        case 'nuevo-pendiente': abrirFormPendiente(); break;
        case 'editar-pendiente': abrirFormPendiente(id); break;
        case 'ver-pendiente': verPendiente(id); break;
        case 'ver-cliente': verPendiente(id, { modoCliente: true }); break;
        case 'cerrar-pendiente': cerrarPendiente(id); break;
        case 'eliminar-pendiente': abrirEliminar(id || $('#dcl-form-pendiente').elements.id.value); break;
        case 'restaurar-pendiente': restaurarPendiente(id); break;
        case 'asignar': abrirAsignar(id, btn.dataset.desdeDetalle === '1'); break;
        case 'carga-masiva': abrirCargaMasiva(); break;
        case 'masiva-plantilla': descargarPlantilla(); break;
        case 'masiva-reiniciar': abrirCargaMasiva(); break;
        case 'masiva-confirmar': confirmarMasiva(); break;
        case 'masiva-rechazados': descargarRechazados(); break;
        case 'pantalla-completa': pantallaCompleta(); break;
        case 'reunion-nueva': nuevaReunion(state.filtrosCli.grupo, state.filtrosCli.empresa); break;
        case 'reunion-continuar': abrirReunion(); break;
        case 'reunion-asistente': {
            const r = state.reunion;
            const nombre = btn.dataset.nombre;
            if (r && !lineasDe(r.asistentes_cliente).includes(nombre)) {
                r.asistentes_cliente = [...lineasDe(r.asistentes_cliente), nombre].join('\n');
                const ta = $('[data-r="asistentes_cliente"]');
                if (ta) ta.value = r.asistentes_cliente;
                guardarBorrador();
            }
            break;
        }
        case 'ficha': abrirFicha(btn.dataset.grupo); break;
        case 'escalar': abrirEscalar(id); break;
        case 'filtrar-vencidos':
            limpiarFiltrosPend();
            state.filtrosPend.semaforo = 'rojo';
            $('[data-filtro-pend="semaforo"]').value = 'rojo';
            renderPendientes();
            activarTab('pendientes');
            break;
        case 'filtrar-por-escalar':
        case 'filtrar-escalados':
            limpiarFiltrosPend();
            state.filtrosPend.escala = action === 'filtrar-por-escalar' ? 'por' : 'escalados';
            $('[data-filtro-pend="escala"]').value = state.filtrosPend.escala;
            renderPendientes();
            activarTab('pendientes');
            break;
        case 'reunion-guardar': guardarReunion(); break;
        case 'reunion-descartar': descartarReunion(); break;
        case 'reunion-ver': { const a = state.actas.find((x) => x.id === id); if (a) mostrarActaReunion(a); break; }
        case 'reunion-editar': editarReunion(id); break;
        case 'reunion-punto-agregar':
            cambiarEstructuraReunion((r) => r.puntos.push(puntoVacio()), `puntos.${state.reunion.puntos.length}.titulo`);
            break;
        case 'reunion-punto-quitar': cambiarEstructuraReunion((r) => r.puntos.splice(Number(btn.dataset.i), 1)); break;
        case 'reunion-req-agregar': {
            const i = Number(btn.dataset.i);
            const j = state.reunion.puntos[i].requerimientos.length;
            cambiarEstructuraReunion((r) => r.puntos[i].requerimientos.push({ ...reqReunionVacio(), empresa_id: r.empresa_id }), `puntos.${i}.requerimientos.${j}.titulo`);
            break;
        }
        case 'reunion-req-quitar': cambiarEstructuraReunion((r) => r.puntos[Number(btn.dataset.i)].requerimientos.splice(Number(btn.dataset.j), 1)); break;
        case 'acta-cliente': abrirActa({ tipo: 'cliente', grupo: state.filtrosCli.grupo, empresa: state.filtrosCli.empresa }); break;
        case 'abrir-acta': abrirActa({ tipo: 'interna', grupo: state.filtrosHist.grupo, empresa: state.filtrosHist.empresa, responsable: state.filtrosHist.responsable }); break;
        case 'acta-excel': {
            const cfg = leerConfigActa($('#dcl-form-acta'));
            if (cfg) exportarActaExcel(construirActa(cfg));
            break;
        }
        case 'nuevo-prospecto': abrirFormProspecto(); break;
        case 'editar-prospecto': abrirFormProspecto(id); break;
        case 'vista-prospectos': state.vistaProspectos = btn.dataset.vista; renderProspectos(); break;
        case 'explorar': explorarVentaCruzada(btn.dataset.grupo, btn.dataset.linea); break;
        case 'port-toggle': {
            const g = btn.dataset.grupo;
            if (state.portAbiertos.has(g)) state.portAbiertos.delete(g); else state.portAbiertos.add(g);
            renderPortafolio();
            break;
        }
        case 'port-expandir': state.grupos.forEach((g) => state.portAbiertos.add(g.id)); renderPortafolio(); break;
        case 'port-contraer': state.portAbiertos.clear(); renderPortafolio(); break;
        case 'req-empresa': {
            const e = state.mapaEmpresas.get(btn.dataset.empresa);
            abrirFormPendiente(null, { empresa_id: e ? e.id : null, grupo: e ? e.grupo_id : '' });
            break;
        }
        case 'hist-pagina': state.histPagina = Number(btn.dataset.pagina); renderHistorial(); break;
        case 'exportar': exportarHistorial(); break;
        case 'cerrar-modal': Modal.cerrar(); break;
        case 'descargar': UI.toast(`La descarga de "${btn.dataset.archivo}" estará disponible al conectar la información real.`, 'info'); break;
        case 'reintentar': iniciarCarga(); break;
        default: accionAgenda(btn); break;
    }
}

function enlazarEventos() {
    root.addEventListener('click', (ev) => {
        const tabBtn = ev.target.closest('[data-dcl-tab]');
        if (tabBtn) { activarTab(tabBtn.dataset.dclTab); return; }
        if (ev.target.classList && ev.target.classList.contains('dcl-modal')) { Modal.cerrar(); return; }
        const btn = ev.target.closest('[data-action]');
        if (btn && btn.tagName !== 'INPUT' && !btn.disabled) accion(btn);
    });

    root.addEventListener('change', (ev) => {
        const t = ev.target;
        if (t.dataset.action === 'toggle-recobros') sincronizarRecobros(t.form);
        if (t.name === 'etapa' && t.form && t.form.getAttribute('id') === 'dcl-form-prospecto') sincronizarMotivo(t.form);
        if (t.dataset.filtroPros === 'perdidos') { state.filtrosPros.perdidos = t.checked; renderProspectos(); }
        if (t.dataset.action === 'masiva-archivo') procesarArchivoMasiva(t);
        if (t.name === 'inicio' && t.form && t.form.getAttribute('id') === 'dcl-form-evento') ajustarFinEvento(t.form);
        if (t.name === 'motivo' && t.form && t.form.getAttribute('id') === 'dcl-form-eliminar') {
            const err = $('[data-campo="motivo"] + .dcl-error', t.form);
            if (err) err.remove();
        }
        // Al cambiar fecha, horas o asistentes de un evento, se vuelve a revisar el cruce de horario.
        if (t.form && t.form.getAttribute('id') === 'dcl-form-evento' && t.form.dataset.confirmado) {
            delete t.form.dataset.confirmado;
            region('evento-choque').hidden = true;
            render(region('evento-guardar'), html`<i class="fa fa-check" aria-hidden="true"></i> Guardar`);
        }
        if (t.dataset.action === 'masiva-solo-errores' && state.masiva) { state.masiva.soloErrores = t.checked; renderMasiva(); }
        // Selects de grupo de formularios (sin filtro asociado): repoblar empresas.
        if (t.tagName === 'SELECT' && t.dataset.opciones === 'grupos' && t.form) poblarDependientes(t);
    });

    root.addEventListener('input', (ev) => {
        const t = ev.target;
        const esGrupo = t.tagName === 'SELECT' && t.dataset.opciones === 'grupos' && !t.form;
        if (esGrupo) poblarDependientes(t);
        if (t.dataset.filtroPend) {
            state.filtrosPend[t.dataset.filtroPend] = t.value;
            if (esGrupo) state.filtrosPend.empresa = $('#dcl-pend-empresa').value;
            renderPendientes();
        }
        if (t.dataset.filtroCli) {
            state.filtrosCli[t.dataset.filtroCli] = t.value;
            if (esGrupo) state.filtrosCli.empresa = $('#dcl-cli-empresa').value;
            renderVistaCliente();
        }
        if (t.dataset.filtroPros && t.type !== 'checkbox') { state.filtrosPros[t.dataset.filtroPros] = t.value; renderProspectos(); }
        if (t.dataset.filtroPort) { state.filtrosPort[t.dataset.filtroPort] = t.value; renderPortafolio(); }
        if (t.dataset.filtroHist) {
            state.filtrosHist[t.dataset.filtroHist] = t.value;
            if (esGrupo) state.filtrosHist.empresa = $('#dcl-hist-empresa').value;
            state.histPagina = 1;
            renderHistorial();
            renderActasReunion();
        }
        if (t.name === 'detalle' && t.form && t.form.getAttribute('id') === 'dcl-form-eliminar' && t.value.trim().length >= 5) {
            t.removeAttribute('aria-invalid');
            if (t.nextElementSibling && t.nextElementSibling.classList.contains('dcl-error')) t.nextElementSibling.remove();
        }
        // Campos del acta de reunión: se actualiza el borrador y se guarda en el navegador.
        if (t.dataset.r && state.reunion) {
            asignarRuta(state.reunion, t.dataset.r, t.value);
            if (t.getAttribute('aria-invalid')) {
                t.removeAttribute('aria-invalid');
                if (t.nextElementSibling && t.nextElementSibling.classList.contains('dcl-error')) t.nextElementSibling.remove();
            }
            guardarBorrador();
        }
    });

    root.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const f = ev.target;
        // getAttribute: los formularios tienen un campo name="id" que oculta la propiedad form.id.
        const formId = f.getAttribute('id');
        if (formId === 'dcl-form-pendiente') guardarPendiente(f);
        else if (formId === 'dcl-form-prospecto') guardarProspecto(f);
        else if (formId === 'dcl-form-asignar') guardarAsignacion(f);
        else if (formId === 'dcl-form-cierre') guardarCierre(f);
        else if (formId === 'dcl-form-escalar') guardarEscalamiento(f);
        else if (formId === 'dcl-form-evento') guardarEvento(f);
        else if (formId === 'dcl-form-eliminar') guardarEliminacion(f);
        else if (formId === 'dcl-form-acta') {
            const cfg = leerConfigActa(f);
            if (cfg) { Modal.cerrar(); mostrarActa(construirActa(cfg)); }
        } else if (f.dataset.form === 'comentario') agregarComentario(f);
    });

    // Navegación con flechas entre pestañas (patrón WAI-ARIA)
    $('.dcl-tabs').addEventListener('keydown', (ev) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
        ev.preventDefault();
        const i = TABS.indexOf(state.tab);
        const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: TABS.length - 1 }[ev.key];
        activarTab(TABS[(next + TABS.length) % TABS.length], { foco: true });
    });

    document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape') return;
        if (state.acta) cerrarActa();
        else if (Modal.abierto) Modal.cerrar();
    });

    // Arrastrar y soltar en el tablero de prospectos
    let arrastrando = null;
    root.addEventListener('dragstart', (ev) => {
        const card = ev.target.closest && ev.target.closest('.dcl-pcard');
        if (!card) return;
        arrastrando = card.dataset.pid;
        card.classList.add('dcl-pcard--dragging');
        ev.dataTransfer.effectAllowed = 'move';
        ev.dataTransfer.setData('text/plain', arrastrando);
    });
    root.addEventListener('dragend', (ev) => {
        const card = ev.target.closest && ev.target.closest('.dcl-pcard');
        if (card) card.classList.remove('dcl-pcard--dragging');
        $$('.dcl-col--drop').forEach((c) => c.classList.remove('dcl-col--drop'));
        arrastrando = null;
    });
    root.addEventListener('dragover', (ev) => {
        const col = ev.target.closest && ev.target.closest('.dcl-col');
        if (!col || !arrastrando) return;
        ev.preventDefault();
        $$('.dcl-col--drop').forEach((c) => { if (c !== col) c.classList.remove('dcl-col--drop'); });
        col.classList.add('dcl-col--drop');
    });
    root.addEventListener('drop', (ev) => {
        const col = ev.target.closest && ev.target.closest('.dcl-col');
        if (!col || !arrastrando) return;
        ev.preventDefault();
        col.classList.remove('dcl-col--drop');
        moverProspecto(arrastrando, col.dataset.etapa);
    });
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

/** Llena las listas de negocio con lo que trae la base (data.listas: {categoría: [{codigo, nombre, valor}]}). */
function aplicarListas(listas) {
    const L = listas && typeof listas === 'object' ? listas : {};
    const nombres = (cat) => (Array.isArray(L[cat]) ? L[cat] : []).map((x) => String(x.nombre));
    const llenar = (destino, valores) => destino.splice(0, destino.length, ...valores);
    const etapas = (Array.isArray(L['Etapa prospecto']) ? L['Etapa prospecto'] : [])
        .map((x) => ({ id: String(x.codigo), nombre: String(x.nombre), prob: Number(x.valor) || 0 }));
    const perdido = etapas.find((e) => e.id === 'perdido');
    if (perdido) Object.assign(ETAPA_PERDIDO, perdido);
    llenar(ETAPAS, etapas.filter((e) => e.id !== 'perdido'));
    llenar(TODAS_ETAPAS, [...ETAPAS, ETAPA_PERDIDO]);
    llenar(ETAPAS_ACTIVAS, ETAPAS.filter((e) => e.id !== 'ganado').map((e) => e.id));
    llenar(CANALES, nombres('Canal prospecto'));
    llenar(ESTADOS_CONTRATO, nombres('Estado contrato'));
    llenar(TIPOS, nombres('Línea requerimiento'));
    llenar(ESTADOS, nombres('Estado requerimiento'));
    llenar(PRIORIDADES, nombres('Prioridad'));
    llenar(CANALES_ENTRADA, nombres('Canal entrada'));
    llenar(TIPOS_SOLICITUD, nombres('Tipo solicitud'));
    llenar(NIVELES_ESCALAMIENTO, nombres('Nivel escalamiento'));
    llenar(MOTIVOS_ESCALAMIENTO, nombres('Motivo escalamiento'));
    const param = (codigo) => ((Array.isArray(L['Parámetro']) ? L['Parámetro'] : []).find((x) => x.codigo === codigo) || {}).valor;
    const meta = Number(param('meta_a_tiempo'));
    if (meta > 0 && meta <= 100) META_A_TIEMPO = meta;
    llenar(CONTACTO_BYMEDIA, [['fa-phone', param('bymedia_telefono')], ['fa-globe', param('bymedia_web')], ['fa-envelope', param('bymedia_correo')]]
        .filter(([, v]) => v));
}

async function iniciarCarga() {
    mostrarCargando();
    try {
        const data = await Api.cargarTodo(root.dataset.endpoint);
        if (!data) return;
        state.hoy = esFecha(data.hoy) ? data.hoy : new Date().toISOString().slice(0, 10);
        state.ahora = typeof data.ahora === 'string' && !Number.isNaN(Date.parse(data.ahora)) ? data.ahora : isoLocal(Date.now());
        state.cargadoEn = Date.now();
        aplicarListas(data.listas);
        state.usuarios = data.usuarios || { responsables: [], asesores: [] };
        state.grupos = data.grupos || [];
        state.empresas = data.empresas || [];
        state.mapaGrupos = new Map(state.grupos.map((g) => [g.id, g]));
        state.mapaEmpresas = new Map(state.empresas.map((e) => [e.id, e]));
        state.pendientes = (data.pendientes || []).map((p) => ({ ...p, adjuntos: p.adjuntos || [], seguimiento: p.seguimiento || [] }));
        state.prospectos = (data.prospectos || []).map((p) => ({ canal: '', proxima_accion: '', bloqueador: '', grupo_id: null, ...p }));
        state.historial = (data.historial || []).map((h) => ({ estado: 'Cerrado', seguimiento: [], ...h }));
        state.eliminados = (data.eliminados || []).map((e) => ({ seguimiento: [], adjuntos: [], ...e }));
        state.portafolio = data.portafolio || [];
        state.actas = data.actas || [];
        state.abc = data.abc || {};
        state.fichas = data.fichas || {};
        state.canales = data.canales || [];
        state.agenda = Array.isArray(data.agenda) ? data.agenda : [];
        state.cuentas = Array.isArray(data.cuentas) ? data.cuentas : [];
        if (data.yo) state.yo = { usuario: String(data.yo.usuario || ''), nombre: String(data.yo.nombre || ''), admin: !!data.yo.admin };
        if (!state.ag.fecha) {
            state.ag.fecha = agHoy();
            if (window.innerWidth < 700) state.ag.vista = 'dia'; // en el celular, un día a la vez
        }
        const maxNum = (lista, pref) => lista.reduce((m, x) => Math.max(m, Number(String(x.id).replace(pref, '')) || 0), 0);
        state.secuencia.req = Math.max(maxNum(state.pendientes, 'REQ-'), maxNum(state.historial, 'REQ-'), maxNum(state.eliminados, 'REQ-'));
        state.secuencia.pro = maxNum(state.prospectos, 'PRO-');
        state.secuencia.act = maxNum(state.actas, 'ACT-');
        state.secuencia.evt = maxNum(state.agenda, 'EVT-');
        if (!state.reunion) state.reunion = leerBorrador();

        llenarSelects();
        $('#dcl-fecha-hoy').textContent = `Hoy: ${fmtFechaLarga(state.hoy)}`;
        renderTodo();
    } catch (err) {
        mostrarError(err.message || 'No fue posible cargar la información.');
    }
}

function init(app) {
    root = app;
    state.usuarioActual = app.dataset.usuario || '';
    try { state.firma = { ...state.firma, ...JSON.parse(app.dataset.firma || '{}') }; } catch (e) { /* sin datos de firma */ }
    enlazarEventos();
    vigilarSesion();
    activarTab((window.location.hash || '').replace('#', '') || 'resumen');
    // Cambios que quedaron sin guardar en una visita anterior (sesión cerrada): se guardan y se recarga.
    Pendientes.lista = Pendientes.leer();
    iniciarCarga().then(async () => {
        if (Pendientes.lista.length && await reintentarPendientes()) iniciarCarga();
        else if (Pendientes.lista.length) avisoSesion(true);
    });
    // Refresca las alertas de "sin asignar" (dependen de la hora) cada 10 minutos.
    setInterval(() => { if (state.hoy) { renderResumen(); renderPendientes(); } }, 600000);
    // Con la agenda abierta, cada 2 minutos se traen los eventos que otros agregaron.
    setInterval(() => { if (state.tab === 'agenda' && !document.hidden) refrescarAgenda(); }, 120000);
    // Si se intenta salir mientras un cambio se está guardando, el navegador pide confirmación.
    window.addEventListener('beforeunload', (ev) => { if (guardadosEnCurso > 0 || Pendientes.lista.length) { ev.preventDefault(); ev.returnValue = ''; } });
}

const app = document.getElementById('dcl-app');
if (app) init(app);
