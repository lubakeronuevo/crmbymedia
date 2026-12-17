<?php

/**
 * CRM de clientes — sesión y control de acceso.
 * Lo incluyen index.php, api.php y login.php. No se abre directamente.
 */

declare(strict_types=1);

// Este archivo solo se incluye; abierto directamente no hace nada.
if (realpath((string) ($_SERVER['SCRIPT_FILENAME'] ?? '')) === __FILE__) {
    http_response_code(404);
    exit;
}

define('CRM', true);

// En producción los errores van al registro del servidor, nunca a la pantalla (el servidor tiene display_errors activo).
ini_set('display_errors', '0');
ini_set('log_errors', '1');

const CRM_SESION = 'crm_bymedia_sesion';

require __DIR__ . '/bd.php';

/** Configuración cargada una sola vez. */
function crm_config(): array
{
    static $config = null;
    return $config ??= require __DIR__ . '/config.php';
}

date_default_timezone_set(crm_config()['zona_horaria'] ?? 'America/Bogota');

function crm_iniciar_sesion(): void
{
    if (session_status() === PHP_SESSION_ACTIVE) {
        return;
    }
    $https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
    session_name(CRM_SESION);
    session_set_cookie_params([
        'lifetime' => 0,
        'path'     => dirname($_SERVER['SCRIPT_NAME']) ?: '/',
        'secure'   => $https,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
    ini_set('session.use_strict_mode', '1');
    session_start();
}

/** Usuario en sesión o null. Cierra la sesión si venció por inactividad. */
function crm_usuario(): ?array
{
    crm_iniciar_sesion();
    $u = $_SESSION['crm_usuario'] ?? null;
    if (!$u) {
        return null;
    }
    $limite = crm_config()['sesion_minutos'] * 60;
    if (time() - ($_SESSION['crm_actividad'] ?? 0) > $limite) {
        crm_cerrar_sesion();
        return null;
    }
    $_SESSION['crm_actividad'] = time();
    return $u;
}

/** Para páginas: sin sesión, al formulario de inicio. */
function crm_requerir_sesion(): array
{
    $u = crm_usuario();
    if (!$u) {
        header('Location: login.php');
        exit;
    }
    return $u;
}

function crm_token_csrf(): string
{
    crm_iniciar_sesion();
    return $_SESSION['crm_csrf'] ??= bin2hex(random_bytes(32));
}

function crm_csrf_valido(?string $token): bool
{
    return is_string($token) && hash_equals(crm_token_csrf(), $token);
}

/**
 * Valida correo y contraseña contra la tabla usuarios. Devuelve null si entra o el mensaje de error.
 * Bloquea temporalmente tras varios intentos fallidos (por correo e IP).
 */
function crm_autenticar(string $correo, string $clave): ?string
{
    $cfg = crm_config();
    $correo = mb_strtolower(trim($correo));
    $archivo = sys_get_temp_dir() . '/crm_intentos_' . hash('sha256', $correo . '|' . ($_SERVER['REMOTE_ADDR'] ?? ''));
    $intentos = is_file($archivo) ? (json_decode((string) file_get_contents($archivo), true) ?: []) : [];
    $desde = time() - $cfg['bloqueo_minutos'] * 60;
    $intentos = array_values(array_filter($intentos, static fn($t) => $t > $desde));

    if (count($intentos) >= $cfg['intentos_max']) {
        return "Demasiados intentos fallidos. Intenta de nuevo en {$cfg['bloqueo_minutos']} minutos.";
    }

    $filas = crm_consulta(
        "SELECT u.idusuarios, u.usu_nombre, u.usu_correo, u.usu_password, u.usu_cargo, u.usu_telefono, r.rol_nombre
           FROM usuarios u JOIN roles r ON r.idroles = u.roles_idroles
          WHERE u.usu_correo = ? AND u.usu_estatus = 'Activo'",
        [$correo]
    );
    $cuenta = $filas[0] ?? null;
    // Con un correo inexistente también se verifica un hash, para no revelar cuáles existen por el tiempo de respuesta.
    $hash = $cuenta['usu_password'] ?? '$2y$10$ARfb5URuuVfW.bXwQrPnQ.qB4G.RtyPjVu5NSUXGp/poQwDiKf/zq';
    if (!password_verify($clave, $hash) || !$cuenta) {
        $intentos[] = time();
        @file_put_contents($archivo, json_encode($intentos), LOCK_EX);
        return 'Correo o contraseña incorrectos.';
    }

    @unlink($archivo);
    session_regenerate_id(true);
    $_SESSION['crm_usuario'] = [
        'id'       => (int) $cuenta['idusuarios'],
        'usuario'  => (string) $cuenta['usu_correo'],
        'nombre'   => (string) $cuenta['usu_nombre'],
        'cargo'    => (string) $cuenta['usu_cargo'],
        'telefono' => (string) $cuenta['usu_telefono'],
        'correo'   => (string) $cuenta['usu_correo'],
        'admin'    => in_array($cuenta['rol_nombre'], $cfg['roles_admin'], true),
    ];
    $_SESSION['crm_actividad'] = time();
    unset($_SESSION['crm_csrf']);
    return null;
}

function crm_cerrar_sesion(): void
{
    crm_iniciar_sesion();
    $_SESSION = [];
    $p = session_get_cookie_params();
    setcookie(session_name(), '', [
        'expires' => time() - 3600, 'path' => $p['path'], 'secure' => $p['secure'], 'httponly' => true, 'samesite' => 'Lax',
    ]);
    session_destroy();
}

/** Encabezados de seguridad comunes a las páginas HTML. */
function crm_encabezados_html(): void
{
    header('X-Frame-Options: DENY');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: same-origin');
    header('Cache-Control: no-store');
}

function crm_e(string $texto): string
{
    return htmlspecialchars($texto, ENT_QUOTES, 'UTF-8');
}
