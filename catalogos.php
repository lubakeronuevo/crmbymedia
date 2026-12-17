<?php

/**
 * CRM de clientes — catálogos leídos de la base (solo lectura).
 * Devuelven exactamente la misma forma de datos que usaba la versión con JSON, para que el navegador no cambie.
 */

declare(strict_types=1);

if (!defined('CRM')) {
    http_response_code(404);
    exit;
}

/** Grupos empresariales: [{id, nombre, segmento, observacion}]. */
function dcl_grupos(): array
{
    return array_map(static fn(array $f): array => [
        'id' => $f['gru_codigo'], 'nombre' => $f['gru_nombre'], 'segmento' => $f['gru_segmento'], 'observacion' => $f['gru_observacion'],
    ], crm_consulta('SELECT gru_codigo, gru_nombre, gru_segmento, gru_observacion FROM gruposempresariales ORDER BY gru_codigo'));
}

/**
 * Empresas con su estado y los servicios que tienen contratados:
 * [{id, nombre, nit, dv, telefono, correo, direccion, grupo_id, activa, servicios}].
 * servicios = {afiliaciones: [subsistemas], recaudo, transaccional} para las activas; null para las demás.
 */
function dcl_empresas(): array
{
    $servicios = [];
    foreach (crm_consulta(
        'SELECT e.emp_cod, l.lin_tipo, eln.eln_subsistema
           FROM empresaslineasnegocio eln
           JOIN empresas e ON e.idempresas = eln.empresas_idempresas
           JOIN lineasnegocio l ON l.idlineasnegocio = eln.lineasnegocio_idlineasnegocio
          ORDER BY eln.idempresaslineasnegocio'
    ) as $f) {
        $s = &$servicios[$f['emp_cod']];
        $s ??= ['afiliaciones' => [], 'recaudo' => false, 'transaccional' => false];
        if ($f['lin_tipo'] === 'Afiliaciones' && $f['eln_subsistema'] !== '') {
            $s['afiliaciones'][] = $f['eln_subsistema'];
        } elseif (str_ends_with($f['lin_tipo'], 'Recaudo')) {
            $s['recaudo'] = true;
        } elseif (str_ends_with($f['lin_tipo'], 'Transaccional')) {
            $s['transaccional'] = true;
        }
        unset($s);
    }
    $filas = crm_consulta(
        'SELECT e.emp_cod, e.emp_nombre, e.emp_nit, e.emp_dv, e.emp_telefono, e.emp_correo, e.emp_direccion, g.gru_codigo, ec.est_nombre
           FROM empresas e
           JOIN gruposempresariales g ON g.idgruposempresariales = e.gruposempresariales_idgruposempresariales
           JOIN estadoclientes ec ON ec.idestadoclientes = e.estadoclientes_idestadoclientes
          ORDER BY e.emp_cod'
    );
    return array_map(static function (array $f) use ($servicios): array {
        $activa = $f['est_nombre'] === 'Activo';
        return [
            'id' => $f['emp_cod'], 'nombre' => $f['emp_nombre'], 'nit' => $f['emp_nit'],
            'dv' => $f['emp_nit'] !== '' ? (int) $f['emp_dv'] : null,
            'telefono' => $f['emp_telefono'], 'correo' => $f['emp_correo'], 'direccion' => $f['emp_direccion'],
            'grupo_id' => $f['gru_codigo'], 'activa' => $activa,
            'servicios' => $activa ? ($servicios[$f['emp_cod']] ?? ['afiliaciones' => [], 'recaudo' => false, 'transaccional' => false]) : null,
        ];
    }, $filas);
}

/** Tarifas por empresa y línea: [{id: SRV-n, empresa_id, linea, modelo, tarifa, factura_a, estado, renovacion, kam}]. */
function dcl_portafolio(): array
{
    return array_map(static fn(array $f): array => [
        'id' => 'SRV-' . (300 + (int) $f['idtarifas']), 'empresa_id' => $f['emp_cod'], 'linea' => $f['lin_tipo'],
        'modelo' => $f['tar_modelo'], 'tarifa' => $f['tar_tarifa'], 'factura_a' => $f['tar_facturaa'] !== '' ? $f['tar_facturaa'] : null,
        'estado' => $f['tar_estado'], 'renovacion' => $f['tar_renovacion'], 'kam' => $f['tar_kam'],
    ], crm_consulta(
        'SELECT t.idtarifas, e.emp_cod, l.lin_tipo, t.tar_modelo, t.tar_tarifa, t.tar_facturaa, t.tar_estado, t.tar_renovacion, t.tar_kam
           FROM tarifas t
           JOIN empresas e ON e.idempresas = t.empresas_idempresas
           JOIN lineasnegocio l ON l.idlineasnegocio = t.lineasnegocio_idlineasnegocio
          ORDER BY t.idtarifas'
    ));
}

/** Clasificación ABC por grupo: {G01: {incapacidades: {tipo, linea}, afiliaciones: {tipo, subsistemas}}}. */
function dcl_clasificacion_abc(): array
{
    $abc = [];
    foreach (crm_consulta(
        "SELECT gru_codigo, gru_abcincapacidades, gru_abclineaincapacidades, gru_abcafiliaciones, gru_abcsubsistemas
           FROM gruposempresariales
          WHERE gru_abcincapacidades <> '' OR gru_abcafiliaciones <> ''
          ORDER BY gru_codigo"
    ) as $f) {
        $g = [];
        if ($f['gru_abcincapacidades'] !== '') {
            $g['incapacidades'] = ['tipo' => $f['gru_abcincapacidades'], 'linea' => $f['gru_abclineaincapacidades']];
        }
        if ($f['gru_abcafiliaciones'] !== '') {
            $g['afiliaciones'] = ['tipo' => $f['gru_abcafiliaciones'], 'subsistemas' => $f['gru_abcsubsistemas']];
        }
        $abc[$f['gru_codigo']] = $g;
    }
    return $abc;
}

/** Ficha de alcance por grupo, con los contactos del grupo: {G17: {responsable_cuenta, kam, …, contactos: [...]}}. */
function dcl_fichas(): array
{
    $contactos = [];
    foreach (crm_consulta(
        'SELECT g.gru_codigo, c.con_nombre, c.con_correo, c.con_telefono
           FROM contactos c JOIN gruposempresariales g ON g.idgruposempresariales = c.gruposempresariales_idgruposempresariales
          ORDER BY c.idcontactos'
    ) as $c) {
        $contactos[$c['gru_codigo']][] = ['nombre' => $c['con_nombre'], 'correo' => $c['con_correo'], 'telefono' => $c['con_telefono']];
    }
    $fichas = [];
    foreach (crm_consulta(
        'SELECT g.gru_codigo, f.*
           FROM fichasclientes f JOIN gruposempresariales g ON g.idgruposempresariales = f.gruposempresariales_idgruposempresariales
          ORDER BY f.idfichasclientes'
    ) as $f) {
        $fichas[$f['gru_codigo']] = [
            'responsable_cuenta' => $f['fic_responsablecuenta'],
            'kam' => $f['fic_kam'],
            'tipo_contrato' => $f['fic_tipocontrato'],
            'fecha_inicio' => (string) ($f['fic_fechainicio'] ?? ''),
            'nota_inicio' => $f['fic_notainicio'],
            'lineas' => [
                'afiliaciones' => (bool) $f['fic_afiliaciones'],
                'incapacidades' => (bool) $f['fic_incapacidades'],
                'transaccional' => (bool) $f['fic_transaccional'],
            ],
            'contratado' => $f['fic_contratado'],
            'hacemos' => $f['fic_hacemos'],
            'limite' => $f['fic_limite'],
            'no_hacemos' => $f['fic_nohacemos'],
            'contactos' => $contactos[$f['gru_codigo']] ?? [],
        ];
    }
    return $fichas;
}

/** Canales de atención: [{id: C-001, grupo_id, nombre, plataforma, …}]. */
function dcl_canales(): array
{
    return array_map(static fn(array $f): array => [
        'id' => $f['can_codigo'], 'grupo_id' => $f['gru_codigo'], 'nombre' => $f['can_nombre'], 'plataforma' => $f['can_plataforma'],
        'participantes' => $f['can_participantes'], 'frecuencia' => $f['can_frecuencia'], 'solicitudes' => $f['can_solicitudes'],
        'responsable' => $f['can_responsable'], 'suplente' => $f['can_suplente'], 'contacto_cliente' => $f['can_contactocliente'],
        'oportunidad' => $f['can_oportunidad'], 'observacion' => $f['can_observacion'], 'numero' => $f['can_numero'],
        'personal' => (bool) $f['can_personal'], 'clasificacion' => $f['can_clasificacion'], 'criticidad' => $f['can_criticidad'],
        'deberia_estar' => $f['can_deberiaestar'],
    ], crm_consulta(
        'SELECT c.*, g.gru_codigo FROM canales c
           JOIN gruposempresariales g ON g.idgruposempresariales = c.gruposempresariales_idgruposempresariales
          ORDER BY c.can_codigo'
    ));
}

/** Responsables asignables (personas y áreas activas), en orden alfabético. */
function dcl_responsables(): array
{
    return array_column(crm_consulta('SELECT res_nombre FROM responsables WHERE res_estado = 1 ORDER BY res_nombre'), 'res_nombre');
}

/**
 * Listas de los desplegables y parámetros: {categoria: [{codigo, nombre, valor}]} en el orden definido en la base.
 * Solo las activas.
 */
function dcl_listas(): array
{
    static $listas = null;
    if ($listas !== null) {
        return $listas;
    }
    $listas = [];
    foreach (crm_consulta('SELECT lis_categoria, lis_codigo, lis_nombre, lis_valor FROM listas WHERE lis_estado = 1 ORDER BY lis_categoria, lis_orden, idlistas') as $f) {
        $listas[$f['lis_categoria']][] = ['codigo' => $f['lis_codigo'], 'nombre' => $f['lis_nombre'], 'valor' => $f['lis_valor']];
    }
    return $listas;
}

/** Solo los nombres de una lista (p. ej. 'Prioridad' → ['Crítica', 'Alta', …]). */
function dcl_lista(string $categoria): array
{
    return array_column(dcl_listas()[$categoria] ?? [], 'nombre');
}

/** Usuarios activos con acceso al CRM (para la agenda): [{usuario: correo, nombre}], ordenados por nombre. */
function crm_cuentas(): array
{
    static $cuentas = null;
    return $cuentas ??= array_map(
        static fn(array $f): array => ['usuario' => $f['usu_correo'], 'nombre' => $f['usu_nombre']],
        crm_consulta("SELECT usu_correo, usu_nombre FROM usuarios WHERE usu_estatus = 'Activo' ORDER BY usu_nombre")
    );
}
