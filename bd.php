<?php

/**
 * CRM de clientes — conexión a la base de datos (PDO, MySQL 8).
 * Lo incluye auth.php. No se abre directamente.
 */

declare(strict_types=1);

if (!defined('CRM')) {
    http_response_code(404);
    exit;
}

/**
 * Ruta del archivo con las credenciales de la base. Debe quedar FUERA de la carpeta pública del sitio.
 * Orden de búsqueda: variable de entorno CRM_BD_CONFIG; <carpeta encima de la raíz web>/crm_config/cmrbd.php;
 * <dos carpetas encima del CRM>/crm_config/cmrbd.php.
 */
function crm_ruta_credenciales_bd(): string
{
    $candidatas = [];
    $env = getenv('CRM_BD_CONFIG');
    if (is_string($env) && $env !== '') {
        $candidatas[] = $env;
    }
    $raiz = (string) ($_SERVER['DOCUMENT_ROOT'] ?? '');
    if ($raiz !== '') {
        $candidatas[] = dirname(rtrim($raiz, '/\\')) . DIRECTORY_SEPARATOR . 'crm_config' . DIRECTORY_SEPARATOR . 'cmrbd.php';
    }
    $candidatas[] = dirname(__DIR__, 2) . DIRECTORY_SEPARATOR . 'crm_config' . DIRECTORY_SEPARATOR . 'cmrbd.php';
    foreach ($candidatas as $ruta) {
        if (is_file($ruta)) {
            return $ruta;
        }
    }
    throw new RuntimeException('No se encontró el archivo de credenciales de la base (crm_config/cmrbd.php).');
}

/** ¿Ya se abrió la conexión en esta petición? (para deshacer una transacción a medias sin intentar conectar de nuevo). */
function crm_bd_conectada(): bool
{
    return crm_bd_pdo() instanceof PDO;
}

function crm_bd_pdo(?PDO $nueva = null): ?PDO
{
    static $pdo = null;
    if ($nueva !== null) {
        $pdo = $nueva;
    }
    return $pdo;
}

/** Conexión única por petición. Errores como excepciones; fechas y textos en hora y codificación de Colombia. */
function crm_bd(): PDO
{
    $pdo = crm_bd_pdo();
    if ($pdo instanceof PDO) {
        return $pdo;
    }
    $c = require crm_ruta_credenciales_bd();
    $dsn = sprintf(
        'mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4',
        $c['host'] ?? 'localhost',
        (int) ($c['puerto'] ?? 3306),
        $c['base'] ?? 'cmrbd'
    );
    $pdo = new PDO($dsn, (string) ($c['usuario'] ?? ''), (string) ($c['clave'] ?? ''), [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES   => false,
        PDO::ATTR_STRINGIFY_FETCHES  => false,
        PDO::ATTR_TIMEOUT            => 10,
    ]);
    $pdo->exec("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci, time_zone = '-05:00'");
    return crm_bd_pdo($pdo);
}

/** Ejecuta una consulta preparada y devuelve todas las filas. */
function crm_consulta(string $sql, array $parametros = []): array
{
    $st = crm_bd()->prepare($sql);
    $st->execute($parametros);
    return $st->fetchAll();
}

/** Ejecuta una instrucción preparada (INSERT/UPDATE/DELETE) y devuelve las filas afectadas. */
function crm_ejecutar(string $sql, array $parametros = []): int
{
    $st = crm_bd()->prepare($sql);
    $st->execute($parametros);
    return $st->rowCount();
}
