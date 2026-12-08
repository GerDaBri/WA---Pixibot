/**
 * Resúmenes de envío que la app manda al servidor de licencias (POST /report).
 *
 * Un resumen lleva solo cifras: marca, versión, id de campaña, evento, período,
 * enviados, fallidos, conteo por tipo de error, pausas automáticas y si hay aviso
 * de restricción. Nunca números, nombres ni textos.
 *
 * Se arma uno por cada evento nuevo de la campaña (pausa, fin, detención) y uno
 * «periodic» cada 30 minutos mientras corre. Van a una cola persistida de hasta 50
 * y se mandan en lote. Nada de esto puede frenar ni romper el envío: los errores
 * se registran y se tragan aquí.
 *
 * No depende de Electron: el almacén, el transporte y el reloj se inyectan.
 */

const MAX_QUEUE = 50;
const MAX_BATCH_BYTES = 15000; // el servidor acepta hasta 16 KB por pedido
const MAX_COUNT = 1000000;
const MAX_ERROR_KEYS = 20;
const PERIODIC_INTERVAL_MS = 30 * 60 * 1000;
const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 60 * 60 * 1000;
const AFTER_SUCCESS_GAP_MS = 61 * 1000; // el servidor admite un pedido por minuto y dispositivo
const MAX_PERIOD_AGE_S = 29 * 86400; // el servidor rechaza períodos de más de 30 días

const MAX_RETRY_AFTER_S = 86400; // el tope diario del servidor puede pedir esperar hasta el día siguiente

const { normalizeAppVersion } = require('./app-identity');
const { LAST_EVENT_TYPES } = require('../bot/utils/send-errors');

const CAMPAIGN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ERROR_KEY_PATTERN = /^[a-z0-9_-]{1,40}$/;

const EVENT_TYPES = LAST_EVENT_TYPES;

const STORE_KEYS = Object.freeze({
    queue: 'queue',
    snapshot: 'snapshot',
    nextAttemptAt: 'nextAttemptAt',
    retryDelayMs: 'retryDelayMs',
    sequence: 'sequence'
});

function clampCount(value) {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return Math.min(MAX_COUNT, Math.floor(value));
}

function failedTotal(campaign) {
    return clampCount((campaign.failedCount || 0) + (campaign.skippedCount || 0));
}

/** Cifras acumuladas de la campaña que se comparan entre un resumen y el siguiente. */
function countersOf(campaign) {
    const errors = {};
    const source = campaign?.stats?.errorCounts;
    if (source && typeof source === 'object') {
        for (const [key, value] of Object.entries(source)) {
            if (ERROR_KEY_PATTERN.test(key)) errors[key] = clampCount(value);
        }
    }
    const skipped = clampCount(campaign?.skippedCount || 0);
    if (skipped > 0) errors.skipped = skipped;
    return {
        sent: clampCount(campaign?.sent || 0),
        failed: failedTotal(campaign || {}),
        errors,
        autoPauses: clampCount(campaign?.stats?.autoPauses || 0)
    };
}

function emptyCounters() {
    return { sent: 0, failed: 0, errors: {}, autoPauses: 0 };
}

function eventKey(lastEvent) {
    if (!lastEvent || typeof lastEvent !== 'object') return null;
    if (!EVENT_TYPES.includes(lastEvent.type) || typeof lastEvent.at !== 'string') return null;
    return `${lastEvent.type}@${lastEvent.at}`;
}

function errorsDelta(current, previous) {
    const delta = {};
    for (const [key, value] of Object.entries(current)) {
        const diff = value - (previous[key] || 0);
        if (diff > 0) delta[key] = clampCount(diff);
    }
    const keys = Object.keys(delta).slice(0, MAX_ERROR_KEYS);
    const limited = {};
    for (const key of keys) limited[key] = delta[key];
    return limited;
}

/**
 * Arma el resumen de un período: lo acumulado ahora menos lo del último resumen.
 * Devuelve null si el id de campaña no cumple el contrato.
 */
function buildReport({ campaign, previous, event, brand, appVersion, nowS }) {
    if (typeof campaign?.id !== 'string' || !CAMPAIGN_ID_PATTERN.test(campaign.id)) return null;
    const base = previous && previous.campaignId === campaign.id ? previous : null;
    const before = base ? base.counters : emptyCounters();
    const current = countersOf(campaign);
    const periodStart = Math.max(base ? base.at : nowS, nowS - MAX_PERIOD_AGE_S);
    return {
        brand,
        app_version: normalizeAppVersion(appVersion),
        campaign_id: campaign.id,
        event,
        period_start: Math.min(periodStart, nowS),
        period_end: nowS,
        sent: clampCount(current.sent - before.sent),
        failed: clampCount(current.failed - before.failed),
        errors: errorsDelta(current.errors, before.errors),
        auto_pauses: clampCount(current.autoPauses - before.autoPauses),
        restriction: !!(campaign.restriction && campaign.restriction.since)
    };
}

/** Los resúmenes que el servidor no guardó, con su motivo (200 con «rejected»). */
function rejectedOf(body) {
    if (!body || !Array.isArray(body.rejected)) return [];
    return body.rejected
        .filter(item => item && Number.isInteger(item.index))
        .slice(0, MAX_QUEUE)
        .map(item => ({ index: item.index, error: typeof item.error === 'string' ? item.error.slice(0, 80) : 'sin detalle' }));
}

function describeRejected(rejected) {
    return rejected.slice(0, 5).map(item => `#${item.index} ${item.error}`).join('; ') + (rejected.length > 5 ? '; …' : '');
}

/**
 * Decide qué hacer con un lote según la respuesta del servidor. Con 200 el lote
 * entero sale de la cola: lo rechazado no se arregla reintentándolo.
 * @returns {{ action: 'done'|'discard'|'retry', delayMs?: number, reason?: string }}
 */
function decideOnResponse(result, retryDelayMs) {
    if (!result || result.networkError) {
        return { action: 'retry', delayMs: retryDelayMs, reason: 'sin conexión' };
    }
    const { status, body } = result;
    if (status === 200) return { action: 'done', saved: body?.saved, rejected: rejectedOf(body) };
    if (status === 429) {
        const seconds = Number.isFinite(body?.retry_after) ? body.retry_after : Number(result.retryAfterHeader);
        const delayMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_S) * 1000 : AFTER_SUCCESS_GAP_MS;
        return { action: 'retry', delayMs, reason: 'el servidor pidió esperar', keepBackoff: true };
    }
    if (status === 401 || status === 403) return { action: 'discard', reason: `sin autorización (${status})` };
    if (status === 400 || status === 413) {
        const detail = typeof body?.error === 'string' ? body.error.slice(0, 200) : 'sin detalle';
        return { action: 'discard', reason: `rechazado (${status}): ${detail}` };
    }
    return { action: 'retry', delayMs: retryDelayMs, reason: `respuesta ${status}` };
}

/** Toma de la cola, en orden, lo que entra en un pedido (cantidad y bytes). */
function takeBatch(queue) {
    const batch = [];
    for (const item of queue) {
        if (batch.length >= MAX_QUEUE) break;
        const candidate = [...batch, item];
        const size = Buffer.byteLength(JSON.stringify({ reports: candidate.map(entry => entry.report) }));
        if (size > MAX_BATCH_BYTES && batch.length > 0) break;
        batch.push(item);
    }
    return batch;
}

/**
 * @param {object} options
 * @param {{get: Function, set: Function}} options.store - almacén persistido
 * @param {(payload: object) => Promise<object>} options.send - POST /report; devuelve
 *        { status, body, retryAfterHeader } o { networkError: true }
 * @param {string} options.brand
 * @param {string} options.appVersion
 * @param {() => number} [options.now] - milisegundos
 * @param {{info: Function, warn: Function}} [options.log]
 * @param {(fn: Function, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 */
function createReportSender(options) {
    const {
        store,
        send,
        brand,
        appVersion,
        now = () => Date.now(),
        log = { info: () => {}, warn: () => {} },
        setTimer = (fn, ms) => {
            const handle = setTimeout(fn, ms);
            if (handle && typeof handle.unref === 'function') handle.unref();
            return handle;
        },
        clearTimer = (handle) => clearTimeout(handle)
    } = options;

    let inFlight = null;
    let timer = null;

    function readQueue() {
        const queue = store.get(STORE_KEYS.queue);
        return Array.isArray(queue) ? queue.filter(item => item && typeof item.qid === 'number' && item.report) : [];
    }

    // El aviso de progreso llega por cada contacto: el último resumen se guarda en
    // memoria para no leer el archivo del almacén cada vez.
    let cachedSnapshot;

    function readSnapshot() {
        if (cachedSnapshot !== undefined) return cachedSnapshot;
        const snapshot = store.get(STORE_KEYS.snapshot);
        if (!snapshot || typeof snapshot.campaignId !== 'string' || !Number.isFinite(snapshot.at)) {
            cachedSnapshot = null;
            return null;
        }
        cachedSnapshot = {
            campaignId: snapshot.campaignId,
            at: snapshot.at,
            counters: { ...emptyCounters(), ...(snapshot.counters || {}) },
            lastEventKey: typeof snapshot.lastEventKey === 'string' ? snapshot.lastEventKey : null
        };
        return cachedSnapshot;
    }

    function writeSnapshot(snapshot) {
        store.set(STORE_KEYS.snapshot, snapshot);
        cachedSnapshot = snapshot;
    }

    function nextQid() {
        const value = (Number(store.get(STORE_KEYS.sequence)) || 0) + 1;
        store.set(STORE_KEYS.sequence, value);
        return value;
    }

    function enqueue(report) {
        const queue = readQueue();
        queue.push({ qid: nextQid(), report });
        const dropped = Math.max(0, queue.length - MAX_QUEUE);
        if (dropped > 0) {
            queue.splice(0, dropped);
            log.warn(`send-reports: cola llena, se descartaron ${dropped} resúmenes viejos`);
        }
        store.set(STORE_KEYS.queue, queue);
    }

    function record(campaign, event, key) {
        const nowS = Math.floor(now() / 1000);
        const previous = readSnapshot();
        const report = buildReport({ campaign, previous, event, brand, appVersion, nowS });
        if (!report) return false;
        enqueue(report);
        writeSnapshot({
            campaignId: campaign.id,
            at: nowS,
            counters: countersOf(campaign),
            lastEventKey: key ?? (previous && previous.campaignId === campaign.id ? previous.lastEventKey : null)
        });
        return true;
    }

    function ensureBaseline(campaign) {
        const snapshot = readSnapshot();
        if (snapshot && snapshot.campaignId === campaign.id) return snapshot;
        // Campaña que el registro no conocía: el período empieza ahora y desde sus
        // cifras actuales. Una campaña nueva está en cero; una restaurada de una versión
        // anterior no debe contar lo histórico como enviado en este período.
        const fresh = {
            campaignId: campaign.id,
            at: Math.floor(now() / 1000),
            counters: countersOf(campaign),
            lastEventKey: null
        };
        writeSnapshot(fresh);
        return fresh;
    }

    function scheduleFlush(delayMs) {
        if (timer) clearTimer(timer);
        timer = setTimer(() => {
            timer = null;
            void flush();
        }, Math.max(0, delayMs));
    }

    /**
     * Llamarlo en cada aviso de progreso: solo trabaja cuando aparece un evento nuevo.
     */
    function onCampaignUpdate(campaign) {
        try {
            if (!campaign || typeof campaign.id !== 'string' || !CAMPAIGN_ID_PATTERN.test(campaign.id)) return;
            const key = eventKey(campaign.lastEvent);
            const snapshot = readSnapshot();
            const sameCampaign = snapshot && snapshot.campaignId === campaign.id;
            if (!key) {
                if (!sameCampaign && campaign.status === 'running') ensureBaseline(campaign);
                return;
            }
            if (sameCampaign && snapshot.lastEventKey === key) return;
            if (!sameCampaign) ensureBaseline(campaign);
            if (record(campaign, campaign.lastEvent.type, key)) {
                scheduleFlush(0);
            }
        } catch (error) {
            log.warn(`send-reports: no se pudo armar el resumen: ${error.message}`);
        }
    }

    /** Llamarlo cada minuto: arma el «periodic» cuando pasaron 30 minutos con la campaña corriendo. */
    function onTick(campaign) {
        try {
            if (!campaign || campaign.status !== 'running') return;
            if (typeof campaign.id !== 'string' || !CAMPAIGN_ID_PATTERN.test(campaign.id)) return;
            const snapshot = ensureBaseline(campaign);
            const elapsedMs = now() - snapshot.at * 1000;
            if (elapsedMs < PERIODIC_INTERVAL_MS) return;
            if (record(campaign, 'periodic', null)) scheduleFlush(0);
        } catch (error) {
            log.warn(`send-reports: no se pudo armar el resumen periódico: ${error.message}`);
        }
    }

    async function flushOnce() {
        const queue = readQueue();
        if (queue.length === 0) return 'empty';
        const nextAttemptAt = Number(store.get(STORE_KEYS.nextAttemptAt)) || 0;
        const waitMs = nextAttemptAt - now();
        if (waitMs > 0) {
            scheduleFlush(waitMs);
            return 'waiting';
        }

        const batch = takeBatch(queue);
        const retryDelayMs = Math.min(RETRY_MAX_MS, Math.max(RETRY_BASE_MS, Number(store.get(STORE_KEYS.retryDelayMs)) || RETRY_BASE_MS));
        let result;
        try {
            result = await send({ reports: batch.map(item => item.report) });
        } catch (error) {
            result = { networkError: true, error };
        }
        const decision = decideOnResponse(result, retryDelayMs);
        const sentIds = new Set(batch.map(item => item.qid));

        if (decision.action === 'done' || decision.action === 'discard') {
            store.set(STORE_KEYS.queue, readQueue().filter(item => !sentIds.has(item.qid)));
            store.set(STORE_KEYS.retryDelayMs, RETRY_BASE_MS);
            store.set(STORE_KEYS.nextAttemptAt, now() + AFTER_SUCCESS_GAP_MS);
            if (decision.action === 'done' && decision.rejected.length > 0) {
                log.warn(`send-reports: el servidor guardó ${Number.isInteger(decision.saved) ? decision.saved : batch.length - decision.rejected.length} de ${batch.length} resúmenes y rechazó ${decision.rejected.length}: ${describeRejected(decision.rejected)}`);
            } else if (decision.action === 'done') {
                log.info(`send-reports: ${batch.length} resúmenes enviados`);
            } else {
                log.warn(`send-reports: se descartaron ${batch.length} resúmenes, ${decision.reason}`);
            }
            if (readQueue().length > 0) scheduleFlush(AFTER_SUCCESS_GAP_MS);
            return decision.action;
        }

        store.set(STORE_KEYS.nextAttemptAt, now() + decision.delayMs);
        if (!decision.keepBackoff) {
            store.set(STORE_KEYS.retryDelayMs, Math.min(RETRY_MAX_MS, retryDelayMs * 2));
        }
        log.info(`send-reports: ${batch.length} resúmenes quedan en cola (${decision.reason}); próximo intento en ${Math.round(decision.delayMs / 1000)} s`);
        scheduleFlush(decision.delayMs);
        return 'retry';
    }

    /** Manda lo pendiente si corresponde. Nunca rechaza. */
    function flush() {
        if (inFlight) return inFlight;
        inFlight = flushOnce()
            .catch((error) => {
                log.warn(`send-reports: error al enviar resúmenes: ${error.message}`);
                return 'error';
            })
            .finally(() => { inFlight = null; });
        return inFlight;
    }

    function stop() {
        if (timer) clearTimer(timer);
        timer = null;
    }

    return {
        onCampaignUpdate,
        onTick,
        flush,
        stop,
        pendingCount: () => readQueue().length
    };
}

module.exports = {
    MAX_QUEUE,
    MAX_BATCH_BYTES,
    PERIODIC_INTERVAL_MS,
    RETRY_BASE_MS,
    RETRY_MAX_MS,
    AFTER_SUCCESS_GAP_MS,
    STORE_KEYS,
    buildReport,
    countersOf,
    decideOnResponse,
    takeBatch,
    createReportSender
};
