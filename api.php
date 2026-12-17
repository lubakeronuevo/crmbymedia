<?php

/**
 * CRM de clientes — API de datos (base de datos MySQL cmrbd).
 *
 * GET  api.php                 → catálogos + requerimientos, historial, eliminados, prospectos, actas y agenda.
 * GET  api.php?recurso=sesion  → mantiene viva la sesión y entrega el token vigente.
 * POST api.php                 → guarda cambios: {"operaciones": [{"op": "guardar"|"eliminar", "coleccion", ...}]}.
 *
 * El formato de entrada y salida es el mismo de la versión con crm.json: el navegador no cambia.
 */

declare(strict_types=1);

require __DIR__ . '/auth.php';
require __DIR__ . '/catalogos.php';
require __DIR__ . '/datos.php';

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');
header('Cache-Control: no-store');

/** Colecciones que se pueden guardar y el formato de su ID. */
const CRM_COLECCIONES = [
    'pendientes' => '/^REQ-\d{1,7}$/',
    'historial'  => '/^REQ-\d{1,7}$/',
    // Requerimientos eliminados: no se borran, quedan con el motivo y quién lo hizo (trazabilidad).
    'eliminados' => '/^REQ-\d{1,7}$/',
    'prospectos' => '/^PRO-\d{1,7}$/',
    'actas'      => '/^ACT-\d{1,7}$/',
    'agenda'     => '/^EVT-\d{1,7}$/',
];

final class CrmErrorUsuario extends RuntimeException
{
}

function crm_responder(int $codigo, array $cuerpo): never
{
    http_response_code($codigo);
    echo json_encode($cuerpo, JSON_UNESCAPED_UNICODE);
    exit;
}

$usuario = crm_usuario();
if (!$usuario) {
    crm_responder(401, ['ok' => false, 'error' => 'La sesión expiró. Ingresa de nuevo.']);
}
$esPost = $_SERVER['REQUEST_METHOD'] === 'POST';
if ($esPost && !crm_csrf_valido($_SERVER['HTTP_X_CSRF_TOKEN'] ?? null)) {
    crm_responder(403, ['ok' => false, 'error' => 'La página expiró. Recárgala e intenta de nuevo.']);
}
$csrf = crm_token_csrf();
// La sesión ya se validó: se libera para no bloquear otras peticiones.
session_write_close();

try {
    if ($esPost) {
        $entrada = json_decode((string) file_get_contents('php://input', false, null, 0, 4_000_000), true);
        crm_guardar_operaciones(is_array($entrada) ? ($entrada['operaciones'] ?? null) : null, $usuario);
        crm_responder(200, ['ok' => true]);
    }

    // Consulta liviana: mantiene viva la sesión mientras alguien trabaja y entrega el token vigente
    // (tras volver a iniciar sesión en otra pestaña, el token cambia).
    if (($_GET['recurso'] ?? '') === 'sesion') {
        crm_responder(200, ['ok' => true, 'csrf' => $csrf]);
    }

    $ahora = new DateTimeImmutable('now');
    $datos = crm_datos_leer();
    // Los responsables y asesores que aparecen en los datos también quedan disponibles para elegir.
    $usuarios = [
        'responsables' => crm_lista_unica(array_merge(
            dcl_responsables(),
            array_column($datos['pendientes'], 'responsable'),
            array_column($datos['historial'], 'responsable'),
        )),
        'asesores' => crm_lista_unica(array_merge(
            array_column($datos['prospectos'], 'asesor'),
            [$usuario['nombre']],
        )),
    ];

    crm_responder(200, ['ok' => true, 'data' => [
        'hoy'        => $ahora->format('Y-m-d'),
        'ahora'      => $ahora->format('Y-m-d\TH:i:s'),
        'usuarios'   => $usuarios,
        'grupos'     => dcl_grupos(),
        'empresas'   => dcl_empresas(),
        'pendientes' => $datos['pendientes'],
        'historial'  => $datos['historial'],
        'eliminados' => $datos['eliminados'],
        'prospectos' => $datos['prospectos'],
        'actas'      => $datos['actas'],
        'agenda'     => $datos['agenda'],
        // Personas con acceso al CRM (para la agenda): solo correo y nombre, nunca la clave.
        'cuentas'    => crm_cuentas(),
        'yo'         => ['usuario' => $usuario['usuario'], 'nombre' => $usuario['nombre'], 'admin' => crm_es_admin($usuario)],
        'portafolio' => dcl_portafolio(),
        'abc'        => dcl_clasificacion_abc(),
        'fichas'     => dcl_fichas(),
        'canales'    => dcl_canales(),
        // Listas de los desplegables y parámetros (estados, prioridades, motivos, meta, datos del acta…).
        'listas'     => dcl_listas(),
    ]]);
} catch (CrmErrorUsuario $e) {
    if (crm_bd_conectada() && crm_bd()->inTransaction()) {
        crm_bd()->rollBack();
    }
    crm_responder($e->getCode() ?: 400, ['ok' => false, 'error' => $e->getMessage()]);
} catch (PDOException $e) {
    if (crm_bd_conectada() && crm_bd()->inTransaction()) {
        crm_bd()->rollBack();
    }
    // Bloqueo mutuo (40001) o número repetido (23000): dos personas guardaron lo mismo a la vez.
    if ($esPost && in_array($e->getCode(), ['40001', '23000'], true)) {
        crm_responder(409, ['ok' => false, 'error' => 'Otra persona guardó cambios al mismo tiempo. Recarga la página para ver los últimos cambios y vuelve a intentarlo.']);
    }
    error_log('[crm api] ' . $e->getMessage());
    crm_responder(500, ['ok' => false, 'error' => $esPost ? 'No fue posible guardar los cambios.' : 'No fue posible cargar la información.']);
} catch (Throwable $e) {
    if (crm_bd_conectada() && crm_bd()->inTransaction()) {
        crm_bd()->rollBack();
    }
    error_log('[crm api] ' . $e->getMessage());
    crm_responder(500, ['ok' => false, 'error' => $esPost ? 'No fue posible guardar los cambios.' : 'No fue posible cargar la información.']);
}

/** Valores de texto no vacíos, sin repetir y en orden alfabético. */
function crm_lista_unica(array $valores): array
{
    $valores = array_values(array_unique(array_filter(array_map(
        static fn($v) => is_string($v) ? trim($v) : '',
        $valores
    ), static fn(string $v): bool => $v !== '')));
    sort($valores, SORT_NATURAL | SORT_FLAG_CASE);
    return $valores;
}

function crm_es_admin(array $usuario): bool
{
    return !empty($usuario['admin']);
}

/**
 * Aplica las operaciones enviadas por el navegador, todas o ninguna (una transacción).
 * - guardar:  crea o reemplaza un registro (con "nuevo": true falla si el ID ya existe).
 * - eliminar: quita un registro. En requerimientos, sacarlo de una lista y guardarlo en otra en el mismo envío
 *   (en cualquier orden) es moverlo, p. ej. de pendientes a historial: solo se borra si no se guardó.
 */
function crm_guardar_operaciones(mixed $ops, array $usuario): void
{
    if (!is_array($ops) || !$ops || count($ops) > 1000) {
        throw new CrmErrorUsuario('No hay cambios válidos para guardar.', 400);
    }
    $bd = crm_bd();
    $bd->beginTransaction();
    $porBorrar = [];
    $guardados = [];
    foreach ($ops as $op) {
        $coleccion = is_array($op) ? ($op['coleccion'] ?? '') : '';
        $tipo = is_array($op) ? ($op['op'] ?? '') : '';
        if (!is_string($coleccion) || !isset(CRM_COLECCIONES[$coleccion]) || !in_array($tipo, ['guardar', 'eliminar'], true)) {
            throw new CrmErrorUsuario('Operación no válida.', 400);
        }
        if ($coleccion === 'agenda') {
            crm_agenda_aplicar($tipo, $op, $usuario);
            continue;
        }
        // Sacar un requerimiento de «eliminados» es restaurarlo: solo un administrador.
        if ($coleccion === 'eliminados' && $tipo === 'eliminar' && !crm_es_admin($usuario)) {
            throw new CrmErrorUsuario('Solo un administrador puede restaurar un requerimiento eliminado.', 403);
        }
        $esReq = in_array($coleccion, ['pendientes', 'historial', 'eliminados'], true);

        if ($tipo === 'eliminar') {
            $id = $op['id'] ?? '';
            if (!is_string($id) || !preg_match(CRM_COLECCIONES[$coleccion], $id)) {
                throw new CrmErrorUsuario('Registro no válido.', 400);
            }
            if ($esReq) {
                // Si en este mismo envío ya se guardó en otra lista (p. ej. eliminados), es un movimiento: no se borra.
                if (!isset($guardados[$id])) {
                    $porBorrar[$id] = true;
                }
            } elseif ($coleccion === 'prospectos') {
                crm_ejecutar('DELETE FROM prospectos WHERE idprospectos = ?', [crm_num($id, 'PRO')]);
            } else {
                crm_borrar_acta(crm_num($id, 'ACT'));
            }
            continue;
        }

        $registro = $op['registro'] ?? null;
        if (!is_array($registro) || !is_string($registro['id'] ?? null) || !preg_match(CRM_COLECCIONES[$coleccion], $registro['id'])) {
            throw new CrmErrorUsuario('Registro no válido.', 400);
        }
        $registro = crm_limpiar($registro);
        $id = $registro['id'];
        [$tabla, $campoId, $prefijo] = match (true) {
            $esReq                      => ['requerimientos', 'idrequerimientos', 'REQ'],
            $coleccion === 'prospectos' => ['prospectos', 'idprospectos', 'PRO'],
            default                     => ['actas', 'idactas', 'ACT'],
        };
        // Requerimientos abiertos, cerrados y eliminados comparten la numeración REQ- (una sola tabla).
        if (!empty($op['nuevo']) && crm_existe($tabla, $campoId, crm_num($id, $prefijo), true)) {
            throw new CrmErrorUsuario("Otra persona ya registró {$id}. Recarga la página para ver los últimos cambios y vuelve a intentarlo.", 409);
        }

        if ($coleccion === 'eliminados') {
            // Quién y cuándo lo fija el servidor con la sesión; el motivo es obligatorio.
            $e = is_array($registro['eliminacion'] ?? null) ? $registro['eliminacion'] : [];
            $motivo = trim((string) ($e['motivo'] ?? ''));
            $detalle = trim((string) ($e['detalle'] ?? ''));
            if ($motivo === '' || mb_strlen($detalle) < 5) {
                throw new CrmErrorUsuario('Indica el motivo por el que se elimina el requerimiento.', 400);
            }
            $previa = crm_consulta(
                "SELECT s.seg_fecha, s.seg_autor, s.seg_motivo, s.seg_texto, u.usu_correo
                   FROM requerimientos q JOIN seguimientos s ON s.requerimientos_idrequerimientos = q.idrequerimientos AND s.seg_tipo = 'Eliminación'
                   LEFT JOIN usuarios u ON u.idusuarios = s.usuarios_idusuarios
                  WHERE q.idrequerimientos = ? AND q.req_estado = 'Eliminado' ORDER BY s.idseguimientos DESC LIMIT 1",
                [crm_num($id, 'REQ')]
            )[0] ?? null;
            $registro['eliminacion'] = $previa !== null
                ? ['fecha' => $previa['seg_fecha'], 'usuario' => (string) $previa['usu_correo'], 'autor' => $previa['seg_autor'],
                    'motivo' => $previa['seg_motivo'], 'detalle' => $previa['seg_texto']]
                : ['fecha' => date('c'), 'usuario' => $usuario['usuario'], 'autor' => $usuario['nombre'],
                    'motivo' => mb_substr($motivo, 0, 80), 'detalle' => mb_substr($detalle, 0, 1000)];
            $registro['estado'] = 'Eliminado';
        }

        match (true) {
            $esReq                      => crm_guardar_requerimiento($coleccion, $registro, $usuario),
            $coleccion === 'prospectos' => crm_guardar_prospecto($registro),
            default                     => crm_guardar_acta($registro, $usuario),
        };
        if ($esReq) {
            unset($porBorrar[$id]);
            $guardados[$id] = true;
        }
    }
    foreach (array_keys($porBorrar) as $id) {
        crm_borrar_requerimiento(crm_num($id, 'REQ'));
    }
    $bd->commit();
}

// ---------------------------------------------------------------------------
// Agenda: eventos compartidos. Todos los ven; solo quien lo creó o un administrador lo cambia.
// El creador lo fija el servidor con la sesión, no el navegador.
// ---------------------------------------------------------------------------

function crm_agenda_aplicar(string $tipo, array $op, array $usuario): void
{
    if ($tipo === 'guardar' && !is_array($op['registro'] ?? null)) {
        throw new CrmErrorUsuario('Evento no válido.', 400);
    }
    $id = $tipo === 'eliminar' ? ($op['id'] ?? '') : ($op['registro']['id'] ?? '');
    if (!is_string($id) || !preg_match(CRM_COLECCIONES['agenda'], $id)) {
        throw new CrmErrorUsuario('Evento no válido.', 400);
    }
    $n = crm_num($id, 'EVT');
    $actual = crm_consulta('SELECT usuarios_idusuarios FROM eventos WHERE ideventos = ? FOR UPDATE', [$n])[0] ?? null;
    if ($actual !== null && (int) $actual['usuarios_idusuarios'] !== $usuario['id'] && !crm_es_admin($usuario)) {
        throw new CrmErrorUsuario('Solo quien creó el evento o un administrador puede cambiarlo.', 403);
    }
    if ($tipo === 'eliminar') {
        crm_borrar_evento($n);
        return;
    }
    if (!empty($op['nuevo']) && $actual !== null) {
        throw new CrmErrorUsuario("Otra persona ya registró {$id}. Recarga la página y vuelve a intentarlo.", 409);
    }
    crm_guardar_evento(crm_agenda_validar(crm_limpiar($op['registro'])), $usuario);
}

/** Deja solo los campos del evento y verifica fecha, horas, tipo y asistentes. */
function crm_agenda_validar(array $r): array
{
    $texto = static fn(string $campo, int $max): string => trim(mb_substr((string) ($r[$campo] ?? ''), 0, $max));
    $hora = '/^([01]\d|2[0-3]):[0-5]\d$/';
    $fecha = (string) ($r['fecha'] ?? '');
    $f = DateTimeImmutable::createFromFormat('!Y-m-d', $fecha);
    $evento = [
        'id'         => (string) $r['id'],
        'tipo'       => (string) ($r['tipo'] ?? ''),
        'titulo'     => $texto('titulo', 120),
        'fecha'      => $fecha,
        'inicio'     => (string) ($r['inicio'] ?? ''),
        'fin'        => (string) ($r['fin'] ?? ''),
        'asistentes' => [],
        'grupo_id'   => is_string($r['grupo_id'] ?? null) && $r['grupo_id'] !== '' ? $r['grupo_id'] : null,
        'empresa_id' => is_string($r['empresa_id'] ?? null) && $r['empresa_id'] !== '' ? $r['empresa_id'] : null,
        'lugar'      => $texto('lugar', 300),
        'nota'       => $texto('nota', 2000),
    ];
    if (!in_array($evento['tipo'], dcl_lista('Tipo evento'), true) || $evento['titulo'] === ''
        || !$f || $f->format('Y-m-d') !== $fecha
        || !preg_match($hora, $evento['inicio']) || !preg_match($hora, $evento['fin']) || $evento['fin'] <= $evento['inicio']) {
        throw new CrmErrorUsuario('Revisa el tipo, el título, la fecha y las horas del evento.', 400);
    }
    $validos = array_column(crm_cuentas(), 'usuario');
    foreach ((array) ($r['asistentes'] ?? []) as $a) {
        if (is_string($a) && in_array($a, $validos, true) && !in_array($a, $evento['asistentes'], true)) {
            $evento['asistentes'][] = $a;
        }
    }
    if (!$evento['asistentes']) {
        throw new CrmErrorUsuario('El evento debe tener al menos un asistente.', 400);
    }
    return $evento;
}

/** Deja solo estructuras simples: claves en minúscula, textos acotados y profundidad limitada. */
function crm_limpiar(mixed $valor, int $nivel = 0): mixed
{
    if (is_array($valor)) {
        if ($nivel > 5 || count($valor) > 2000) {
            throw new CrmErrorUsuario('Registro demasiado grande.', 400);
        }
        $limpio = [];
        foreach ($valor as $k => $v) {
            if (is_int($k) || preg_match('/^[a-z_]{1,40}$/', $k)) {
                $limpio[$k] = crm_limpiar($v, $nivel + 1);
            }
        }
        return array_is_list($valor) ? array_values($limpio) : $limpio;
    }
    if (is_string($valor)) {
        $valor = preg_replace('/[^\P{C}\n\t]/u', '', $valor) ?? '';
        return mb_substr($valor, 0, 20000);
    }
    return is_int($valor) || is_float($valor) || is_bool($valor) || $valor === null ? $valor : null;
}
