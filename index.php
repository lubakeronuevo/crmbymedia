<?php

/**
 * CRM de clientes — By Media.
 * Página única: la vista vive aquí, los estilos y la lógica en assets/, y los datos llegan de api.php.
 */

declare(strict_types=1);

require __DIR__ . '/auth.php';
require __DIR__ . '/catalogos.php';

$usuario = crm_requerir_sesion();
crm_encabezados_html();

// Opciones fijas de los formularios: salen de la tabla listas.
try {
    $estadosEdicion = array_values(array_filter(dcl_lista('Estado requerimiento'), static fn(string $e): bool => $e !== 'Cerrado'));
    $tiposEvento = dcl_lista('Tipo evento');
    $motivosEliminacion = dcl_lista('Motivo eliminación');
    $nivelesEscalamiento = dcl_lista('Nivel escalamiento');
    $motivosEscalamiento = dcl_lista('Motivo escalamiento');
} catch (Throwable $e) {
    error_log('[crm index] ' . $e->getMessage());
    http_response_code(503);
    echo '<!DOCTYPE html><meta charset="utf-8"><title>CRM de clientes</title>'
        . '<p style="font-family:sans-serif;margin:40px">No fue posible conectar con la base de datos. Intenta de nuevo en unos minutos.</p>';
    exit;
}
$iconosEvento = ['Reunión' => 'fa-users', 'Seguimiento' => 'fa-phone'];

/** Versión del archivo para que el navegador no use una copia vieja tras cada actualización. */
function crm_version(string $archivo): int
{
    return (int) @filemtime(__DIR__ . '/' . $archivo);
}
?>
<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <title>CRM de clientes · By Media</title>
    <link rel="icon" type="image/png" href="assets/favicon.png">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap">
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/4.7.0/css/font-awesome.min.css" crossorigin="anonymous" referrerpolicy="no-referrer">
    <link rel="stylesheet" href="assets/crm.css?v=<?= crm_version('assets/crm.css') ?>">
</head>
<body>
    <header class="crm-top">
        <img src="assets/logo-bymedia.png" alt="By Media" class="crm-top__logo">
        <form method="post" action="login.php" class="crm-top__usuario">
            <span><i class="fa fa-user-circle" aria-hidden="true"></i> <?= crm_e($usuario['nombre']) ?></span>
            <input type="hidden" name="csrf" value="<?= crm_e(crm_token_csrf()) ?>">
            <button type="submit" name="accion" value="salir" class="crm-top__salir"><i class="fa fa-sign-out" aria-hidden="true"></i> Cerrar sesión</button>
        </form>
    </header>

    <main class="crm-container">
        <div class="dcl" id="dcl-app" data-endpoint="api.php" data-usuario="<?= crm_e($usuario['nombre']) ?>"
             data-csrf="<?= crm_e(crm_token_csrf()) ?>"
             data-firma="<?= crm_e(json_encode(['cargo' => $usuario['cargo'] ?? '', 'telefono' => $usuario['telefono'] ?? '', 'correo' => $usuario['correo'] ?? ''], JSON_UNESCAPED_UNICODE)) ?>">

        <div class="dcl-head">
            <div>
                <h1 class="dcl-title">Dashboard de clientes</h1>
                <p class="dcl-subtitle">Requerimientos, clientes, prospectos y portafolio en un solo lugar.</p>
            </div>
            <div class="dcl-head__meta">
                <span class="dcl-badge dcl-badge--demo" title="Los datos se guardan en un archivo mientras se conecta la base de datos"><i class="fa fa-flask" aria-hidden="true"></i> Versión provisional</span>
                <span class="dcl-head__fecha" id="dcl-fecha-hoy"></span>
            </div>
        </div>

        <div class="dcl-tabs" role="tablist" aria-label="Secciones del dashboard">
            <button type="button" class="dcl-tab" role="tab" id="dcl-tab-resumen" aria-controls="dcl-panel-resumen" aria-selected="true" data-dcl-tab="resumen">
                <i class="fa fa-th-large" aria-hidden="true"></i> Resumen
            </button>
            <button type="button" class="dcl-tab" role="tab" id="dcl-tab-pendientes" aria-controls="dcl-panel-pendientes" aria-selected="false" data-dcl-tab="pendientes">
                <i class="fa fa-tasks" aria-hidden="true"></i> Requerimientos
                <span class="dcl-tab__count" data-region="count-vencidos" hidden></span>
            </button>
            <button type="button" class="dcl-tab" role="tab" id="dcl-tab-cliente" aria-controls="dcl-panel-cliente" aria-selected="false" data-dcl-tab="cliente">
                <i class="fa fa-desktop" aria-hidden="true"></i> Vista cliente
            </button>
            <button type="button" class="dcl-tab" role="tab" id="dcl-tab-prospectos" aria-controls="dcl-panel-prospectos" aria-selected="false" data-dcl-tab="prospectos">
                <i class="fa fa-handshake-o" aria-hidden="true"></i> Prospectos
            </button>
            <button type="button" class="dcl-tab" role="tab" id="dcl-tab-portafolio" aria-controls="dcl-panel-portafolio" aria-selected="false" data-dcl-tab="portafolio">
                <i class="fa fa-briefcase" aria-hidden="true"></i> Portafolio
            </button>
            <button type="button" class="dcl-tab" role="tab" id="dcl-tab-historial" aria-controls="dcl-panel-historial" aria-selected="false" data-dcl-tab="historial">
                <i class="fa fa-history" aria-hidden="true"></i> Historial y actas
            </button>
            <button type="button" class="dcl-tab" role="tab" id="dcl-tab-agenda" aria-controls="dcl-panel-agenda" aria-selected="false" data-dcl-tab="agenda">
                <i class="fa fa-calendar" aria-hidden="true"></i> Agenda
            </button>
        </div>

        <!-- ============ RESUMEN ============ -->
        <section class="dcl-panel" role="tabpanel" id="dcl-panel-resumen" aria-labelledby="dcl-tab-resumen">
            <div class="dcl-kpis" data-region="kpis"></div>

            <div class="dcl-row">
                <article class="dcl-card dcl-card--wide">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Protocolo de atención al cliente</h2>
                    </header>
                    <p class="dcl-card__hint">Indicadores del protocolo CX con su meta. Toca un indicador para ver los casos.</p>
                    <div data-region="protocolo"></div>
                </article>
                <article class="dcl-card">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Por escalar al KAM</h2>
                        <button type="button" class="dcl-link" data-action="filtrar-por-escalar">Ver <i class="fa fa-angle-right" aria-hidden="true"></i></button>
                    </header>
                    <p class="dcl-card__hint">Vencidos o de prioridad crítica que aún no se han escalado.</p>
                    <div data-region="por-escalar"></div>
                </article>
            </div>

            <div class="dcl-row">
                <article class="dcl-card dcl-card--wide">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Semáforo de requerimientos</h2>
                        <button type="button" class="dcl-link" data-action="ir-tab" data-tab="pendientes">Ver todos <i class="fa fa-angle-right" aria-hidden="true"></i></button>
                    </header>
                    <p class="dcl-card__hint">Los más próximos a vencer primero.</p>
                    <div data-region="urgentes"></div>
                </article>

                <article class="dcl-card">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Pendientes por asignar responsable</h2>
                        <button type="button" class="dcl-link" data-action="filtrar-sin-asignar">Ver <i class="fa fa-angle-right" aria-hidden="true"></i></button>
                    </header>
                    <p class="dcl-card__hint">El color sube con el tiempo que lleva sin responsable.</p>
                    <div data-region="sin-asignar"></div>
                </article>
            </div>

            <div class="dcl-row">
                <article class="dcl-card">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Carga por responsable</h2>
                    </header>
                    <div data-region="responsables"></div>
                </article>
                <article class="dcl-card">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Embudo comercial</h2>
                        <button type="button" class="dcl-link" data-action="ir-tab" data-tab="prospectos">Ver prospectos <i class="fa fa-angle-right" aria-hidden="true"></i></button>
                    </header>
                    <div data-region="embudo"></div>
                </article>
            </div>

            <div class="dcl-row">
                <article class="dcl-card">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Próximos seguimientos comerciales</h2>
                    </header>
                    <div data-region="seguimientos"></div>
                </article>
                <article class="dcl-card">
                    <header class="dcl-card__head">
                        <h2 class="dcl-card__title">Oportunidades de venta cruzada</h2>
                        <button type="button" class="dcl-link" data-action="ir-tab" data-tab="portafolio">Ver matriz <i class="fa fa-angle-right" aria-hidden="true"></i></button>
                    </header>
                    <p class="dcl-card__hint">Líneas que un grupo actual todavía no tiene, priorizadas por tamaño del grupo.</p>
                    <div data-region="cross-top"></div>
                </article>
            </div>
        </section>

        <!-- ============ REQUERIMIENTOS ============ -->
        <section class="dcl-panel" role="tabpanel" id="dcl-panel-pendientes" aria-labelledby="dcl-tab-pendientes" hidden>
            <div class="dcl-card">
                <header class="dcl-section-head">
                    <div>
                        <h2 class="dcl-section-head__title">Requerimientos activos</h2>
                        <p class="dcl-section-head__sub">Filtra por cliente, responsable o fecha para ver qué hay pendiente.</p>
                    </div>
                    <div class="dcl-section-head__actions">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="carga-masiva">
                            <i class="fa fa-file-excel-o" aria-hidden="true"></i> Carga masiva
                        </button>
                        <button type="button" class="dcl-btn dcl-btn--primary" data-action="nuevo-pendiente">
                            <i class="fa fa-plus" aria-hidden="true"></i> Cargar requerimiento
                        </button>
                    </div>
                </header>

                <div class="dcl-filtros">
                    <div class="dcl-filtros__fila">
                    <div class="dcl-field dcl-field--grow">
                        <label for="dcl-pend-q">Buscar</label>
                        <input type="search" id="dcl-pend-q" class="dcl-input" placeholder="ID, requerimiento o empresa" maxlength="80" data-filtro-pend="q">
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pend-grupo">Grupo empresarial</label>
                        <select id="dcl-pend-grupo" class="dcl-input" data-filtro-pend="grupo" data-opciones="grupos">
                            <option value="">Todos</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pend-empresa">Empresa</label>
                        <select id="dcl-pend-empresa" class="dcl-input" data-filtro-pend="empresa" data-empresas-de="dcl-pend-grupo">
                            <option value="">Todas</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pend-resp">Responsable</label>
                        <select id="dcl-pend-resp" class="dcl-input" data-filtro-pend="responsable" data-opciones="responsables">
                            <option value="">Todos</option>
                            <option value="__sin__">⚠ Sin asignar</option>
                        </select>
                    </div>
                    </div>
                    <div class="dcl-filtros__fila">
                    <div class="dcl-field">
                        <label for="dcl-pend-tipo">Línea de negocio</label>
                        <select id="dcl-pend-tipo" class="dcl-input" data-filtro-pend="tipo" data-opciones="tipos">
                            <option value="">Todas</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pend-sem">Semáforo</label>
                        <select id="dcl-pend-sem" class="dcl-input" data-filtro-pend="semaforo">
                            <option value="">Todos</option>
                            <option value="rojo">Vencidos</option>
                            <option value="amarillo">Por vencer</option>
                            <option value="verde">A tiempo</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pend-escala">Escalamiento</label>
                        <select id="dcl-pend-escala" class="dcl-input" data-filtro-pend="escala">
                            <option value="">Todos</option>
                            <option value="por">Por escalar al KAM</option>
                            <option value="escalados">Escalados</option>
                        </select>
                    </div>
                    <div class="dcl-field dcl-field--auto">
                        <span class="dcl-field__label" id="dcl-periodo-label">Periodo</span>
                        <div class="dcl-segmented" role="group" aria-labelledby="dcl-periodo-label">
                            <button type="button" class="dcl-segmented__btn" data-action="periodo" data-periodo="" aria-pressed="true">Todos</button>
                            <button type="button" class="dcl-segmented__btn" data-action="periodo" data-periodo="hoy" aria-pressed="false">Hoy</button>
                            <button type="button" class="dcl-segmented__btn" data-action="periodo" data-periodo="semana" aria-pressed="false">Esta semana</button>
                            <button type="button" class="dcl-segmented__btn" data-action="periodo" data-periodo="mes" aria-pressed="false">Este mes</button>
                            <button type="button" class="dcl-segmented__btn" data-action="periodo" data-periodo="vencidos" aria-pressed="false">Vencidos</button>
                            <button type="button" class="dcl-segmented__btn" data-action="periodo" data-periodo="rango" aria-pressed="false"><i class="fa fa-calendar" aria-hidden="true"></i> Rango</button>
                        </div>
                    </div>
                    <div class="dcl-field dcl-field--fecha">
                        <label for="dcl-pend-campo">Según</label>
                        <select id="dcl-pend-campo" class="dcl-input" data-filtro-pend="campoFecha">
                            <option value="fecha_limite">Fecha límite</option>
                            <option value="fecha_solicitud">Fecha de solicitud</option>
                            <option value="fecha_carga">Fecha de carga</option>
                        </select>
                    </div>
                    <div class="dcl-field" data-rango hidden>
                        <label for="dcl-pend-desde">Desde</label>
                        <input type="date" id="dcl-pend-desde" class="dcl-input" data-filtro-pend="desde">
                    </div>
                    <div class="dcl-field" data-rango hidden>
                        <label for="dcl-pend-hasta">Hasta</label>
                        <input type="date" id="dcl-pend-hasta" class="dcl-input" data-filtro-pend="hasta">
                    </div>
                        <button type="button" class="dcl-link dcl-filtros__limpiar" data-action="limpiar-filtros-pend">
                            <i class="fa fa-eraser" aria-hidden="true"></i> Limpiar filtros
                        </button>
                    </div>
                </div>

                <div class="dcl-resultados" data-region="leyenda-semaforo"></div>
                <div data-region="tabla-pendientes"></div>
            </div>
        </section>

        <!-- ============ VISTA CLIENTE ============ -->
        <section class="dcl-panel" role="tabpanel" id="dcl-panel-cliente" aria-labelledby="dcl-tab-cliente" hidden>
            <div class="dcl-card dcl-card--aviso">
                <i class="fa fa-eye" aria-hidden="true"></i>
                <span>Esta vista es para <strong>presentar al cliente</strong>: no muestra responsables internos, prioridades ni notas internas. Solo aparecen los comentarios marcados como <em>visibles al cliente</em>.</span>
            </div>
            <div class="dcl-card">
                <div class="dcl-toolbar">
                    <div class="dcl-field">
                        <label for="dcl-cli-grupo">Grupo empresarial *</label>
                        <select id="dcl-cli-grupo" class="dcl-input" data-filtro-cli="grupo" data-opciones="grupos">
                            <option value="">Selecciona un cliente…</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-cli-empresa">Empresa</label>
                        <select id="dcl-cli-empresa" class="dcl-input" data-filtro-cli="empresa" data-empresas-de="dcl-cli-grupo">
                            <option value="">Todas las del grupo</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-cli-alcance">Mostrar</label>
                        <select id="dcl-cli-alcance" class="dcl-input" data-filtro-cli="alcance">
                            <option value="30">En curso + resueltas últimos 30 días</option>
                            <option value="abiertas">Solo en curso</option>
                            <option value="todo">Todo el historial</option>
                        </select>
                    </div>
                    <div class="dcl-toolbar__end">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="pantalla-completa" data-requiere-cliente disabled>
                            <i class="fa fa-arrows-alt" aria-hidden="true"></i> Pantalla completa
                        </button>
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="reunion-nueva" data-requiere-cliente disabled>
                            <i class="fa fa-users" aria-hidden="true"></i> Acta de reunión
                        </button>
                        <button type="button" class="dcl-btn dcl-btn--primary" data-action="acta-cliente" data-requiere-cliente disabled>
                            <i class="fa fa-file-pdf-o" aria-hidden="true"></i> Acta para el cliente
                        </button>
                    </div>
                </div>
            </div>
            <div class="dcl-presentacion" id="dcl-presentacion" data-region="vista-cliente"></div>
        </section>

        <!-- ============ PROSPECTOS ============ -->
        <section class="dcl-panel" role="tabpanel" id="dcl-panel-prospectos" aria-labelledby="dcl-tab-prospectos" hidden>
            <div class="dcl-card">
                <header class="dcl-section-head">
                    <div>
                        <h2 class="dcl-section-head__title">Embudo comercial</h2>
                        <p class="dcl-section-head__sub">Prospectos por etapa, con su valor y probabilidad de cierre.</p>
                    </div>
                    <div class="dcl-section-head__actions">
                        <button type="button" class="dcl-btn dcl-btn--primary" data-action="nuevo-prospecto">
                            <i class="fa fa-plus" aria-hidden="true"></i> Nuevo prospecto
                        </button>
                    </div>
                </header>
                <div class="dcl-toolbar">
                    <div class="dcl-field dcl-field--grow">
                        <label for="dcl-pros-q">Buscar</label>
                        <input type="search" id="dcl-pros-q" class="dcl-input" placeholder="Empresa, NIT o contacto" maxlength="80" data-filtro-pros="q">
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pros-asesor">Asesor</label>
                        <select id="dcl-pros-asesor" class="dcl-input" data-filtro-pros="asesor" data-opciones="asesores">
                            <option value="">Todos</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pros-canal">Canal de origen</label>
                        <select id="dcl-pros-canal" class="dcl-input" data-filtro-pros="canal" data-opciones="canales">
                            <option value="">Todos</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-pros-modelo">Modelo de negocio</label>
                        <select id="dcl-pros-modelo" class="dcl-input" data-filtro-pros="modelo">
                            <option value="">Todos</option>
                            <option value="afiliaciones">Afiliaciones</option>
                            <option value="Transaccional">Recobros · Transaccional</option>
                            <option value="Recaudo">Recobros · Recaudo</option>
                            <option value="software">Software</option>
                        </select>
                    </div>
                    <div class="dcl-field dcl-field--auto">
                        <span class="dcl-field__label" id="dcl-vista-label">Vista</span>
                        <div class="dcl-segmented" role="group" aria-labelledby="dcl-vista-label">
                            <button type="button" class="dcl-segmented__btn" data-action="vista-prospectos" data-vista="kanban" aria-pressed="true">
                                <i class="fa fa-columns" aria-hidden="true"></i> Tablero
                            </button>
                            <button type="button" class="dcl-segmented__btn" data-action="vista-prospectos" data-vista="tabla" aria-pressed="false">
                                <i class="fa fa-list" aria-hidden="true"></i> Tabla
                            </button>
                        </div>
                    </div>
                    <label class="dcl-check">
                        <input type="checkbox" data-filtro-pros="perdidos"> Mostrar perdidos
                    </label>
                </div>
                <div data-region="resumen-embudo" class="dcl-embudo-chips"></div>
                <div data-region="prospectos"></div>
            </div>
        </section>

        <!-- ============ PORTAFOLIO ============ -->
        <section class="dcl-panel" role="tabpanel" id="dcl-panel-portafolio" aria-labelledby="dcl-tab-portafolio" hidden>
            <div class="dcl-kpis" data-region="kpis-portafolio"></div>

            <article class="dcl-card">
                <header class="dcl-card__head">
                    <h2 class="dcl-card__title">Matriz de venta cruzada</h2>
                </header>
                <p class="dcl-card__hint">Qué línea tiene cada grupo. «+ Explorar» crea un prospecto de venta cruzada en el embudo.</p>
                <div class="dcl-legend">
                    <span><span class="dcl-cell dcl-cell--activo">Activo</span> contratado</span>
                    <span><span class="dcl-cell dcl-cell--piloto">Piloto</span> en prueba</span>
                    <span><span class="dcl-cell dcl-cell--pipeline">En embudo</span> prospecto abierto</span>
                    <span><span class="dcl-cell dcl-cell--hueco">+ Explorar</span> oportunidad sin gestionar</span>
                </div>
                <div data-region="matriz"></div>
            </article>

            <div class="dcl-card">
                <div class="dcl-toolbar">
                    <div class="dcl-field dcl-field--grow">
                        <label for="dcl-port-q">Buscar</label>
                        <input type="search" id="dcl-port-q" class="dcl-input" placeholder="Grupo, empresa, NIT o tarifa" maxlength="80" data-filtro-port="q">
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-port-linea">Línea</label>
                        <select id="dcl-port-linea" class="dcl-input" data-filtro-port="linea" data-opciones="lineas">
                            <option value="">Todas</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-port-estado">Estado</label>
                        <select id="dcl-port-estado" class="dcl-input" data-filtro-port="estado">
                            <option value="">Activo + Piloto</option>
                            <option value="Activo">Activo</option>
                            <option value="Piloto">Piloto</option>
                        </select>
                    </div>
                    <div class="dcl-toolbar__end">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="port-expandir">Expandir todos</button>
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="port-contraer">Contraer todos</button>
                    </div>
                </div>
                <div data-region="portafolio"></div>
            </div>
        </section>

        <!-- ============ HISTORIAL Y ACTAS ============ -->
        <section class="dcl-panel" role="tabpanel" id="dcl-panel-historial" aria-labelledby="dcl-tab-historial" hidden>
            <div class="dcl-card">
                <div class="dcl-toolbar">
                    <div class="dcl-field dcl-field--grow">
                        <label for="dcl-hist-q">Buscar</label>
                        <input type="search" id="dcl-hist-q" class="dcl-input" placeholder="ID, requerimiento o empresa" maxlength="80" data-filtro-hist="q">
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-hist-grupo">Grupo empresarial</label>
                        <select id="dcl-hist-grupo" class="dcl-input" data-filtro-hist="grupo" data-opciones="grupos">
                            <option value="">Todos</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-hist-empresa">Empresa</label>
                        <select id="dcl-hist-empresa" class="dcl-input" data-filtro-hist="empresa" data-empresas-de="dcl-hist-grupo">
                            <option value="">Todas</option>
                        </select>
                    </div>
                    <div class="dcl-field">
                        <label for="dcl-hist-resp">Responsable</label>
                        <select id="dcl-hist-resp" class="dcl-input" data-filtro-hist="responsable" data-opciones="responsables">
                            <option value="">Todos</option>
                        </select>
                    </div>
                    <div class="dcl-toolbar__end">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="exportar">
                            <i class="fa fa-file-excel-o" aria-hidden="true"></i> Exportar a Excel
                        </button>
                        <button type="button" class="dcl-btn dcl-btn--primary" data-action="abrir-acta">
                            <i class="fa fa-file-text-o" aria-hidden="true"></i> Generar acta
                        </button>
                    </div>
                </div>
                <div data-region="historial"></div>
            </div>
            <div class="dcl-card">
                <div class="dcl-card__head">
                    <h2 class="dcl-card__title"><i class="fa fa-users" aria-hidden="true"></i> Actas de reunión</h2>
                </div>
                <div data-region="actas-reunion"></div>
            </div>
            <details class="dcl-card dcl-eliminados">
                <summary class="dcl-eliminados__head">
                    <span class="dcl-card__title"><i class="fa fa-trash-o" aria-hidden="true"></i> Requerimientos eliminados</span>
                    <span class="dcl-eliminados__cuenta" data-region="eliminados-cuenta"></span>
                    <i class="fa fa-chevron-down dcl-eliminados__flecha" aria-hidden="true"></i>
                </summary>
                <p class="dcl-card__hint">No se borran del todo: aquí queda el motivo, quién lo eliminó y cuándo.</p>
                <div data-region="eliminados"></div>
            </details>
        </section>

        <!-- ============ AGENDA ============ -->
        <section class="dcl-panel" role="tabpanel" id="dcl-panel-agenda" aria-labelledby="dcl-tab-agenda" hidden>
            <div class="dcl-ag" data-region="agenda"></div>
        </section>

        <!-- ============ MODAL: CARGAR / EDITAR REQUERIMIENTO ============ -->
        <div class="dcl-modal" id="dcl-modal-pendiente" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-pendiente-titulo" hidden>
            <div class="dcl-modal__dialog">
                <form id="dcl-form-pendiente" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-pendiente-titulo">Cargar requerimiento</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <input type="hidden" name="id">
                        <div class="dcl-form-grid">
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fp-titulo">Requerimiento o pendiente *</label>
                                <input type="text" id="dcl-fp-titulo" name="titulo" class="dcl-input" maxlength="150" required>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-grupo">Grupo empresarial</label>
                                <select id="dcl-fp-grupo" name="grupo" class="dcl-input" data-opciones="grupos">
                                    <option value="">Interno (sin cliente)</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-empresa">Empresa</label>
                                <select id="dcl-fp-empresa" name="empresa_id" class="dcl-input" data-empresas-de="dcl-fp-grupo">
                                    <option value="">Todas las empresas del grupo</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-tipo">Línea de negocio *</label>
                                <select id="dcl-fp-tipo" name="tipo" class="dcl-input" data-opciones="tipos" required>
                                    <option value="">Selecciona…</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-responsable">Responsable</label>
                                <select id="dcl-fp-responsable" name="responsable" class="dcl-input" data-opciones="responsables">
                                    <option value="">Sin asignar (pendiente por asignar)</option>
                                </select>
                                <small class="dcl-help">Si aún no es claro quién lo atiende, déjalo sin asignar: quedará con alerta.</small>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-prioridad">Prioridad *</label>
                                <select id="dcl-fp-prioridad" name="prioridad" class="dcl-input" data-opciones="prioridades" required></select>
                                <small class="dcl-help">Crítica: bloquea la operación del cliente o compromete ingresos (avisa al KAM).</small>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-solicitud">Fecha de solicitud *</label>
                                <input type="date" id="dcl-fp-solicitud" name="fecha_solicitud" class="dcl-input" required>
                                <small class="dcl-help">Día en que el cliente hizo la solicitud. Puede ser anterior a hoy.</small>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-limite">Fecha límite *</label>
                                <input type="date" id="dcl-fp-limite" name="fecha_limite" class="dcl-input" required>
                                <small class="dcl-help">El semáforo se calcula con esta fecha (días calendario).</small>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-canal">Canal de entrada</label>
                                <select id="dcl-fp-canal" name="canal_entrada" class="dcl-input" data-opciones="canalesEntrada">
                                    <option value="">Selecciona…</option>
                                </select>
                                <small class="dcl-help">Por dónde llegó la solicitud.</small>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fp-tiposol">Tipo de solicitud</label>
                                <select id="dcl-fp-tiposol" name="tipo_solicitud" class="dcl-input" data-opciones="tiposSolicitud">
                                    <option value="">Selecciona…</option>
                                </select>
                            </div>
                            <div class="dcl-field" data-solo-edicion hidden>
                                <label for="dcl-fp-estado">Estado</label>
                                <select id="dcl-fp-estado" name="estado" class="dcl-input">
<?php foreach ($estadosEdicion as $op) : ?>
                                    <option value="<?= crm_e($op) ?>"><?= crm_e($op) ?></option>
<?php endforeach; ?>
                                </select>
                                <small class="dcl-help">Para cerrar usa el botón ✓: pide la evidencia del cierre.</small>
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fp-descripcion">Descripción</label>
                                <textarea id="dcl-fp-descripcion" name="descripcion" class="dcl-input" rows="3" maxlength="1000"></textarea>
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fp-adjunto">Archivo de soporte</label>
                                <input type="file" id="dcl-fp-adjunto" name="adjunto" class="dcl-input dcl-input--file"
                                       accept=".pdf,.xlsx,.xls,.csv,.docx,.doc,.jpg,.jpeg,.png">
                                <small class="dcl-help">PDF, Excel, Word o imagen. Máximo 10 MB. ¿Son muchos requerimientos? Usa <strong>Carga masiva</strong>.</small>
                            </div>
                        </div>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-borrar-link" data-action="eliminar-pendiente" data-solo-edicion hidden><i class="fa fa-trash-o" aria-hidden="true"></i> Eliminar requerimiento</button>
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="submit" class="dcl-btn dcl-btn--primary">Guardar</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: ASIGNAR RESPONSABLE ============ -->
        <div class="dcl-modal" id="dcl-modal-asignar" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-asignar-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--sm">
                <form id="dcl-form-asignar" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-asignar-titulo">Asignar responsable</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <input type="hidden" name="id">
                        <p class="dcl-help" data-region="asignar-info"></p>
                        <div class="dcl-field">
                            <label for="dcl-fa-responsable">Responsable *</label>
                            <select id="dcl-fa-responsable" name="responsable" class="dcl-input" data-opciones="responsables" required>
                                <option value="">Selecciona…</option>
                            </select>
                        </div>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="submit" class="dcl-btn dcl-btn--primary">Asignar</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: CARGA MASIVA ============ -->
        <div class="dcl-modal" id="dcl-modal-masiva" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-masiva-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--lg">
                <header class="dcl-modal__head">
                    <h2 id="dcl-modal-masiva-titulo">Carga masiva de requerimientos</h2>
                    <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                </header>
                <div class="dcl-modal__body" data-region="masiva"></div>
                <footer class="dcl-modal__foot" data-region="masiva-foot"></footer>
            </div>
        </div>

        <!-- ============ MODAL: CONFIGURAR ACTA ============ -->
        <div class="dcl-modal" id="dcl-modal-acta" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-acta-titulo" hidden>
            <div class="dcl-modal__dialog">
                <form id="dcl-form-acta" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-acta-titulo">Generar acta de gestión</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <div class="dcl-tipo-acta" role="radiogroup" aria-label="Tipo de acta">
                            <label class="dcl-modelo">
                                <input type="radio" name="tipo" value="cliente" checked>
                                <span><strong>Para el cliente</strong><small class="dcl-help">Sin responsables, prioridades ni notas internas.</small></span>
                            </label>
                            <label class="dcl-modelo">
                                <input type="radio" name="tipo" value="interna">
                                <span><strong>Interna</strong><small class="dcl-help">Incluye responsable, cumplimiento y seguimiento completo.</small></span>
                            </label>
                        </div>
                        <div class="dcl-form-grid" style="margin-top:14px">
                            <div class="dcl-field">
                                <label for="dcl-ac-grupo">Grupo empresarial</label>
                                <select id="dcl-ac-grupo" name="grupo" class="dcl-input" data-opciones="grupos">
                                    <option value="">Todos</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ac-empresa">Empresa</label>
                                <select id="dcl-ac-empresa" name="empresa" class="dcl-input" data-empresas-de="dcl-ac-grupo">
                                    <option value="">Todas</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ac-resp">Encargado</label>
                                <select id="dcl-ac-resp" name="responsable" class="dcl-input" data-opciones="responsables">
                                    <option value="">Todos</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ac-estado">Requerimientos</label>
                                <select id="dcl-ac-estado" name="estado" class="dcl-input">
                                    <option value="">Todos</option>
                                    <option value="abiertos">Solo en curso</option>
                                    <option value="cerrados">Solo resueltos</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ac-desde">Desde *</label>
                                <input type="date" id="dcl-ac-desde" name="desde" class="dcl-input" required>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ac-hasta">Hasta *</label>
                                <input type="date" id="dcl-ac-hasta" name="hasta" class="dcl-input" required>
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-ac-obs">Observaciones del acta</label>
                                <textarea id="dcl-ac-obs" name="observaciones" class="dcl-input" rows="3" maxlength="1500" placeholder="Compromisos, acuerdos de la reunión…"></textarea>
                                <small class="dcl-help">Incluye los requerimientos cargados o cerrados dentro del periodo.</small>
                            </div>
                        </div>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="acta-excel"><i class="fa fa-file-excel-o" aria-hidden="true"></i> Descargar Excel</button>
                        <button type="submit" class="dcl-btn dcl-btn--primary"><i class="fa fa-file-pdf-o" aria-hidden="true"></i> Ver acta / PDF</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: NUEVO / EDITAR PROSPECTO ============ -->
        <div class="dcl-modal" id="dcl-modal-prospecto" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-prospecto-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--lg">
                <form id="dcl-form-prospecto" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-prospecto-titulo">Nuevo prospecto</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <input type="hidden" name="id">
                        <input type="hidden" name="grupo_id">
                        <h3 class="dcl-form-section">Empresa y contacto</h3>
                        <div class="dcl-form-grid">
                            <div class="dcl-field">
                                <label for="dcl-fr-empresa">Empresa *</label>
                                <input type="text" id="dcl-fr-empresa" name="empresa" class="dcl-input" maxlength="150" required>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-nit">NIT</label>
                                <input type="text" id="dcl-fr-nit" name="nit" class="dcl-input" maxlength="15" placeholder="900.123.456-7">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-contacto">Persona de contacto</label>
                                <input type="text" id="dcl-fr-contacto" name="contacto" class="dcl-input" maxlength="100">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-telefono">Teléfono</label>
                                <input type="tel" id="dcl-fr-telefono" name="telefono" class="dcl-input" maxlength="20">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-correo">Correo</label>
                                <input type="email" id="dcl-fr-correo" name="correo" class="dcl-input" maxlength="120">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-asesor">Asesor responsable *</label>
                                <input type="text" id="dcl-fr-asesor" name="asesor" class="dcl-input" list="dcl-lista-asesores" maxlength="80" autocomplete="off" required>
                                <datalist id="dcl-lista-asesores" data-opciones="asesores"></datalist>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-canal">Canal de origen *</label>
                                <select id="dcl-fr-canal" name="canal" class="dcl-input" data-opciones="canales" required>
                                    <option value="">Selecciona…</option>
                                </select>
                            </div>
                        </div>

                        <h3 class="dcl-form-section">Modelos de negocio de interés *</h3>
                        <div class="dcl-modelos" data-campo="modelos">
                            <label class="dcl-modelo">
                                <input type="checkbox" name="mod_afiliaciones" value="1">
                                <span><strong>Afiliaciones</strong></span>
                            </label>
                            <div class="dcl-modelo dcl-modelo--recobros">
                                <label>
                                    <input type="checkbox" name="mod_recobros" value="1" data-action="toggle-recobros">
                                    <span><strong>Recobros</strong></span>
                                </label>
                                <fieldset class="dcl-recobros-tipo" disabled>
                                    <legend>Modalidad (solo una)</legend>
                                    <label><input type="radio" name="recobros_tipo" value="Transaccional"> Transaccional</label>
                                    <label><input type="radio" name="recobros_tipo" value="Recaudo"> Recaudo</label>
                                </fieldset>
                            </div>
                            <label class="dcl-modelo">
                                <input type="checkbox" name="mod_software" value="1">
                                <span><strong>Software</strong></span>
                            </label>
                        </div>

                        <h3 class="dcl-form-section">Oportunidad y seguimiento</h3>
                        <div class="dcl-form-grid">
                            <div class="dcl-field">
                                <label for="dcl-fr-empleados">Número de empleados</label>
                                <input type="number" id="dcl-fr-empleados" name="empleados" class="dcl-input" min="0" max="1000000" step="1">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-valor">Valor estimado del contrato (COP)</label>
                                <input type="number" id="dcl-fr-valor" name="valor_estimado" class="dcl-input" min="0" step="1000">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-radicacion">Radicación proyectada al mes</label>
                                <input type="text" id="dcl-fr-radicacion" name="radicacion_mes" class="dcl-input" maxlength="60" placeholder="Ej. 4.500">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-contrato">Estado del contrato</label>
                                <select id="dcl-fr-contrato" name="estado_contrato" class="dcl-input" data-opciones="estadosContrato"></select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-etapa">Etapa *</label>
                                <select id="dcl-fr-etapa" name="etapa" class="dcl-input" data-opciones="etapas" required></select>
                                <small class="dcl-help" data-region="prob-etapa"></small>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-ultimo">Último contacto</label>
                                <input type="date" id="dcl-fr-ultimo" name="ultimo_contacto" class="dcl-input">
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fr-accion">Próxima acción</label>
                                <input type="text" id="dcl-fr-accion" name="proxima_accion" class="dcl-input" maxlength="200" placeholder="Ej. Enviar propuesta económica">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-proximo">Fecha de la próxima acción</label>
                                <input type="date" id="dcl-fr-proximo" name="proximo_seguimiento" class="dcl-input">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fr-bloq">Bloqueador / qué necesitamos</label>
                                <input type="text" id="dcl-fr-bloq" name="bloqueador" class="dcl-input" maxlength="200">
                            </div>
                            <div class="dcl-field dcl-field--full" data-motivo-perdida hidden>
                                <label for="dcl-fr-motivo">Motivo de pérdida *</label>
                                <input type="text" id="dcl-fr-motivo" name="motivo_perdida" class="dcl-input" maxlength="200">
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fr-obs">Observaciones</label>
                                <textarea id="dcl-fr-obs" name="observaciones" class="dcl-input" rows="3" maxlength="1000"></textarea>
                            </div>
                        </div>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="submit" class="dcl-btn dcl-btn--primary">Guardar prospecto</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: DETALLE DE REQUERIMIENTO ============ -->
        <div class="dcl-modal" id="dcl-modal-detalle" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-detalle-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--lg">
                <header class="dcl-modal__head">
                    <h2 id="dcl-modal-detalle-titulo">Detalle del requerimiento</h2>
                    <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                </header>
                <div class="dcl-modal__body" data-region="detalle"></div>
            </div>
        </div>

        <!-- ============ MODAL: EVENTO DE LA AGENDA (crear / editar) ============ -->
        <div class="dcl-modal" id="dcl-modal-evento" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-evento-titulo" hidden>
            <div class="dcl-modal__dialog">
                <form id="dcl-form-evento" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-evento-titulo">Nuevo evento</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <input type="hidden" name="id">
                        <div class="dcl-field">
                            <span class="dcl-field__label" id="dcl-ev-tipo-label">Tipo *</span>
                            <div class="dcl-ag-tipos" role="radiogroup" aria-labelledby="dcl-ev-tipo-label" data-campo="tipo">
<?php foreach ($tiposEvento as $i => $op) : ?>
                                <label class="dcl-ag-tipo"><input type="radio" name="tipo" value="<?= crm_e($op) ?>"<?= $i === 0 ? ' checked' : '' ?>><span><i class="fa <?= $iconosEvento[$op] ?? 'fa-calendar' ?>" aria-hidden="true"></i> <?= crm_e($op) ?></span></label>
<?php endforeach; ?>
                            </div>
                        </div>
                        <div class="dcl-field" style="margin-top:14px">
                            <label for="dcl-ev-titulo">Título *</label>
                            <input type="text" id="dcl-ev-titulo" name="titulo" class="dcl-input" maxlength="120" placeholder="Ej. Reunión mensual con GI GROUP">
                        </div>
                        <div class="dcl-ag-cuando" style="margin-top:14px">
                            <div class="dcl-field">
                                <label for="dcl-ev-fecha">Fecha *</label>
                                <input type="date" id="dcl-ev-fecha" name="fecha" class="dcl-input">
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ev-inicio">Desde *</label>
                                <select id="dcl-ev-inicio" name="inicio" class="dcl-input" data-opciones="horas"></select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ev-fin">Hasta *</label>
                                <select id="dcl-ev-fin" name="fin" class="dcl-input" data-opciones="horas"></select>
                            </div>
                        </div>
                        <div class="dcl-field" style="margin-top:14px">
                            <span class="dcl-field__label" id="dcl-ev-asist-label">Asistentes * <small class="dcl-help">quedan en la agenda de cada uno</small></span>
                            <div class="dcl-ag-personas" role="group" aria-labelledby="dcl-ev-asist-label" data-campo="asistentes" data-region="evento-asistentes"></div>
                        </div>
                        <div class="dcl-form-grid" style="margin-top:14px">
                            <div class="dcl-field">
                                <label for="dcl-ev-grupo">Cliente (opcional)</label>
                                <select id="dcl-ev-grupo" name="grupo_id" class="dcl-input" data-opciones="grupos">
                                    <option value="">Sin cliente</option>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-ev-empresa">Empresa</label>
                                <select id="dcl-ev-empresa" name="empresa_id" class="dcl-input" data-empresas-de="dcl-ev-grupo">
                                    <option value="">Todas / ninguna</option>
                                </select>
                            </div>
                        </div>
                        <div class="dcl-field" style="margin-top:14px">
                            <label for="dcl-ev-lugar">Lugar o enlace (opcional)</label>
                            <input type="text" id="dcl-ev-lugar" name="lugar" class="dcl-input" maxlength="300" placeholder="Ej. Teams, sala 2 o https://meet…">
                        </div>
                        <div class="dcl-field" style="margin-top:14px">
                            <label for="dcl-ev-nota">Nota (opcional)</label>
                            <textarea id="dcl-ev-nota" name="nota" class="dcl-input" rows="2" maxlength="2000" placeholder="Temas a tratar, qué preparar…"></textarea>
                        </div>
                        <div class="dcl-ag-choque" data-region="evento-choque" hidden></div>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-btn dcl-btn--ghost dcl-ag-eliminar" data-action="agenda-eliminar" hidden><i class="fa fa-trash" aria-hidden="true"></i> Eliminar</button>
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="submit" class="dcl-btn dcl-btn--primary" data-region="evento-guardar"><i class="fa fa-check" aria-hidden="true"></i> Guardar</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: DETALLE DE UN EVENTO ============ -->
        <div class="dcl-modal" id="dcl-modal-evento-ver" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-evento-ver-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--sm">
                <header class="dcl-modal__head">
                    <h2 id="dcl-modal-evento-ver-titulo">Evento</h2>
                    <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                </header>
                <div class="dcl-modal__body" data-region="evento-ver"></div>
                <footer class="dcl-modal__foot" data-region="evento-ver-foot"></footer>
            </div>
        </div>

        <!-- ============ MODAL: ELIMINAR REQUERIMIENTO (con motivo) ============ -->
        <div class="dcl-modal" id="dcl-modal-eliminar" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-eliminar-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--sm">
                <form id="dcl-form-eliminar" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-eliminar-titulo">Eliminar requerimiento</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <input type="hidden" name="id">
                        <div class="dcl-borrar__req" data-region="eliminar-info"></div>
                        <div class="dcl-field" style="margin-top:16px">
                            <span class="dcl-field__label" id="dcl-el-motivo-label">¿Por qué lo eliminas? *</span>
                            <div class="dcl-borrar__motivos" role="radiogroup" aria-labelledby="dcl-el-motivo-label" data-campo="motivo">
<?php foreach ($motivosEliminacion as $op) : ?>
                                <label><input type="radio" name="motivo" value="<?= crm_e($op) ?>"><span><?= crm_e($op) ?></span></label>
<?php endforeach; ?>
                            </div>
                        </div>
                        <div class="dcl-field" style="margin-top:14px">
                            <label for="dcl-el-detalle">Cuéntalo en pocas palabras *</label>
                            <textarea id="dcl-el-detalle" name="detalle" class="dcl-input" rows="3" maxlength="1000" placeholder="Ej. Es el mismo caso que REQ-1045, se cargó dos veces."></textarea>
                        </div>
                        <p class="dcl-borrar__nota"><i class="fa fa-history" aria-hidden="true"></i> Quedará en <strong>Historial › Requerimientos eliminados</strong> con el motivo, tu nombre y la fecha.</p>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="submit" class="dcl-btn dcl-btn--peligro"><i class="fa fa-trash-o" aria-hidden="true"></i> Eliminar</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: CERRAR CON EVIDENCIA ============ -->
        <div class="dcl-modal" id="dcl-modal-cierre" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-cierre-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--sm">
                <form id="dcl-form-cierre" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-cierre-titulo">Cerrar con evidencia</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <input type="hidden" name="id">
                        <p class="dcl-help" data-region="cierre-info"></p>
                        <div class="dcl-field">
                            <label for="dcl-fc-nota">¿Cómo se resolvió? *</label>
                            <textarea id="dcl-fc-nota" name="nota" class="dcl-input" rows="3" maxlength="1000" placeholder="Ej. Se radicó la afiliación y se envió el soporte de activo al cliente."></textarea>
                        </div>
                        <div class="dcl-field" style="margin-top:12px">
                            <label for="dcl-fc-evidencia">Soporte o evidencia</label>
                            <input type="file" id="dcl-fc-evidencia" name="evidencia" class="dcl-input dcl-input--file" accept=".pdf,.xlsx,.xls,.csv,.docx,.doc,.jpg,.jpeg,.png">
                            <small class="dcl-help">Opcional. PDF, Excel, Word o imagen de máximo 10 MB.</small>
                        </div>
                        <label class="dcl-check dcl-check--switch" style="margin-top:12px">
                            <input type="checkbox" name="visible_cliente" value="1" checked>
                            <span><i class="fa fa-eye" aria-hidden="true"></i> El cliente puede ver esta nota de cierre</span>
                        </label>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="submit" class="dcl-btn dcl-btn--success"><i class="fa fa-check" aria-hidden="true"></i> Cerrar requerimiento</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: ESCALAR ============ -->
        <div class="dcl-modal" id="dcl-modal-escalar" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-escalar-titulo" hidden>
            <div class="dcl-modal__dialog">
                <form id="dcl-form-escalar" novalidate>
                    <header class="dcl-modal__head">
                        <h2 id="dcl-modal-escalar-titulo">Escalar requerimiento</h2>
                        <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                    </header>
                    <div class="dcl-modal__body">
                        <input type="hidden" name="id">
                        <div data-region="escalar-info"></div>
                        <div class="dcl-form-grid" style="margin-top:14px">
                            <div class="dcl-field">
                                <label for="dcl-fe-nivel">Escalar a *</label>
                                <select id="dcl-fe-nivel" name="nivel" class="dcl-input">
<?php foreach ($nivelesEscalamiento as $i => $op) : ?>
                                    <option value="<?= crm_e($op) ?>">Nivel <?= $i + 2 ?> · <?= crm_e($op) ?></option>
<?php endforeach; ?>
                                </select>
                            </div>
                            <div class="dcl-field">
                                <label for="dcl-fe-motivo">Motivo *</label>
                                <select id="dcl-fe-motivo" name="motivo" class="dcl-input">
                                    <option value="">Selecciona…</option>
<?php foreach ($motivosEscalamiento as $op) : ?>
                                    <option><?= crm_e($op) ?></option>
<?php endforeach; ?>
                                </select>
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fe-hecho">¿Qué se ha hecho hasta ahora? *</label>
                                <textarea id="dcl-fe-hecho" name="hecho" class="dcl-input" rows="2" maxlength="1000"></textarea>
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fe-impacto">Impacto para el cliente</label>
                                <textarea id="dcl-fe-impacto" name="impacto" class="dcl-input" rows="2" maxlength="1000"></textarea>
                            </div>
                            <div class="dcl-field dcl-field--full">
                                <label for="dcl-fe-necesita">¿Qué se necesita del KAM o de Gerencia? *</label>
                                <textarea id="dcl-fe-necesita" name="necesita" class="dcl-input" rows="2" maxlength="1000"></textarea>
                            </div>
                        </div>
                        <small class="dcl-help">Nivel 2 (KAM): incumplimientos de ANS, reincidencias, Operaciones no responde o riesgo en la relación. Nivel 3 (Gerencia): riesgo de perder el cliente, incumplimiento contractual o bloqueo que compromete ingresos.</small>
                    </div>
                    <footer class="dcl-modal__foot">
                        <button type="button" class="dcl-btn dcl-btn--ghost" data-action="cerrar-modal">Cancelar</button>
                        <button type="submit" class="dcl-btn dcl-btn--primary"><i class="fa fa-level-up" aria-hidden="true"></i> Escalar</button>
                    </footer>
                </form>
            </div>
        </div>

        <!-- ============ MODAL: FICHA DEL CLIENTE ============ -->
        <div class="dcl-modal" id="dcl-modal-ficha" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-ficha-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--lg">
                <header class="dcl-modal__head">
                    <h2 id="dcl-modal-ficha-titulo">Ficha del cliente</h2>
                    <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar">&times;</button>
                </header>
                <div class="dcl-modal__body" data-region="ficha"></div>
            </div>
        </div>

        <!-- ============ MODAL: ACTA DE REUNIÓN ============ -->
        <div class="dcl-modal" id="dcl-modal-reunion" role="dialog" aria-modal="true" aria-labelledby="dcl-modal-reunion-titulo" hidden>
            <div class="dcl-modal__dialog dcl-modal__dialog--lg">
                <header class="dcl-modal__head">
                    <h2 id="dcl-modal-reunion-titulo">Acta de reunión</h2>
                    <button type="button" class="dcl-modal__close" data-action="cerrar-modal" aria-label="Cerrar (el borrador se conserva)">&times;</button>
                </header>
                <div class="dcl-modal__body" data-region="reunion"></div>
                <footer class="dcl-modal__foot" data-region="reunion-foot"></footer>
            </div>
        </div>

        <div class="dcl-reunion-aviso" data-region="reunion-aviso" role="status" hidden></div>
        <div class="dcl-toasts" aria-live="polite" aria-atomic="false" data-region="toasts"></div>
        </div>
    </main>

    <script type="module" src="assets/crm.js?v=<?= crm_version('assets/crm.js') ?>"></script>
</body>
</html>
