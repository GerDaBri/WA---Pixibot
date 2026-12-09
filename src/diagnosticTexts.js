/**
 * Qué lee el cliente cuando el diagnóstico no se pudo enviar, por tipo de fallo.
 * Solo los fallos pasajeros invitan a probar de nuevo; los que no se arreglan
 * solos piden avisar a soporte.
 */
const DIAGNOSTIC_FAILURE_TEXTS = {
    offline: {
        title: 'No se pudo conectar con el servidor.',
        detail: 'Revisá tu internet y probá de nuevo. Lo que escribiste no se perdió.',
        canRetry: true
    },
    unauthorized: {
        title: 'No se pudo validar la licencia de este equipo.',
        detail: 'Revisá tu licencia en «Ver Licencia» y probá de nuevo. Lo que escribiste no se perdió.',
        canRetry: true
    },
    rate_limited: {
        title: 'Ya se mandaron varios diagnósticos hoy.',
        detail: 'Probá de nuevo más tarde. Lo que escribiste no se perdió.',
        canRetry: true
    },
    too_large: {
        title: 'No se pudo guardar el diagnóstico.',
        detail: 'Avisá a soporte.',
        canRetry: false
    },
    storage: {
        title: 'No se pudo guardar el diagnóstico.',
        detail: 'Avisá a soporte.',
        canRetry: false
    },
    server: {
        title: 'El servidor no pudo recibir el diagnóstico.',
        detail: 'Probá de nuevo en unos minutos. Lo que escribiste no se perdió.',
        canRetry: true
    }
};

function diagnosticFailureText(kind) {
    return DIAGNOSTIC_FAILURE_TEXTS[kind] || DIAGNOSTIC_FAILURE_TEXTS.server;
}

module.exports = { DIAGNOSTIC_FAILURE_TEXTS, diagnosticFailureText };
