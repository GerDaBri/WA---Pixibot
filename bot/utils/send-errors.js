/**
 * Clasificación de errores de envío, regla de bloqueo por restricción de WhatsApp
 * y contadores de la campaña.
 *
 * Módulo puro: no toca estado global, ni disco, ni el reloj salvo como valor por
 * defecto. Lo usan el lazo de envío (bot/whatsapp-logic.js) y el simulador de logs
 * (scripts/simular-logs.js), así que la regla vive en un solo lugar.
 */

const ERROR_CLASSES = Object.freeze({
    RESTRICTION: 'restriction',
    RATE_LIMIT: 'rate-limit',
    SESSION_CLOSED: 'session-closed',
    TIMEOUT: 'timeout',
    MEDIA: 'media',
    OTHER: 'other'
});

const ERROR_CLASS_LIST = Object.freeze(Object.values(ERROR_CLASSES));

const ERROR_REASONS = Object.freeze({
    [ERROR_CLASSES.RESTRICTION]: 'WhatsApp rechazó el mensaje',
    [ERROR_CLASSES.RATE_LIMIT]: 'WhatsApp limitó los envíos',
    [ERROR_CLASSES.SESSION_CLOSED]: 'Se perdió la conexión con WhatsApp',
    [ERROR_CLASSES.TIMEOUT]: 'Sin confirmación de WhatsApp',
    [ERROR_CLASSES.MEDIA]: 'No se confirmó el envío del archivo adjunto',
    [ERROR_CLASSES.OTHER]: 'Otro error'
});

const SKIP_REASONS = Object.freeze({
    NOT_ON_WHATSAPP: 'El número no tiene WhatsApp',
    INVALID_NUMBER: 'Número inválido o vacío'
});

/** El envío quedó en curso cuando la app se cerró: no se reenvía para no duplicarlo. */
const UNCONFIRMED_SEND_REASON = 'Sin confirmación: revisalo en el teléfono';

const LAST_EVENT_TYPES = Object.freeze([
    'paused_restriction',
    'paused_failures',
    'paused_rate_limit',
    'paused_session',
    'paused_user',
    'finished',
    'stopped'
]);

const RESTRICTION_STREAK_TO_PAUSE = 3;
const MAX_FAILED_CONTACTS = 20000;

// ----------------------------------------------------------------------------
// Clasificación
// ----------------------------------------------------------------------------

function errorText(error) {
    if (error === undefined || error === null) return '';
    if (typeof error === 'string') return error.toLowerCase();
    if (typeof error !== 'object') return '';
    return typeof error.message === 'string' ? error.message.toLowerCase() : '';
}

function statusCodeOf(error) {
    if (!error || typeof error !== 'object') return undefined;
    return error.output?.statusCode ?? error.data?.statusCode ?? error.statusCode;
}

function isRestrictionError(error) {
    if (error && typeof error === 'object' && error.restricted === true) return true;
    return errorText(error).includes('bad-request');
}

function isRateLimitError(error) {
    if (!error) return false;
    if (typeof error === 'object' && error.rateLimited === true) return true;
    if (statusCodeOf(error) === 429) return true;
    const message = errorText(error);
    return message.includes('rate-overlimit') ||
           message.includes('rate overlimit') ||
           message.includes('rate limit') ||
           message.includes('rate-limit') ||
           message.includes('too many requests');
}

function isSessionClosedError(error) {
    if (error && typeof error === 'object' && error.sessionClosed === true) return true;
    const message = errorText(error);
    return message.includes('session closed') ||
           message.includes('connection closed') ||
           message.includes('not connected') ||
           message.includes('socket closed');
}

function isMediaError(error) {
    if (error && typeof error === 'object' && error.mediaTimeout === true) return true;
    const message = errorText(error);
    return message.startsWith('media_timeout') || message.includes('media upload failed');
}

function isTimeoutError(error) {
    if (error && typeof error === 'object' && error.isTimeout === true) return true;
    const message = errorText(error);
    return message.includes('timeout') || message.includes('timed out');
}

/**
 * Devuelve la clase de un error de envío. El orden importa: un timeout de
 * multimedia también dice «timeout», y debe quedar como multimedia.
 */
function classifySendError(error) {
    if (error && typeof error === 'object' && ERROR_CLASS_LIST.includes(error.errorClass)) {
        return error.errorClass;
    }
    if (isRestrictionError(error)) return ERROR_CLASSES.RESTRICTION;
    if (isRateLimitError(error)) return ERROR_CLASSES.RATE_LIMIT;
    if (isSessionClosedError(error)) return ERROR_CLASSES.SESSION_CLOSED;
    if (isMediaError(error)) return ERROR_CLASSES.MEDIA;
    if (isTimeoutError(error)) return ERROR_CLASSES.TIMEOUT;
    return ERROR_CLASSES.OTHER;
}

function reasonFor(errorClass) {
    return ERROR_REASONS[errorClass] || ERROR_REASONS[ERROR_CLASSES.OTHER];
}

// ----------------------------------------------------------------------------
// Regla de bloqueo
// ----------------------------------------------------------------------------

function emptyStreak() {
    return { count: 0, since: null };
}

function isActiveRestriction(restriction) {
    return !!restriction && typeof restriction === 'object' && typeof restriction.since === 'string' && restriction.since.length > 0;
}

function nonNegativeInt(value) {
    return Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizeRestriction(restriction) {
    if (!isActiveRestriction(restriction)) return null;
    return {
        since: restriction.since,
        rejections: nonNegativeInt(restriction.rejections),
        pausedAt: typeof restriction.pausedAt === 'string' ? restriction.pausedAt : null
    };
}

function normalizeStreak(streak) {
    const count = streak && typeof streak === 'object' ? nonNegativeInt(streak.count) : 0;
    if (count === 0) return emptyStreak();
    return { count, since: typeof streak.since === 'string' ? streak.since : null };
}

/** Estado inicial de la regla: sin aviso y sin racha. */
function createRestrictionState() {
    return { restriction: null, restrictionStreak: emptyStreak() };
}

function normalizeRestrictionState(state) {
    const restriction = normalizeRestriction(state?.restriction);
    return {
        restriction,
        restrictionStreak: restriction ? emptyStreak() : normalizeStreak(state?.restrictionStreak)
    };
}

/**
 * Decide qué hacer después de un envío fallido.
 *
 * - Sin aviso activo: cada `restriction` suma a la racha; al llegar a 3 se pausa y
 *   se guarda el aviso. Los otros errores no cortan la racha ni suman: la racha
 *   solo la corta un envío exitoso.
 * - Con aviso activo: alcanza un `restriction` para pausar.
 *
 * @param {object} state - { restriction, restrictionStreak }
 * @param {string} errorClass - una de ERROR_CLASSES
 * @param {string} [now] - ISO del momento del rechazo
 * @returns {{ pause: boolean, reason: (null|'restriction'|'restriction-active'), state: object }}
 */
function decideAfterSendError(state, errorClass, now = new Date().toISOString()) {
    const current = normalizeRestrictionState(state);

    if (errorClass !== ERROR_CLASSES.RESTRICTION) {
        return { pause: false, reason: null, state: current };
    }

    if (current.restriction) {
        return {
            pause: true,
            reason: 'restriction-active',
            state: {
                restriction: {
                    since: current.restriction.since,
                    rejections: current.restriction.rejections + 1,
                    pausedAt: now
                },
                restrictionStreak: emptyStreak()
            }
        };
    }

    const count = current.restrictionStreak.count + 1;
    const since = current.restrictionStreak.since || now;

    if (count >= RESTRICTION_STREAK_TO_PAUSE) {
        return {
            pause: true,
            reason: 'restriction',
            state: {
                restriction: { since, rejections: count, pausedAt: now },
                restrictionStreak: emptyStreak()
            }
        };
    }

    return {
        pause: false,
        reason: null,
        state: { restriction: null, restrictionStreak: { count, since } }
    };
}

/**
 * Después de un envío exitoso el aviso se borra y la racha vuelve a cero.
 * @returns {{ cleared: boolean, state: object }}
 */
function decideAfterSendSuccess(state) {
    const current = normalizeRestrictionState(state);
    return {
        cleared: current.restriction !== null,
        state: createRestrictionState()
    };
}

// ----------------------------------------------------------------------------
// Contadores de la campaña
// ----------------------------------------------------------------------------

function createEmptyErrorCounts() {
    const counts = {};
    for (const errorClass of ERROR_CLASS_LIST) counts[errorClass] = 0;
    return counts;
}

function createEmptyStats() {
    return { errorCounts: createEmptyErrorCounts(), autoPauses: 0 };
}

/** Contadores de una campaña nueva. */
function createCampaignCounters() {
    return {
        untrackedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        failedContacts: [],
        stats: createEmptyStats(),
        lastEvent: null,
        pendingSend: null,
        ...createRestrictionState()
    };
}

function normalizePendingSend(pending) {
    if (!pending || typeof pending !== 'object' || !Number.isInteger(pending.index) || pending.index < 0) return null;
    return { index: pending.index, numero: String(pending.numero ?? '') };
}

function normalizeStats(stats) {
    const normalized = createEmptyStats();
    if (!stats || typeof stats !== 'object') return normalized;
    const counts = stats.errorCounts && typeof stats.errorCounts === 'object' ? stats.errorCounts : {};
    for (const errorClass of ERROR_CLASS_LIST) {
        normalized.errorCounts[errorClass] = nonNegativeInt(counts[errorClass]);
    }
    normalized.autoPauses = nonNegativeInt(stats.autoPauses);
    return normalized;
}

function normalizeLastEvent(lastEvent) {
    if (!lastEvent || typeof lastEvent !== 'object') return null;
    if (!LAST_EVENT_TYPES.includes(lastEvent.type) || typeof lastEvent.at !== 'string') return null;
    return { type: lastEvent.type, at: lastEvent.at };
}

function normalizeFailedContacts(list) {
    if (!Array.isArray(list)) return [];
    return list
        .filter(entry => entry && typeof entry === 'object' && Number.isInteger(entry.index) && typeof entry.motivo === 'string')
        .slice(0, MAX_FAILED_CONTACTS)
        .map(entry => ({ index: entry.index, numero: String(entry.numero ?? ''), motivo: entry.motivo }));
}

/**
 * Contactos procesados sin detalle de resultado: los que una versión anterior de
 * la app pasó sin contar fallidos ni omitidos. No son enviados ni fallidos.
 * Se calcula una sola vez, al restaurar un estado que no trae los contadores, y
 * después se conserva tal cual.
 */
function untrackedFrom(source) {
    if (Number.isInteger(source.untrackedCount) && source.untrackedCount >= 0) return source.untrackedCount;
    if ('failedCount' in source || 'skippedCount' in source) return 0;
    const config = source.config && typeof source.config === 'object' ? source.config : {};
    const processed = nonNegativeInt(config.currentIndex) || nonNegativeInt(source.currentIndex);
    return Math.max(0, processed - nonNegativeInt(source.sent));
}

/**
 * Contadores tomados de un estado persistido (electron-store). Lo que no tenga
 * la forma esperada vuelve a su valor inicial en lugar de romper la reanudación.
 */
function restoreCampaignCounters(persisted) {
    const source = persisted && typeof persisted === 'object' ? persisted : {};
    return {
        untrackedCount: untrackedFrom(source),
        failedCount: nonNegativeInt(source.failedCount),
        skippedCount: nonNegativeInt(source.skippedCount),
        failedContacts: normalizeFailedContacts(source.failedContacts),
        stats: normalizeStats(source.stats),
        lastEvent: normalizeLastEvent(source.lastEvent),
        pendingSend: normalizePendingSend(source.pendingSend),
        ...normalizeRestrictionState(source)
    };
}

/**
 * Agrega un contacto no entregado a la lista, respetando el tope.
 * @returns {boolean} true si se agregó
 */
function pushFailedContact(list, entry) {
    if (!Array.isArray(list) || list.length >= MAX_FAILED_CONTACTS) return false;
    list.push({ index: entry.index, numero: String(entry.numero ?? ''), motivo: entry.motivo });
    return true;
}

module.exports = {
    ERROR_CLASSES,
    ERROR_CLASS_LIST,
    ERROR_REASONS,
    SKIP_REASONS,
    UNCONFIRMED_SEND_REASON,
    LAST_EVENT_TYPES,
    RESTRICTION_STREAK_TO_PAUSE,
    MAX_FAILED_CONTACTS,
    classifySendError,
    reasonFor,
    isRestrictionError,
    isRateLimitError,
    isSessionClosedError,
    isMediaError,
    isTimeoutError,
    createRestrictionState,
    decideAfterSendError,
    decideAfterSendSuccess,
    createEmptyStats,
    createCampaignCounters,
    restoreCampaignCounters,
    pushFailedContact
};
