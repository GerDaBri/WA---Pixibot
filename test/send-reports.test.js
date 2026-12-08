const test = require('node:test');
const assert = require('node:assert/strict');

const {
    MAX_QUEUE,
    MAX_BATCH_BYTES,
    PERIODIC_INTERVAL_MS,
    RETRY_BASE_MS,
    RETRY_MAX_MS,
    STORE_KEYS,
    buildReport,
    decideOnResponse,
    takeBatch,
    createReportSender
} = require('../electron/send-reports');
const { brandFromPackageName, normalizeAppVersion } = require('../electron/app-identity');

// Contrato del servidor (licencias-server/report.php).
const REPORT_KEYS = ['brand', 'app_version', 'campaign_id', 'event', 'period_start', 'period_end', 'sent', 'failed', 'errors', 'auto_pauses', 'restriction'].sort();
const EVENTS = ['periodic', 'paused_restriction', 'paused_failures', 'paused_rate_limit', 'paused_session', 'paused_user', 'finished', 'stopped'];

function assertMatchesContract(report, nowS) {
    assert.deepEqual(Object.keys(report).sort(), REPORT_KEYS);
    assert.ok(['pixibot', 'elevatehub'].includes(report.brand));
    assert.match(report.app_version, /^\d+\.\d+\.\d+$/);
    assert.match(report.campaign_id, /^[A-Za-z0-9_-]{1,64}$/);
    assert.ok(EVENTS.includes(report.event), report.event);
    for (const field of ['sent', 'failed', 'auto_pauses', 'period_start', 'period_end']) {
        assert.ok(Number.isInteger(report[field]) && report[field] >= 0, field);
    }
    for (const field of ['sent', 'failed', 'auto_pauses']) assert.ok(report[field] <= 1000000, field);
    assert.ok(report.period_end >= report.period_start);
    assert.ok(report.period_start >= nowS - 30 * 86400);
    assert.equal(typeof report.restriction, 'boolean');
    assert.ok(Object.keys(report.errors).length <= 20);
    for (const [key, value] of Object.entries(report.errors)) {
        assert.match(key, /^[a-z0-9_-]{1,40}$/);
        assert.ok(Number.isInteger(value) && value >= 0);
    }
}

function memoryStore(initial = {}) {
    const data = new Map(Object.entries(initial));
    return {
        get: (key) => (data.has(key) ? JSON.parse(JSON.stringify(data.get(key))) : undefined),
        set: (key, value) => data.set(key, JSON.parse(JSON.stringify(value))),
        delete: (key) => data.delete(key),
        data
    };
}

function campaign(overrides = {}) {
    return {
        id: 'campaign-1733700000000',
        status: 'running',
        sent: 0,
        total: 100,
        failedCount: 0,
        skippedCount: 0,
        failedContacts: [],
        stats: { errorCounts: { restriction: 0, 'rate-limit': 0, 'session-closed': 0, timeout: 0, media: 0, other: 0 }, autoPauses: 0 },
        lastEvent: null,
        restriction: null,
        config: { campaignName: 'Promo', message: 'Hola {{nombre}}', supervisorNumbers: ['50499998888'] },
        ...overrides
    };
}

function harness({ responses = [], start = Date.UTC(2026, 11, 8, 18, 0, 0) } = {}) {
    let nowMs = start;
    const store = memoryStore();
    const calls = [];
    const timers = [];
    const sender = createReportSender({
        store,
        brand: 'pixibot',
        appVersion: '1.2.0',
        now: () => nowMs,
        send: async (payload) => {
            calls.push(JSON.parse(JSON.stringify(payload)));
            const next = responses.length > 0 ? responses.shift() : { status: 200, body: { success: true } };
            if (next instanceof Error) throw next;
            return next;
        },
        setTimer: (fn, ms) => { const handle = { fn, ms }; timers.push(handle); return handle; },
        clearTimer: (handle) => { const i = timers.indexOf(handle); if (i >= 0) timers.splice(i, 1); }
    });
    return {
        sender,
        store,
        calls,
        timers,
        advance: (ms) => { nowMs += ms; },
        nowS: () => Math.floor(nowMs / 1000)
    };
}

// ----------------------------------------------------------------------------
// Marca y versión
// ----------------------------------------------------------------------------

test('marca: sale del name de package.json, con pixibot por defecto', () => {
    assert.equal(brandFromPackageName('pixibot'), 'pixibot');
    assert.equal(brandFromPackageName('elevatehub'), 'elevatehub');
    assert.equal(brandFromPackageName('whatsapp-bot'), 'pixibot');
    assert.equal(brandFromPackageName(undefined), 'pixibot');
});

test('versión: queda en x.y.z', () => {
    assert.equal(normalizeAppVersion('1.2.0'), '1.2.0');
    assert.equal(normalizeAppVersion('1.2.0-beta.1'), '1.2.0');
    assert.equal(normalizeAppVersion('dev'), '0.0.0');
});

// ----------------------------------------------------------------------------
// Armado del resumen
// ----------------------------------------------------------------------------

test('resumen: cifras del período contra el último resumen, sin datos personales', () => {
    const nowS = 1765216800;
    const previous = {
        campaignId: 'campaign-1733700000000',
        at: nowS - 1800,
        counters: { sent: 100, failed: 2, errors: { timeout: 2 }, autoPauses: 0 }
    };
    const current = campaign({
        sent: 130,
        failedCount: 6,
        skippedCount: 1,
        failedContacts: [{ index: 5, numero: '50499998888', motivo: 'WhatsApp rechazó el mensaje' }],
        stats: { errorCounts: { restriction: 3, 'rate-limit': 0, 'session-closed': 0, timeout: 3, media: 0, other: 0 }, autoPauses: 1 },
        lastEvent: { type: 'paused_restriction', at: '2026-12-08T18:00:00.000Z' },
        restriction: { since: '2026-12-08T17:58:00.000Z', rejections: 3, pausedAt: '2026-12-08T18:00:00.000Z' }
    });
    const report = buildReport({ campaign: current, previous, event: 'paused_restriction', brand: 'pixibot', appVersion: '1.2.0', nowS });
    assertMatchesContract(report, nowS);
    assert.equal(report.sent, 30);
    assert.equal(report.failed, 5);
    assert.deepEqual(report.errors, { restriction: 3, timeout: 1, skipped: 1 });
    assert.equal(report.auto_pauses, 1);
    assert.equal(report.restriction, true);
    assert.equal(report.period_start, nowS - 1800);
    const text = JSON.stringify(report);
    for (const secret of ['50499998888', 'Hola', 'Promo', 'rechazó']) assert.ok(!text.includes(secret), secret);
});

test('resumen: campaña nueva para el registro arranca desde cero', () => {
    const nowS = 1765216800;
    const previous = { campaignId: 'campaign-otra', at: nowS - 999, counters: { sent: 500, failed: 9, errors: {}, autoPauses: 2 } };
    const report = buildReport({ campaign: campaign({ sent: 7 }), previous, event: 'finished', brand: 'pixibot', appVersion: '1.2.0', nowS });
    assert.equal(report.sent, 7);
    assert.equal(report.period_start, nowS);
});

test('resumen: cifras que bajan quedan en cero y las enormes en el tope', () => {
    const nowS = 1765216800;
    const previous = { campaignId: 'campaign-1733700000000', at: nowS - 60, counters: { sent: 50, failed: 0, errors: {}, autoPauses: 0 } };
    const report = buildReport({ campaign: campaign({ sent: 10, failedCount: 5e9 }), previous, event: 'stopped', brand: 'pixibot', appVersion: '1.2.0', nowS });
    assert.equal(report.sent, 0);
    assert.equal(report.failed, 1000000);
    assertMatchesContract(report, nowS);
});

test('resumen: un período de más de 30 días se recorta para que el servidor lo acepte', () => {
    const nowS = 1765216800;
    const previous = { campaignId: 'campaign-1733700000000', at: nowS - 60 * 86400, counters: { sent: 0, failed: 0, errors: {}, autoPauses: 0 } };
    const report = buildReport({ campaign: campaign(), previous, event: 'periodic', brand: 'pixibot', appVersion: '1.2.0', nowS });
    assertMatchesContract(report, nowS);
});

test('resumen: un id de campaña fuera del contrato no arma nada', () => {
    const report = buildReport({ campaign: campaign({ id: 'campaña con espacios' }), previous: null, event: 'finished', brand: 'pixibot', appVersion: '1.2.0', nowS: 1 });
    assert.equal(report, null);
});

// ----------------------------------------------------------------------------
// Respuestas del servidor, todas las ramas
// ----------------------------------------------------------------------------

test('respuesta: cada código lleva a su acción', () => {
    const base = RETRY_BASE_MS;
    assert.equal(decideOnResponse({ status: 200, body: { success: true } }, base).action, 'done');
    const partial = decideOnResponse({ status: 200, body: { success: true, saved: 1, rejected: [{ index: 1, error: 'invalid event' }] } }, base);
    assert.equal(partial.action, 'done', 'con 200 el lote entero sale de la cola');
    assert.deepEqual(partial.rejected, [{ index: 1, error: 'invalid event' }]);
    assert.equal(decideOnResponse({ status: 429, body: { retry_after: 86400 } }, base).delayMs, 86400 * 1000, 'el tope diario puede pedir esperar un día');
    assert.equal(decideOnResponse({ status: 429, body: { retry_after: 10 * 86400 } }, base).delayMs, 86400 * 1000);
    assert.equal(decideOnResponse({ status: 401 }, base).action, 'discard');
    assert.equal(decideOnResponse({ status: 403 }, base).action, 'discard');
    assert.equal(decideOnResponse({ status: 400, body: { error: 'reports[0]: invalid brand' } }, base).action, 'discard');
    assert.match(decideOnResponse({ status: 400, body: { error: 'reports[0]: invalid brand' } }, base).reason, /invalid brand/);
    assert.equal(decideOnResponse({ status: 413 }, base).action, 'discard');
    const rate = decideOnResponse({ status: 429, body: { retry_after: 42 } }, base);
    assert.equal(rate.action, 'retry');
    assert.equal(rate.delayMs, 42000);
    assert.equal(decideOnResponse({ status: 429, body: null, retryAfterHeader: '30' }, base).delayMs, 30000);
    for (const status of [404, 500, 502, 0]) {
        const decision = decideOnResponse({ status }, base);
        assert.equal(decision.action, 'retry', String(status));
        assert.ok(decision.delayMs >= RETRY_BASE_MS);
    }
    assert.equal(decideOnResponse({ networkError: true }, base).action, 'retry');
});

// ----------------------------------------------------------------------------
// Cola: eventos, periódicos, tope y envío
// ----------------------------------------------------------------------------

test('cola: un evento nuevo arma un resumen y repetirlo no duplica', async () => {
    const h = harness();
    const running = campaign({ sent: 3 });
    h.sender.onCampaignUpdate(running);
    assert.equal(h.sender.pendingCount(), 0, 'sin evento no hay resumen');

    const paused = campaign({ status: 'paused', sent: 10, lastEvent: { type: 'paused_user', at: '2026-12-08T18:05:00.000Z' } });
    h.sender.onCampaignUpdate(paused);
    h.sender.onCampaignUpdate(paused);
    h.sender.onCampaignUpdate({ ...paused, sent: 10 });
    assert.equal(h.sender.pendingCount(), 1);

    await h.sender.flush();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].reports.length, 1);
    assert.equal(h.calls[0].reports[0].event, 'paused_user');
    assert.equal(h.calls[0].reports[0].sent, 7, 'cuenta desde la primera vez que vio la campaña');
    assertMatchesContract(h.calls[0].reports[0], h.nowS());
    assert.equal(h.sender.pendingCount(), 0);
});

test('cola: cada evento distinto arma su resumen con las cifras desde el anterior', async () => {
    const h = harness();
    h.sender.onCampaignUpdate(campaign());
    h.advance(60000);
    h.sender.onCampaignUpdate(campaign({ status: 'paused', sent: 20, failedCount: 3, stats: { errorCounts: { restriction: 3 }, autoPauses: 1 }, lastEvent: { type: 'paused_restriction', at: 'a' }, restriction: { since: 'x', rejections: 3 } }));
    h.advance(60000);
    h.sender.onCampaignUpdate(campaign({ status: 'finished', sent: 50, failedCount: 3, stats: { errorCounts: { restriction: 3 }, autoPauses: 1 }, lastEvent: { type: 'finished', at: 'b' } }));
    assert.equal(h.sender.pendingCount(), 2);
    await h.sender.flush();
    const [first, second] = h.calls[0].reports;
    assert.deepEqual([first.event, first.sent, first.failed, first.restriction, first.auto_pauses], ['paused_restriction', 20, 3, true, 1]);
    assert.deepEqual([second.event, second.sent, second.failed, second.restriction, second.auto_pauses], ['finished', 30, 0, false, 0]);
    assert.deepEqual(second.errors, {});
});

test('cola: el periódico sale cada 30 minutos solo con la campaña corriendo', () => {
    const h = harness();
    const running = campaign({ sent: 1 });
    h.sender.onTick(running);
    assert.equal(h.sender.pendingCount(), 0, 'el primer minuto marca el inicio');
    h.advance(PERIODIC_INTERVAL_MS - 1000);
    h.sender.onTick(campaign({ sent: 40 }));
    assert.equal(h.sender.pendingCount(), 0, 'antes de 30 minutos no');
    h.advance(1000);
    h.sender.onTick(campaign({ sent: 41 }));
    assert.equal(h.sender.pendingCount(), 1);
    h.advance(PERIODIC_INTERVAL_MS);
    h.sender.onTick(campaign({ status: 'paused', sent: 60 }));
    assert.equal(h.sender.pendingCount(), 1, 'pausada no arma periódico');
    const queued = h.store.get(STORE_KEYS.queue)[0].report;
    assert.equal(queued.event, 'periodic');
    assert.equal(queued.sent, 40);
});

test('clase: el primer resumen de una campaña que el registro no conocía no cuenta lo histórico', async () => {
    const firstSightings = [
        ['nueva, en cero', { status: 'running', sent: 0, failedCount: 0, skippedCount: 0 }],
        ['restaurada de la versión anterior', { status: 'running', sent: 800, currentIndex: 1000, untrackedCount: 200 }],
        ['restaurada con fallidos', { status: 'running', sent: 500, failedCount: 30, skippedCount: 5, stats: { errorCounts: { restriction: 3, timeout: 27 }, autoPauses: 2 } }],
        ['restaurada y vista primero con un evento', { status: 'paused', sent: 800, failedCount: 4, lastEvent: { type: 'paused_session', at: 'p0' } }]
    ];
    const laterChanges = [
        ['sin cambios', {}],
        ['10 enviados más', { sent: 10 }],
        ['10 enviados y 2 fallidos más', { sent: 10, failedCount: 2 }]
    ];
    for (const [name, first] of firstSightings) {
        for (const [changeName, change] of laterChanges) {
            for (const via of ['evento', 'periódico']) {
                const h = harness();
                const base = campaign(first);
                h.sender.onCampaignUpdate(base);
                const next = campaign({
                    ...first,
                    status: 'running',
                    sent: base.sent + (change.sent || 0),
                    failedCount: (base.failedCount || 0) + (change.failedCount || 0)
                });
                if (via === 'evento') {
                    h.sender.onCampaignUpdate({ ...next, status: 'paused', lastEvent: { type: 'paused_user', at: `u-${name}` } });
                } else {
                    h.sender.onTick(next);
                    h.advance(PERIODIC_INTERVAL_MS);
                    h.sender.onTick(next);
                }
                await h.sender.flush();
                const reports = h.calls.flatMap(call => call.reports);
                const totalSent = reports.reduce((sum, r) => sum + r.sent, 0);
                const totalFailed = reports.reduce((sum, r) => sum + r.failed, 0);
                const label = `${name} / ${changeName} / ${via}`;
                assert.equal(totalSent, change.sent || 0, `${label}: enviados del período`);
                assert.equal(totalFailed, change.failedCount || 0, `${label}: fallidos del período`);
                for (const r of reports) assertMatchesContract(r, h.nowS());
            }
        }
    }
});

test('cola: con 200 y rechazados, el lote sale entero y queda una sola línea en el log', async () => {
    const lines = [];
    let nowMs = Date.UTC(2026, 11, 8, 18, 0, 0);
    const store = memoryStore();
    const sender = createReportSender({
        store, brand: 'pixibot', appVersion: '1.2.0', now: () => nowMs,
        log: { info: (m) => lines.push(['info', m]), warn: (m) => lines.push(['warn', m]) },
        send: async () => ({ status: 200, body: { success: true, saved: 1, rejected: [{ index: 1, error: 'invalid event' }] } }),
        setTimer: () => null, clearTimer: () => {}
    });
    sender.onCampaignUpdate(campaign());
    sender.onCampaignUpdate(campaign({ status: 'paused', sent: 1, lastEvent: { type: 'paused_user', at: 'a' } }));
    sender.onCampaignUpdate(campaign({ status: 'paused', sent: 2, lastEvent: { type: 'paused_session', at: 'b' } }));
    assert.equal(await sender.flush(), 'done');
    assert.equal(sender.pendingCount(), 0);
    const warnings = lines.filter(([level]) => level === 'warn');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][1], /guardó 1 de 2 .*rechazó 1: #1 invalid event/);
});

test('eventos: los que arma la campaña son los mismos que manda el resumen, incluida la pausa por sesión', () => {
    const { LAST_EVENT_TYPES } = require('../bot/utils/send-errors');
    assert.ok(LAST_EVENT_TYPES.includes('paused_session'));
    for (const type of LAST_EVENT_TYPES) {
        const h = harness();
        h.sender.onCampaignUpdate(campaign());
        h.sender.onCampaignUpdate(campaign({ status: 'paused', sent: 1, lastEvent: { type, at: 'x' } }));
        assert.equal(h.sender.pendingCount(), 1, type);
        assert.equal(h.store.get(STORE_KEYS.queue)[0].report.event, type);
    }
});

test('cola: nunca pasa de 50; se descartan los más viejos', () => {
    const h = harness({ responses: [] });
    for (let i = 0; i < 80; i++) {
        h.sender.onCampaignUpdate(campaign({ status: 'paused', sent: i, lastEvent: { type: 'paused_user', at: `t${i}` } }));
    }
    const queue = h.store.get(STORE_KEYS.queue);
    assert.equal(queue.length, MAX_QUEUE);
    assert.deepEqual(queue.map(item => item.qid), Array.from({ length: MAX_QUEUE }, (_, i) => 31 + i), 'quedan del 31.º al 80.º');
    assert.ok(queue.every(item => item.report.sent === 1), 'cada resumen lleva solo la diferencia');
});

test('cola: con el servidor en 404 queda en cola, espera 5 minutos o más y no crece de 50', async () => {
    const responses = Array.from({ length: 200 }, () => ({ status: 404, body: null }));
    const h = harness({ responses });
    for (let round = 0; round < 120; round++) {
        h.sender.onCampaignUpdate(campaign({ status: 'paused', sent: round, lastEvent: { type: 'paused_user', at: `r${round}` } }));
        await h.sender.flush();
        h.advance(60 * 1000);
    }
    assert.ok(h.sender.pendingCount() <= MAX_QUEUE);
    assert.equal(h.sender.pendingCount(), MAX_QUEUE);
    // 120 minutos con reintentos de 5, 10, 20, 40 y 60 minutos: como mucho 5 o 6 pedidos, nunca uno por minuto.
    assert.ok(h.calls.length <= 6, `pedidos: ${h.calls.length}`);
    assert.ok(h.store.get(STORE_KEYS.retryDelayMs) <= RETRY_MAX_MS);
});

test('cola: sin conexión queda en cola y sale cuando vuelve', async () => {
    const h = harness({ responses: [new Error('ECONNREFUSED'), { status: 200, body: { success: true } }] });
    h.sender.onCampaignUpdate(campaign({ status: 'finished', sent: 9, lastEvent: { type: 'finished', at: 'f' } }));
    assert.equal(await h.sender.flush(), 'retry');
    assert.equal(h.sender.pendingCount(), 1);
    assert.equal(await h.sender.flush(), 'waiting', 'antes de 5 minutos no reintenta');
    assert.equal(h.calls.length, 1);
    h.advance(RETRY_BASE_MS);
    assert.equal(await h.sender.flush(), 'done');
    assert.equal(h.sender.pendingCount(), 0);
});

test('cola: 401 y 403 descartan el lote sin reintentar en bucle', async () => {
    for (const status of [401, 403]) {
        const h = harness({ responses: [{ status, body: { error: 'x' } }] });
        h.sender.onCampaignUpdate(campaign({ status: 'stopped', lastEvent: { type: 'stopped', at: 's' } }));
        assert.equal(await h.sender.flush(), 'discard');
        assert.equal(h.sender.pendingCount(), 0);
        assert.equal(await h.sender.flush(), 'empty');
        assert.equal(h.calls.length, 1);
    }
});

test('cola: 400 descarta el lote y deja una línea en el registro', async () => {
    const lines = [];
    const store = memoryStore();
    const sender = createReportSender({
        store, brand: 'pixibot', appVersion: '1.2.0',
        send: async () => ({ status: 400, body: { error: 'reports[0]: invalid errors' } }),
        log: { info: (m) => lines.push(m), warn: (m) => lines.push(m) },
        setTimer: () => null, clearTimer: () => {}
    });
    sender.onCampaignUpdate(campaign({ status: 'stopped', lastEvent: { type: 'stopped', at: 's' } }));
    assert.equal(await sender.flush(), 'discard');
    assert.equal(sender.pendingCount(), 0);
    assert.equal(lines.filter(l => l.includes('invalid errors')).length, 1);
});

test('cola: 429 respeta retry_after y no cuenta como fallo', async () => {
    const h = harness({ responses: [{ status: 429, body: { retry_after: 45 } }, { status: 200, body: {} }] });
    h.sender.onCampaignUpdate(campaign({ status: 'paused', lastEvent: { type: 'paused_user', at: 'p' } }));
    assert.equal(await h.sender.flush(), 'retry');
    h.advance(44 * 1000);
    assert.equal(await h.sender.flush(), 'waiting');
    h.advance(1000);
    assert.equal(await h.sender.flush(), 'done');
});

test('cola: lo que se agrega mientras sale un lote no se pierde', async () => {
    let release;
    const store = memoryStore();
    const sender = createReportSender({
        store, brand: 'pixibot', appVersion: '1.2.0',
        send: () => new Promise((resolve) => { release = () => resolve({ status: 200, body: {} }); }),
        setTimer: () => null, clearTimer: () => {}
    });
    sender.onCampaignUpdate(campaign({ status: 'paused', lastEvent: { type: 'paused_user', at: '1' } }));
    const pending = sender.flush();
    sender.onCampaignUpdate(campaign({ status: 'finished', lastEvent: { type: 'finished', at: '2' } }));
    release();
    await pending;
    assert.equal(sender.pendingCount(), 1);
    assert.equal(store.get(STORE_KEYS.queue)[0].report.event, 'finished');
});

test('lote: no pasa de 50 resúmenes ni del tope de bytes', () => {
    const big = { brand: 'elevatehub', app_version: '10.20.30', campaign_id: 'c'.repeat(64), event: 'paused_rate_limit', period_start: 1765216800, period_end: 1765216800, sent: 999999, failed: 999999, errors: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`clave-de-error-${String(i).padStart(2, '0')}`.padEnd(40, 'x'), 999999])), auto_pauses: 999999, restriction: true };
    const queue = Array.from({ length: 50 }, (_, qid) => ({ qid, report: big }));
    const batch = takeBatch(queue);
    assert.ok(batch.length >= 1 && batch.length < 50);
    assert.ok(Buffer.byteLength(JSON.stringify({ reports: batch.map(i => i.report) })) <= MAX_BATCH_BYTES);
    const small = Array.from({ length: 60 }, (_, qid) => ({ qid, report: { event: 'periodic', sent: 1 } }));
    assert.equal(takeBatch(small).length, 50);
});

test('un error del almacén no rompe el aviso de progreso', () => {
    const sender = createReportSender({
        store: { get: () => { throw new Error('disco lleno'); }, set: () => { throw new Error('disco lleno'); } },
        brand: 'pixibot', appVersion: '1.2.0', send: async () => ({ status: 200 }),
        setTimer: () => null, clearTimer: () => {}
    });
    assert.doesNotThrow(() => sender.onCampaignUpdate(campaign({ lastEvent: { type: 'finished', at: 'x' } })));
    assert.doesNotThrow(() => sender.onTick(campaign()));
});
