<?php

/**
 * CRM de clientes — inicio y cierre de sesión.
 */

declare(strict_types=1);

require __DIR__ . '/auth.php';

crm_encabezados_html();
crm_iniciar_sesion();

$error = '';
$usuario = '';

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    if (!crm_csrf_valido($_POST['csrf'] ?? null)) {
        $error = 'La página expiró. Vuelve a intentarlo.';
    } elseif (($_POST['accion'] ?? '') === 'salir') {
        crm_cerrar_sesion();
        header('Location: login.php?salio=1');
        exit;
    } else {
        $usuario = mb_substr(trim((string) ($_POST['usuario'] ?? '')), 0, 100);
        $clave = (string) ($_POST['clave'] ?? '');
        if ($usuario === '' || $clave === '') {
            $error = 'Escribe tu correo y tu contraseña.';
        } else {
            try {
                $error = crm_autenticar($usuario, $clave) ?? '';
            } catch (Throwable $e) {
                error_log('[crm login] ' . $e->getMessage());
                $error = 'No fue posible conectar con la base de datos. Intenta de nuevo en unos minutos.';
            }
            if ($error === '') {
                header('Location: index.php');
                exit;
            }
        }
    }
} elseif (crm_usuario()) {
    header('Location: index.php');
    exit;
}

$aviso = isset($_GET['salio']) ? 'Cerraste sesión correctamente.' : '';
$csrf = crm_token_csrf();
?>
<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <title>Iniciar sesión · CRM de clientes · By Media</title>
    <link rel="icon" type="image/png" href="assets/favicon.png">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap">
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/4.7.0/css/font-awesome.min.css" crossorigin="anonymous" referrerpolicy="no-referrer">
    <link rel="stylesheet" href="assets/crm.css?v=<?= (int) @filemtime(__DIR__ . '/assets/crm.css') ?>">
</head>
<body class="login">
    <main class="login__card">
        <img src="assets/logo-bymedia.png" alt="By Media" class="login__marca">
        <h1 class="login__titulo">CRM de clientes</h1>
        <p class="login__sub">Ingresa con tu correo para continuar.</p>

        <?php if ($error !== '') : ?>
            <div class="login__alerta login__alerta--error" role="alert"><i class="fa fa-exclamation-circle" aria-hidden="true"></i> <?= crm_e($error) ?></div>
        <?php elseif ($aviso !== '') : ?>
            <div class="login__alerta" role="status"><i class="fa fa-check-circle" aria-hidden="true"></i> <?= crm_e($aviso) ?></div>
        <?php endif; ?>

        <form method="post" action="login.php" class="login__form" novalidate>
            <input type="hidden" name="csrf" value="<?= crm_e($csrf) ?>">
            <div class="login__campo">
                <label for="usuario">Correo</label>
                <input type="email" id="usuario" name="usuario" value="<?= crm_e($usuario) ?>" maxlength="100"
                       autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" required autofocus>
            </div>
            <div class="login__campo">
                <label for="clave">Contraseña</label>
                <div class="login__clave">
                    <input type="password" id="clave" name="clave" autocomplete="current-password" required>
                    <button type="button" class="login__ver" aria-label="Mostrar contraseña" aria-pressed="false"><i class="fa fa-eye" aria-hidden="true"></i></button>
                </div>
            </div>
            <button type="submit" class="login__btn">Ingresar</button>
        </form>
    </main>

    <script>
        // Mostrar u ocultar la contraseña.
        document.querySelector('.login__ver').addEventListener('click', (ev) => {
            const btn = ev.currentTarget;
            const campo = document.getElementById('clave');
            const ver = campo.type === 'password';
            campo.type = ver ? 'text' : 'password';
            btn.setAttribute('aria-pressed', String(ver));
            btn.setAttribute('aria-label', ver ? 'Ocultar contraseña' : 'Mostrar contraseña');
            btn.firstElementChild.className = ver ? 'fa fa-eye-slash' : 'fa fa-eye';
        });
    </script>
</body>
</html>
