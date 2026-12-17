<?php

/**
 * CRM de clientes — requerimientos, prospectos, actas y agenda en la base de datos.
 *
 * Lectura: arma los registros con la misma forma que tenían en el crm.json (la que espera el navegador).
 * Escritura: recibe esos mismos registros y los guarda en las tablas. Cada registro se guarda completo
 * (sus seguimientos, escalamientos, soportes, puntos o asistentes se reemplazan) dentro de una transacción.
 */

declare(strict_types=1);

if (!defined('CRM')) {
    http_response_code(404);
    exit;
}

// ---------------------------------------------------------------------------
// Utilidades de conversión
// ---------------------------------------------------------------------------

/** Número de un identificador del CRM: 'REQ-15' → 15. */
function crm_num(string $id, string $prefijo): int
{
    if (!preg_match('/^' . $prefijo . '-(\d{1,7})$/', $id, $m)) {
        throw new CrmErrorUsuario('Identificador no válido.', 400);
    }
    return (int) $m[1];
}

/** Texto acotado al tamaño de la columna. */
function crm_txt(mixed $v, int $max): string
{
    return is_scalar($v) ? mb_substr(trim((string) $v), 0, $max) : '';
}

/** 'AAAA-MM-DD' válida o null. */
function crm_fecha(mixed $v): ?string
{
    return is_string($v) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $v)
        && checkdate((int) substr($v, 5, 2), (int) substr($v, 8, 2), (int) substr($v, 0, 4)) ? $v : null;
}

/** Fecha u hora ISO (con o sin zona) → 'AAAA-MM-DD HH:MM:SS' en hora de Colombia, o null. */
function crm_fecha_hora(mixed $v): ?string
{
    if (!is_string($v) || $v === '') {
        return null;
    }
    if (crm_fecha($v) !== null) {
        return "$v 00:00:00";
    }
    try {
        return (new DateTimeImmutable($v))->setTimezone(new DateTimeZone(date_default_timezone_get()))->format('Y-m-d H:i:s');
    } catch (Exception) {
        return null;
    }
}

/** DATETIME de la base → como lo guardaba el navegador: solo fecha si es medianoche; si no, 'AAAA-MM-DDTHH:MM:SS'. */
function crm_iso(?string $v): ?string
{
    if ($v === null || $v === '') {
        return null;
    }
    return str_ends_with($v, ' 00:00:00') ? substr($v, 0, 10) : str_replace(' ', 'T', $v);
}

/** DATETIME de la base → ISO con zona horaria (como date('c')). */
function crm_iso_zona(?string $v): ?string
{
    return $v === null || $v === '' ? null : (new DateTimeImmutable($v))->format('c');
}

/** Mapa código → id de una tabla (grupos por gru_codigo, empresas por emp_cod), cargado una vez. */
function crm_ids(string $tabla): array
{
    static $cache = [];
    if (!isset($cache[$tabla])) {
        $sql = match ($tabla) {
            'grupos'   => 'SELECT gru_codigo AS c, idgruposempresariales AS i FROM gruposempresariales',
            'empresas' => 'SELECT emp_cod AS c, idempresas AS i FROM empresas',
            'usuarios' => 'SELECT usu_correo AS c, idusuarios AS i FROM usuarios',
            'nombres'  => 'SELECT usu_nombre AS c, idusuarios AS i FROM usuarios',
        };
        $cache[$tabla] = array_column(crm_consulta($sql), 'i', 'c');
    }
    return $cache[$tabla];
}

function crm_id_grupo(mixed $codigo): ?int
{
    return is_string($codigo) && $codigo !== '' ? (crm_ids('grupos')[$codigo] ?? null) : null;
}

function crm_id_empresa(mixed $codigo): ?int
{
    return is_string($codigo) && $codigo !== '' ? (crm_ids('empresas')[$codigo] ?? null) : null;
}

/** Usuario por el nombre con que firma (autor de un seguimiento); null si no es un usuario del CRM. */
function crm_id_autor(mixed $autor): ?int
{
    if (!is_string($autor) || trim($autor) === '') {
        return null;
    }
    $buscado = mb_strtolower(trim($autor));
    foreach (crm_ids('nombres') as $nombre => $id) {
        if (mb_strtolower((string) $nombre) === $buscado) {
            return (int) $id;
        }
    }
    return null;
}

/** Nombres de responsable de un requerimiento ('A / B') → hasta 3 ids. Los que no existan se crean como personas nuevas. */
function crm_ids_responsables(mixed $texto): array
{
    $nombres = array_values(array_unique(array_filter(array_map('trim', preg_split('/\s*\/\s*|\s*,\s*|\s+-\s+/', crm_txt($texto, 400)) ?: []))));
    $ids = [];
    foreach (array_slice($nombres, 0, 3) as $n) {
        $n = mb_substr($n, 0, 100);
        $fila = crm_consulta('SELECT idresponsables FROM responsables WHERE res_nombre = ?', [$n]);
        if ($fila) {
            $ids[] = (int) $fila[0]['idresponsables'];
        } else {
            // Igual que antes: un responsable escrito que no estaba registrado queda disponible desde ya.
            crm_ejecutar("INSERT INTO responsables (res_nombre, res_tipo, res_estado) VALUES (?, 'Persona', 1)", [$n]);
            $ids[] = (int) crm_bd()->lastInsertId();
        }
    }
    return array_pad($ids, 3, null);
}

// ---------------------------------------------------------------------------
// Lectura
// ---------------------------------------------------------------------------

/** Todo lo que guarda el CRM, con la misma forma que el crm.json: pendientes, historial, eliminados, prospectos, actas y agenda. */
function crm_datos_leer(): array
{
    $datos = ['pendientes' => [], 'historial' => [], 'eliminados' => []] + [
        'prospectos' => crm_leer_prospectos(),
        'actas'      => crm_leer_actas(),
        'agenda'     => crm_leer_agenda(),
    ];
    foreach (crm_leer_requerimientos() as [$coleccion, $r]) {
        $datos[$coleccion][] = $r;
    }
    return $datos;
}

/** @return array<int, array{0: string, 1: array}> [colección, registro], del más reciente al más antiguo. */
function crm_leer_requerimientos(): array
{
    $seg = [];
    foreach (crm_consulta(
        'SELECT s.*, u.usu_correo FROM seguimientos s LEFT JOIN usuarios u ON u.idusuarios = s.usuarios_idusuarios
          ORDER BY s.requerimientos_idrequerimientos, s.idseguimientos'
    ) as $s) {
        $seg[(int) $s['requerimientos_idrequerimientos']][] = $s;
    }
    $soportes = [];
    foreach (crm_consulta('SELECT requerimientos_idrequerimientos AS r, sop_nombre FROM soportes ORDER BY idsoportes') as $s) {
        $soportes[(int) $s['r']][] = $s['sop_nombre'];
    }

    $salida = [];
    foreach (crm_consulta(
        'SELECT q.*, g.gru_codigo, e.emp_cod, r1.res_nombre AS r1, r2.res_nombre AS r2, r3.res_nombre AS r3
           FROM requerimientos q
           LEFT JOIN gruposempresariales g ON g.idgruposempresariales = q.gruposempresariales_idgruposempresariales
           LEFT JOIN empresas e ON e.idempresas = q.empresas_idempresas
           LEFT JOIN responsables r1 ON r1.idresponsables = q.responsables_idresponsables
           LEFT JOIN responsables r2 ON r2.idresponsables = q.req_idresponsable2
           LEFT JOIN responsables r3 ON r3.idresponsables = q.req_idresponsable3
          ORDER BY q.idrequerimientos DESC'
    ) as $q) {
        $id = (int) $q['idrequerimientos'];
        $estado = (string) $q['req_estado'];
        $coleccion = $estado === 'Cerrado' ? 'historial' : ($estado === 'Eliminado' ? 'eliminados' : 'pendientes');

        $seguimiento = [];
        $escalamientos = [];
        $eliminacion = null;
        foreach ($seg[$id] ?? [] as $s) {
            if ($s['seg_tipo'] === 'Escalamiento') {
                $escalamientos[] = ['fecha' => crm_iso($s['seg_fecha']), 'autor' => $s['seg_autor'], 'nivel' => $s['seg_nivel'],
                    'motivo' => $s['seg_motivo'], 'hecho' => $s['seg_hecho'], 'impacto' => $s['seg_impacto'], 'necesita' => $s['seg_necesita']];
            } elseif ($s['seg_tipo'] === 'Eliminación') {
                $eliminacion = ['fecha' => crm_iso_zona($s['seg_fecha']), 'usuario' => (string) ($s['usu_correo'] ?? ''), 'autor' => $s['seg_autor'],
                    'motivo' => $s['seg_motivo'], 'detalle' => $s['seg_texto']];
            } else {
                $seguimiento[] = ['fecha' => crm_iso($s['seg_fecha']), 'autor' => $s['seg_autor'], 'texto' => $s['seg_texto'],
                    'visible_cliente' => (bool) $s['seg_visiblecliente']];
            }
        }

        $r = [
            'id' => 'REQ-' . $id,
            'titulo' => $q['req_caso'],
            'descripcion' => $q['req_descripcion'],
            'tipo' => $q['req_linea'],
            // Como en el JSON: con empresa, el grupo se deduce de ella; sin empresa, es todo el grupo (o interno si tampoco hay grupo).
            'empresa_id' => $q['emp_cod'],
            'grupo_id' => $q['emp_cod'] === null ? $q['gru_codigo'] : null,
            'responsable' => implode(' / ', array_filter([$q['r1'], $q['r2'], $q['r3']])),
            'prioridad' => $q['req_prioridad'],
            'estado' => $estado,
            'fecha_carga' => $q['req_fechacarga'] ?? '',
            'fecha_solicitud' => $q['req_fecha'] ?? '',
            'fecha_limite' => $q['req_fechalimite'] ?? '',
            'nota_fecha' => $q['req_notafecha'],
            'canal_entrada' => $q['req_canalentrada'],
            'tipo_solicitud' => $q['req_tiposolicitud'],
            'acta_id' => $q['actas_idactas'] !== null ? 'ACT-' . $q['actas_idactas'] : null,
            'escalamientos' => $escalamientos,
            'seguimiento' => $seguimiento,
        ];
        if ($q['req_fechacreacion'] !== null && $coleccion !== 'historial') {
            $r['creado_en'] = str_replace(' ', 'T', (string) $q['req_fechacreacion']);
        }
        if ($q['req_estadoprevio'] !== '') {
            $r['estado_previo'] = $q['req_estadoprevio'];
        }
        $cierre = $q['req_notacierre'] !== '' || $q['req_archivocierre'] !== '' || $q['req_autorcierre'] !== '';
        if ($cierre) {
            $r['evidencia_cierre'] = ['fecha' => $q['req_fechacierre'] ?? '', 'autor' => $q['req_autorcierre'],
                'nota' => $q['req_notacierre'], 'archivo' => $q['req_archivocierre']];
        }
        // El historial guarda los archivos en «documentos» y la fecha de cierre; los activos y eliminados en «adjuntos».
        if ($coleccion === 'historial') {
            $r['documentos'] = $soportes[$id] ?? [];
            $r['fecha_cierre'] = $q['req_fechacierre'] ?? '';
            $r['evidencia_cierre'] ??= null;
        } else {
            $r['adjuntos'] = $soportes[$id] ?? [];
        }
        if ($coleccion === 'eliminados' && $eliminacion !== null) {
            $r['eliminacion'] = $eliminacion;
        }
        $salida[] = [$coleccion, $r];
    }
    return $salida;
}

function crm_leer_prospectos(): array
{
    return array_map(static fn(array $p): array => [
        'id' => 'PRO-' . $p['idprospectos'],
        'grupo_id' => $p['gru_codigo'],
        'empresa' => $p['pro_empresa'], 'nit' => $p['pro_nit'], 'contacto' => $p['pro_contacto'], 'telefono' => $p['pro_telefono'],
        'correo' => $p['pro_correo'], 'asesor' => $p['pro_asesor'], 'canal' => $p['pro_canal'],
        'empleados' => (int) $p['pro_empleados'], 'valor_estimado' => (int) $p['pro_valorestimado'], 'etapa' => $p['pro_etapa'],
        'ultimo_contacto' => $p['pro_ultimocontacto'] ?? '', 'proxima_accion' => $p['pro_proximaaccion'],
        'proximo_seguimiento' => $p['pro_proximoseguimiento'] ?? '', 'bloqueador' => $p['pro_bloqueador'],
        'motivo_perdida' => $p['pro_motivoperdida'], 'observaciones' => $p['pro_observaciones'],
        'radicacion_mes' => $p['pro_radicacionmes'], 'estado_contrato' => $p['pro_estadocontrato'],
        'modelos' => ['afiliaciones' => (bool) $p['pro_afiliaciones'], 'recobros' => $p['pro_recobros'] !== '' ? $p['pro_recobros'] : null,
            'software' => (bool) $p['pro_software']],
    ], crm_consulta(
        'SELECT p.*, g.gru_codigo FROM prospectos p
           LEFT JOIN gruposempresariales g ON g.idgruposempresariales = p.gruposempresariales_idgruposempresariales
          ORDER BY p.idprospectos DESC'
    ));
}

function crm_leer_actas(): array
{
    $puntos = [];
    foreach (crm_consulta('SELECT * FROM actaspuntos ORDER BY actas_idactas, apu_orden, idactaspuntos') as $p) {
        $reqs = array_values(array_filter(explode(',', (string) $p['apu_requerimientos']), static fn($n) => $n !== ''));
        $puntos[(int) $p['actas_idactas']][] = ['titulo' => $p['apu_titulo'], 'desarrollo' => $p['apu_desarrollo'],
            'requerimientos' => array_map(static fn($n) => 'REQ-' . trim($n), $reqs)];
    }
    $ediciones = [];
    foreach (crm_consulta("SELECT log_fecha, log_infoadicional, log_infoadicional2 FROM log_eventos
                            WHERE log_tabla = 'actas' AND log_tipoaccion = 'Edición' ORDER BY idlog_eventos") as $e) {
        $ediciones[$e['log_infoadicional']][] = ['fecha' => crm_iso($e['log_fecha']), 'autor' => (string) $e['log_infoadicional2']];
    }
    $lineas = static fn(string $t): array => array_values(array_filter(array_map('trim', explode("\n", $t)), static fn($x) => $x !== ''));
    return array_map(static function (array $a) use ($puntos, $ediciones, $lineas): array {
        $id = 'ACT-' . $a['idactas'];
        return [
            'id' => $id,
            'grupo_id' => $a['gru_codigo'],
            'empresa_id' => $a['emp_cod'],
            'asunto' => $a['act_asunto'],
            'fecha' => $a['act_fecha'] ?? '',
            'hora' => $a['act_hora'],
            'lugar' => $a['act_lugar'],
            'proxima_reunion' => $a['act_proximareunion'],
            'asistentes_cliente' => $lineas($a['act_asistentescliente']),
            'asistentes_bm' => $lineas($a['act_asistentesbm']),
            'puntos' => $puntos[(int) $a['idactas']] ?? [],
            'elaboro' => ['nombre' => $a['act_elaboronombre'], 'cargo' => $a['act_elaborocargo'],
                'telefono' => $a['act_elaborotelefono'], 'correo' => $a['act_elaborocorreo']],
            'creado_en' => $a['act_fechacreacion'] !== null ? str_replace(' ', 'T', (string) $a['act_fechacreacion']) : '',
            'ediciones' => $ediciones[$id] ?? [],
        ];
    }, crm_consulta(
        'SELECT a.*, g.gru_codigo, e.emp_cod FROM actas a
           LEFT JOIN gruposempresariales g ON g.idgruposempresariales = a.gruposempresariales_idgruposempresariales
           LEFT JOIN empresas e ON e.idempresas = a.empresas_idempresas
          ORDER BY a.idactas DESC'
    ));
}

function crm_leer_agenda(): array
{
    $asistentes = [];
    foreach (crm_consulta('SELECT eu.eventos_ideventos AS e, u.usu_correo FROM eventosusuarios eu
                             JOIN usuarios u ON u.idusuarios = eu.usuarios_idusuarios ORDER BY eu.ideventosusuarios') as $a) {
        $asistentes[(int) $a['e']][] = $a['usu_correo'];
    }
    return array_map(static fn(array $e): array => [
        'id' => 'EVT-' . $e['ideventos'],
        'tipo' => $e['eve_tipo'],
        'titulo' => $e['eve_titulo'],
        'fecha' => $e['eve_fecha'] ?? '',
        'inicio' => $e['eve_horainicio'] !== null ? substr((string) $e['eve_horainicio'], 0, 5) : '',
        'fin' => $e['eve_horafin'] !== null ? substr((string) $e['eve_horafin'], 0, 5) : '',
        'asistentes' => $asistentes[(int) $e['ideventos']] ?? [],
        'grupo_id' => $e['gru_codigo'],
        'empresa_id' => $e['emp_cod'],
        'lugar' => $e['eve_lugar'],
        'nota' => $e['eve_nota'],
        'creador' => $e['usu_correo'],
        'creador_nombre' => $e['usu_nombre'],
        'creado' => crm_iso_zona($e['eve_fechacreacion']),
        'actualizado' => crm_iso_zona($e['eve_fechaactualizacion']),
    ], crm_consulta(
        'SELECT ev.*, g.gru_codigo, e.emp_cod, u.usu_correo, u.usu_nombre FROM eventos ev
           JOIN usuarios u ON u.idusuarios = ev.usuarios_idusuarios
           LEFT JOIN gruposempresariales g ON g.idgruposempresariales = ev.gruposempresariales_idgruposempresariales
           LEFT JOIN empresas e ON e.idempresas = ev.empresas_idempresas
          ORDER BY ev.eve_fecha, ev.eve_horainicio, ev.ideventos'
    ));
}

// ---------------------------------------------------------------------------
// Escritura
// ---------------------------------------------------------------------------

/**
 * ¿Existe ya ese registro? (para el aviso de «otra persona ya registró…»).
 * Con $bloquear, dentro de la transacción reserva el número: si dos personas crean el mismo a la vez, la segunda espera
 * y luego lo encuentra ocupado (o MySQL la detiene por bloqueo mutuo, que también se informa como conflicto).
 */
function crm_existe(string $tabla, string $campoId, int $id, bool $bloquear = false): bool
{
    return (bool) crm_consulta("SELECT 1 FROM {$tabla} WHERE {$campoId} = ?" . ($bloquear ? ' FOR UPDATE' : ''), [$id]);
}

/** Borra un requerimiento con sus seguimientos y soportes. */
function crm_borrar_requerimiento(int $id): void
{
    crm_ejecutar('DELETE FROM seguimientos WHERE requerimientos_idrequerimientos = ?', [$id]);
    crm_ejecutar('DELETE FROM soportes WHERE requerimientos_idrequerimientos = ?', [$id]);
    crm_ejecutar('DELETE FROM requerimientos WHERE idrequerimientos = ?', [$id]);
}

/**
 * Guarda un requerimiento completo (crea o reemplaza).
 * $coleccion fija el estado cuando se mueve: historial → Cerrado, eliminados → Eliminado.
 */
function crm_guardar_requerimiento(string $coleccion, array $r, array $usuario): void
{
    $id = crm_num((string) $r['id'], 'REQ');
    $estado = match ($coleccion) {
        'historial'  => 'Cerrado',
        'eliminados' => 'Eliminado',
        default      => crm_txt($r['estado'] ?? 'Registrado', 45) ?: 'Registrado',
    };
    $empresa = crm_id_empresa($r['empresa_id'] ?? null);
    $grupo = $empresa !== null
        ? (int) crm_consulta('SELECT gruposempresariales_idgruposempresariales AS g FROM empresas WHERE idempresas = ?', [$empresa])[0]['g']
        : crm_id_grupo($r['grupo_id'] ?? null);
    [$r1, $r2, $r3] = crm_ids_responsables($r['responsable'] ?? '');
    $acta = null;
    if (is_string($r['acta_id'] ?? null) && $r['acta_id'] !== '') {
        $n = crm_num($r['acta_id'], 'ACT');
        $acta = crm_existe('actas', 'idactas', $n) ? $n : null;
    }
    $seg = array_values(array_filter((array) ($r['seguimiento'] ?? []), 'is_array'));
    $ev = is_array($r['evidencia_cierre'] ?? null) ? $r['evidencia_cierre'] : [];
    $previo = crm_consulta('SELECT req_fechacreacion, usuarios_idusuarios FROM requerimientos WHERE idrequerimientos = ?', [$id])[0] ?? null;
    // Al pasar al historial el navegador no reenvía la fecha de creación: se conserva la que ya estaba.
    $creado = crm_fecha_hora($r['creado_en'] ?? null) ?? ($previo['req_fechacreacion'] ?? null);
    $cargo = $previo['usuarios_idusuarios'] ?? crm_id_autor($seg[0]['autor'] ?? '') ?? $usuario['id'];

    crm_ejecutar('DELETE FROM seguimientos WHERE requerimientos_idrequerimientos = ?', [$id]);
    crm_ejecutar('DELETE FROM soportes WHERE requerimientos_idrequerimientos = ?', [$id]);
    $campos = [
        'gruposempresariales_idgruposempresariales' => $grupo,
        'empresas_idempresas' => $empresa,
        'responsables_idresponsables' => $r1, 'req_idresponsable2' => $r2, 'req_idresponsable3' => $r3,
        'usuarios_idusuarios' => $cargo,
        'actas_idactas' => $acta,
        'req_caso' => crm_txt($r['titulo'] ?? '', 500),
        'req_descripcion' => crm_txt($r['descripcion'] ?? '', 5000),
        'req_linea' => crm_txt($r['tipo'] ?? '', 45),
        'req_estado' => $estado,
        'req_estadoprevio' => $coleccion === 'eliminados' ? crm_txt($r['estado_previo'] ?? '', 45) : '',
        'req_prioridad' => crm_txt($r['prioridad'] ?? '', 45),
        'req_fecha' => crm_fecha($r['fecha_solicitud'] ?? null),
        'req_fechalimite' => crm_fecha($r['fecha_limite'] ?? null),
        'req_notafecha' => crm_txt($r['nota_fecha'] ?? '', 200),
        'req_canalentrada' => crm_txt($r['canal_entrada'] ?? '', 45),
        'req_tiposolicitud' => crm_txt($r['tipo_solicitud'] ?? '', 100),
        'req_fechacarga' => crm_fecha($r['fecha_carga'] ?? null),
        'req_fechacreacion' => $creado,
        'req_fechacierre' => crm_fecha($r['fecha_cierre'] ?? null) ?? crm_fecha($ev['fecha'] ?? null),
        'req_notacierre' => crm_txt($ev['nota'] ?? '', 1000),
        'req_archivocierre' => crm_txt($ev['archivo'] ?? '', 200),
        'req_autorcierre' => crm_txt($ev['autor'] ?? '', 100),
    ];
    $cols = implode(', ', array_keys($campos));
    $marcas = implode(', ', array_fill(0, count($campos), '?'));
    $actualizar = implode(', ', array_map(static fn($c) => "$c = VALUES($c)", array_keys($campos)));
    crm_ejecutar("INSERT INTO requerimientos (idrequerimientos, $cols) VALUES (?, $marcas) ON DUPLICATE KEY UPDATE $actualizar",
        [$id, ...array_values($campos)]);

    $ins = crm_bd()->prepare('INSERT INTO seguimientos (requerimientos_idrequerimientos, usuarios_idusuarios, seg_autor, seg_fecha, seg_tipo, seg_texto,
        seg_visiblecliente, seg_nivel, seg_motivo, seg_hecho, seg_impacto, seg_necesita) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    foreach ($seg as $s) {
        $ins->execute([$id, crm_id_autor($s['autor'] ?? ''), crm_txt($s['autor'] ?? '', 100), crm_fecha_hora($s['fecha'] ?? null), 'Seguimiento',
            crm_txt($s['texto'] ?? '', 5000), !empty($s['visible_cliente']) ? 1 : 0, '', '', '', '', '']);
    }
    foreach ((array) ($r['escalamientos'] ?? []) as $e) {
        if (!is_array($e)) {
            continue;
        }
        $ins->execute([$id, crm_id_autor($e['autor'] ?? ''), crm_txt($e['autor'] ?? '', 100), crm_fecha_hora($e['fecha'] ?? null), 'Escalamiento', '', 0,
            crm_txt($e['nivel'] ?? '', 45), crm_txt($e['motivo'] ?? '', 200), crm_txt($e['hecho'] ?? '', 2000),
            crm_txt($e['impacto'] ?? '', 2000), crm_txt($e['necesita'] ?? '', 2000)]);
    }
    if ($coleccion === 'eliminados' && is_array($r['eliminacion'] ?? null)) {
        $el = $r['eliminacion'];
        $ins->execute([$id, crm_ids('usuarios')[$el['usuario'] ?? ''] ?? null, crm_txt($el['autor'] ?? '', 100), crm_fecha_hora($el['fecha'] ?? null),
            'Eliminación', crm_txt($el['detalle'] ?? '', 5000), 0, '', crm_txt($el['motivo'] ?? '', 200), '', '', '']);
    }
    $archivos = array_values(array_unique(array_filter(array_map(
        static fn($a) => crm_txt($a, 200),
        (array) ($r['adjuntos'] ?? $r['documentos'] ?? [])
    ), static fn($a) => $a !== '')));
    $insSop = crm_bd()->prepare('INSERT INTO soportes (requerimientos_idrequerimientos, sop_nombre) VALUES (?, ?)');
    foreach ($archivos as $a) {
        $insSop->execute([$id, $a]);
    }
}

function crm_guardar_prospecto(array $p): void
{
    $id = crm_num((string) $p['id'], 'PRO');
    $m = is_array($p['modelos'] ?? null) ? $p['modelos'] : [];
    $campos = [
        'gruposempresariales_idgruposempresariales' => crm_id_grupo($p['grupo_id'] ?? null),
        'pro_empresa' => crm_txt($p['empresa'] ?? '', 200), 'pro_nit' => crm_txt($p['nit'] ?? '', 100),
        'pro_contacto' => crm_txt($p['contacto'] ?? '', 100), 'pro_telefono' => crm_txt($p['telefono'] ?? '', 100),
        'pro_correo' => crm_txt($p['correo'] ?? '', 100), 'pro_asesor' => crm_txt($p['asesor'] ?? '', 100),
        'pro_canal' => crm_txt($p['canal'] ?? '', 45),
        'pro_empleados' => max(0, min(2147483647, (int) ($p['empleados'] ?? 0))),
        'pro_valorestimado' => max(0, (int) ($p['valor_estimado'] ?? 0)),
        'pro_etapa' => crm_txt($p['etapa'] ?? '', 45),
        'pro_ultimocontacto' => crm_fecha($p['ultimo_contacto'] ?? null),
        'pro_proximaaccion' => crm_txt($p['proxima_accion'] ?? '', 300),
        'pro_proximoseguimiento' => crm_fecha($p['proximo_seguimiento'] ?? null),
        'pro_bloqueador' => crm_txt($p['bloqueador'] ?? '', 500),
        'pro_motivoperdida' => crm_txt($p['motivo_perdida'] ?? '', 500),
        'pro_observaciones' => crm_txt($p['observaciones'] ?? '', 3000),
        'pro_radicacionmes' => crm_txt($p['radicacion_mes'] ?? '', 60),
        'pro_estadocontrato' => crm_txt($p['estado_contrato'] ?? '', 45),
        'pro_afiliaciones' => !empty($m['afiliaciones']) ? 1 : 0,
        'pro_recobros' => crm_txt($m['recobros'] ?? '', 20),
        'pro_software' => !empty($m['software']) ? 1 : 0,
    ];
    $cols = implode(', ', array_keys($campos));
    $marcas = implode(', ', array_fill(0, count($campos), '?'));
    $actualizar = implode(', ', array_map(static fn($c) => "$c = VALUES($c)", array_keys($campos)));
    crm_ejecutar("INSERT INTO prospectos (idprospectos, $cols) VALUES (?, $marcas) ON DUPLICATE KEY UPDATE $actualizar", [$id, ...array_values($campos)]);
}

function crm_guardar_acta(array $a, array $usuario): void
{
    $id = crm_num((string) $a['id'], 'ACT');
    $grupo = crm_id_grupo($a['grupo_id'] ?? null);
    if ($grupo === null) {
        throw new CrmErrorUsuario('El acta debe tener un cliente (grupo empresarial).', 400);
    }
    $e = is_array($a['elaboro'] ?? null) ? $a['elaboro'] : [];
    $previo = crm_consulta('SELECT usuarios_idusuarios, act_fechacreacion FROM actas WHERE idactas = ?', [$id])[0] ?? null;
    $campos = [
        'gruposempresariales_idgruposempresariales' => $grupo,
        'empresas_idempresas' => crm_id_empresa($a['empresa_id'] ?? null),
        'usuarios_idusuarios' => $previo['usuarios_idusuarios'] ?? (crm_id_autor($e['nombre'] ?? '') ?? $usuario['id']),
        'act_asunto' => crm_txt($a['asunto'] ?? '', 300),
        'act_fecha' => crm_fecha($a['fecha'] ?? null),
        'act_hora' => crm_txt($a['hora'] ?? '', 10),
        'act_lugar' => crm_txt($a['lugar'] ?? '', 200),
        'act_proximareunion' => crm_txt($a['proxima_reunion'] ?? '', 100),
        'act_asistentescliente' => crm_txt(implode("\n", array_filter((array) ($a['asistentes_cliente'] ?? []), 'is_string')), 3000),
        'act_asistentesbm' => crm_txt(implode("\n", array_filter((array) ($a['asistentes_bm'] ?? []), 'is_string')), 3000),
        'act_elaboronombre' => crm_txt($e['nombre'] ?? '', 100),
        'act_elaborocargo' => crm_txt($e['cargo'] ?? '', 100),
        'act_elaborotelefono' => crm_txt($e['telefono'] ?? '', 100),
        'act_elaborocorreo' => crm_txt($e['correo'] ?? '', 100),
        'act_fechacreacion' => crm_fecha_hora($a['creado_en'] ?? null) ?? ($previo['act_fechacreacion'] ?? date('Y-m-d H:i:s')),
    ];
    $cols = implode(', ', array_keys($campos));
    $marcas = implode(', ', array_fill(0, count($campos), '?'));
    $actualizar = implode(', ', array_map(static fn($c) => "$c = VALUES($c)", array_keys($campos)));
    crm_ejecutar("INSERT INTO actas (idactas, $cols) VALUES (?, $marcas) ON DUPLICATE KEY UPDATE $actualizar", [$id, ...array_values($campos)]);

    crm_ejecutar('DELETE FROM actaspuntos WHERE actas_idactas = ?', [$id]);
    $insP = crm_bd()->prepare('INSERT INTO actaspuntos (actas_idactas, apu_orden, apu_titulo, apu_desarrollo, apu_requerimientos) VALUES (?, ?, ?, ?, ?)');
    foreach (array_values(array_filter((array) ($a['puntos'] ?? []), 'is_array')) as $i => $p) {
        $reqs = [];
        foreach ((array) ($p['requerimientos'] ?? []) as $rq) {
            if (is_string($rq) && preg_match('/^REQ-(\d{1,7})$/', $rq, $m)) {
                $reqs[] = $m[1];
            }
        }
        $insP->execute([$id, $i + 1, crm_txt($p['titulo'] ?? '', 500), crm_txt($p['desarrollo'] ?? '', 5000), mb_substr(implode(',', $reqs), 0, 1000)]);
    }

    // Ediciones: bitácora en log_eventos (se agregan solo las nuevas).
    $previas = (int) crm_consulta("SELECT COUNT(*) AS n FROM log_eventos WHERE log_tabla = 'actas' AND log_tipoaccion = 'Edición' AND log_infoadicional = ?",
        ['ACT-' . $id])[0]['n'];
    $ediciones = array_values(array_filter((array) ($a['ediciones'] ?? []), 'is_array'));
    $insL = crm_bd()->prepare("INSERT INTO log_eventos (log_fecha, log_tipoaccion, log_tabla, log_idusuario, log_infoadicional, log_infoadicional2)
        VALUES (?, 'Edición', 'actas', ?, ?, ?)");
    foreach (array_slice($ediciones, $previas) as $ed) {
        $insL->execute([crm_fecha_hora($ed['fecha'] ?? null) ?? date('Y-m-d H:i:s'), crm_id_autor($ed['autor'] ?? '') ?? $usuario['id'],
            'ACT-' . $id, crm_txt($ed['autor'] ?? '', 1000)]);
    }
}

function crm_borrar_acta(int $id): void
{
    crm_ejecutar('UPDATE requerimientos SET actas_idactas = NULL WHERE actas_idactas = ?', [$id]);
    crm_ejecutar('DELETE FROM actaspuntos WHERE actas_idactas = ?', [$id]);
    crm_ejecutar("DELETE FROM log_eventos WHERE log_tabla = 'actas' AND log_infoadicional = ?", ['ACT-' . $id]);
    crm_ejecutar('DELETE FROM actas WHERE idactas = ?', [$id]);
}

/** Evento ya validado por crm_agenda_validar(); el creador y las fechas los fija el servidor. */
function crm_guardar_evento(array $ev, array $usuario): void
{
    $id = crm_num($ev['id'], 'EVT');
    $previo = crm_consulta('SELECT usuarios_idusuarios, eve_fechacreacion FROM eventos WHERE ideventos = ?', [$id])[0] ?? null;
    $ahora = date('Y-m-d H:i:s');
    $campos = [
        'usuarios_idusuarios' => $previo['usuarios_idusuarios'] ?? $usuario['id'],
        'gruposempresariales_idgruposempresariales' => crm_id_grupo($ev['grupo_id']),
        'empresas_idempresas' => crm_id_empresa($ev['empresa_id']),
        'eve_tipo' => $ev['tipo'], 'eve_titulo' => $ev['titulo'], 'eve_fecha' => $ev['fecha'],
        'eve_horainicio' => $ev['inicio'] . ':00', 'eve_horafin' => $ev['fin'] . ':00',
        'eve_lugar' => $ev['lugar'], 'eve_nota' => $ev['nota'],
        'eve_fechacreacion' => $previo['eve_fechacreacion'] ?? $ahora, 'eve_fechaactualizacion' => $ahora,
    ];
    $cols = implode(', ', array_keys($campos));
    $marcas = implode(', ', array_fill(0, count($campos), '?'));
    $actualizar = implode(', ', array_map(static fn($c) => "$c = VALUES($c)", array_keys($campos)));
    crm_ejecutar("INSERT INTO eventos (ideventos, $cols) VALUES (?, $marcas) ON DUPLICATE KEY UPDATE $actualizar", [$id, ...array_values($campos)]);
    crm_ejecutar('DELETE FROM eventosusuarios WHERE eventos_ideventos = ?', [$id]);
    $ins = crm_bd()->prepare('INSERT INTO eventosusuarios (eventos_ideventos, usuarios_idusuarios) VALUES (?, ?)');
    foreach ($ev['asistentes'] as $correo) {
        $ins->execute([$id, crm_ids('usuarios')[$correo]]);
    }
}

function crm_borrar_evento(int $id): void
{
    crm_ejecutar('DELETE FROM eventosusuarios WHERE eventos_ideventos = ?', [$id]);
    crm_ejecutar('DELETE FROM eventos WHERE ideventos = ?', [$id]);
}
