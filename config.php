<?php

/**
 * CRM de clientes — configuración general.
 *
 * Los usuarios, catálogos y datos viven en la base cmrbd (MySQL). Las credenciales de la base NO van aquí:
 * se leen de un archivo fuera de la carpeta pública (ver crm_ruta_credenciales_bd() y config_bd.ejemplo.php).
 */

declare(strict_types=1);

if (!defined('CRM')) {
    http_response_code(404);
    exit;
}

return [
    'sesion_minutos'  => 120,     // Se cierra la sesión tras este tiempo sin actividad.
    'intentos_max'    => 5,       // Intentos fallidos permitidos antes de bloquear.
    'bloqueo_minutos' => 15,      // Duración del bloqueo tras superar los intentos.
    // Roles con permisos de administrador (editar eventos de otros, restaurar eliminados): roles.rol_nombre.
    'roles_admin'     => ['Administrador', 'Gerencial'],
    'zona_horaria'    => 'America/Bogota',
];
