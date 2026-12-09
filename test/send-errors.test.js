const test = require('node:test');
const assert = require('node:assert/strict');

const {
    ERROR_CLASSES,
    ERROR_CLASS_LIST,
    ERROR_REASONS,
    RESTRICTION_STREAK_TO_PAUSE,
    MAX_FAILED_CONTACTS,
    classifySendError,
    reasonFor,
    createRestrictionState,
    decideAfterSendError,
    decideAfterSendSuccess,
    createCampaignCounters,
    restoreCampaignCounters,
    pushFailedContact
} = require('../bot/utils/send-errors');

const { RESTRICTION, RATE_LIMIT, SESSION_CLOSED, TIMEOUT, MEDIA, OTHER } = ERROR_CLASSES;

function withProps(message, props) {
    return Object.assign(new Error(message), props);
}

// ----------------------------------------------------------------------------
// Clasificación
// ----------------------------------------------------------------------------

const classificationCases = [
    // restriction: cualquier mensaje que contenga bad-request, sin importar mayúsculas
    ['Error con bad-request', new Error('bad-request'), RESTRICTION],
    ['Error con Bad-Request en mayúsculas', new Error('Bad-Request'), RESTRICTION],
    ['Error final del reintento', new Error('Failed to send message after 1 attempts: bad-request'), RESTRICTION],
    ['Error final marcado RESTRICTED', new Error('RESTRICTED: BAD-REQUEST'), RESTRICTION],
    ['Bandera restricted sin mensaje', withProps('', { restricted: true }), RESTRICTION],
    ['bad-request con statusCode 400', withProps('bad-request', { output: { statusCode: 400 } }), RESTRICTION],
    ['string suelto', 'bad-request', RESTRICTION],

    // rate-limit
    ['rate-overlimit', new Error('rate-overlimit'), RATE_LIMIT],
    ['Rate Limit con mayúsculas', new Error('Rate Limit exceeded'), RATE_LIMIT],
    ['too many requests', new Error('Too Many Requests'), RATE_LIMIT],
    ['output.statusCode 429 sin mensaje', withProps('', { output: { statusCode: 429 } }), RATE_LIMIT],
    ['data.statusCode 429', withProps('x', { data: { statusCode: 429 } }), RATE_LIMIT],
    ['statusCode 429 en objeto sin mensaje', { statusCode: 429 }, RATE_LIMIT],
    ['bandera rateLimited', withProps('RATE_LIMITED: whatever', { rateLimited: true }), RATE_LIMIT],

    // session-closed
    ['Connection Closed', new Error('Connection Closed'), SESSION_CLOSED],
    ['SESSION_CLOSED final', new Error('SESSION_CLOSED: Connection Closed'), SESSION_CLOSED],
    ['not connected', new Error('WhatsApp client is not connected'), SESSION_CLOSED],
    ['socket closed', new Error('Socket closed by peer'), SESSION_CLOSED],
    ['bandera sessionClosed', withProps('', { sessionClosed: true }), SESSION_CLOSED],

    // media (antes que timeout: un timeout de multimedia también dice «timeout»)
    ['MEDIA_TIMEOUT', new Error('MEDIA_TIMEOUT: Message send timeout after 30000ms'), MEDIA],
    ['bandera mediaTimeout', withProps('Message send timeout after 1ms', { mediaTimeout: true }), MEDIA],
    ['Media upload failed', new Error('Failed to send message after 3 attempts: Media upload failed on all hosts'), MEDIA],

    // timeout
    ['Message send timeout', new Error('Failed to send message after 1 attempts: Message send timeout after 30000ms'), TIMEOUT],
    ['Timed Out', new Error('Timed Out'), TIMEOUT],
    ['bandera isTimeout sin mensaje', withProps('', { isTimeout: true }), TIMEOUT],

    // other
    ['mensaje undefined', new Error('Failed to send message after 1 attempts: undefined'), OTHER],
    ['Error vacío', new Error(), OTHER],
    ['objeto sin mensaje', {}, OTHER],
    ['objeto con message no string', { message: 42 }, OTHER],
    ['output.statusCode 500', withProps('', { output: { statusCode: 500 } }), OTHER],
    ['undefined', undefined, OTHER],
    ['null', null, OTHER],
    ['número', 7, OTHER]
];

for (const [name, input, expected] of classificationCases) {
    test(`clasificación: ${name} -> ${expected}`, () => {
        assert.equal(classifySendError(input), expected);
    });
}

test('clasificación: errorClass ya puesto manda, salvo que sea desconocido', () => {
    assert.equal(classifySendError(withProps('bad-request', { errorClass: TIMEOUT })), TIMEOUT);
    assert.equal(classifySendError(withProps('bad-request', { errorClass: 'inventado' })), RESTRICTION);
});

test('cada clase tiene su motivo en español y ninguno queda vacío', () => {
    assert.deepEqual(Object.keys(ERROR_REASONS).sort(), [...ERROR_CLASS_LIST].sort());
    assert.equal(reasonFor(RESTRICTION), 'WhatsApp rechazó el mensaje');
    assert.equal(reasonFor(RATE_LIMIT), 'WhatsApp limitó los envíos');
    assert.equal(reasonFor(SESSION_CLOSED), 'Se perdió la conexión con WhatsApp');
    assert.equal(reasonFor(TIMEOUT), 'Sin confirmación de WhatsApp');
    assert.equal(reasonFor(MEDIA), 'No se confirmó el envío del archivo adjunto');
    assert.equal(reasonFor(OTHER), 'Otro error');
    assert.equal(reasonFor('desconocida'), 'Otro error');
});

// ----------------------------------------------------------------------------
// Regla de bloqueo
// ----------------------------------------------------------------------------

/**
 * Recorre una secuencia de resultados ('ok' o una clase de error) con la regla real.
 * Devuelve en qué pasos pausó y el estado final.
 */
function runSequence(sequence, initial = createRestrictionState()) {
    let state = initial;
    const pausedAt = [];
    const reasons = [];
    sequence.forEach((outcome, step) => {
        const now = `2026-12-07T19:00:${String(step).padStart(2, '0')}.000Z`;
        if (outcome === 'ok') {
            state = decideAfterSendSuccess(state).state;
            return;
        }
        const decision = decideAfterSendError(state, outcome, now);
        state = decision.state;
        if (decision.pause) {
            pausedAt.push(step);
            reasons.push(decision.reason);
        }
    });
    return { state, pausedAt, reasons };
}

const R = RESTRICTION;
const T = TIMEOUT;
const ACTIVE = () => ({
    restriction: { since: '2026-12-07T18:00:00.000Z', rejections: 3, pausedAt: '2026-12-07T18:05:00.000Z' },
    restrictionStreak: { count: 0, since: null }
});

const ruleTable = [
    { name: 'racha de 1', seq: [R], pausedAt: [], active: false, streak: 1 },
    { name: 'racha de 2', seq: [R, R], pausedAt: [], active: false, streak: 2 },
    { name: 'racha de 3 pausa en el 3.º', seq: [R, R, R], pausedAt: [2], active: true, streak: 0 },
    { name: '2 rechazos, éxito, 2 rechazos no pausa', seq: [R, R, 'ok', R, R], pausedAt: [], active: false, streak: 2 },
    { name: 'éxito en medio corta la racha', seq: [R, 'ok', R, R], pausedAt: [], active: false, streak: 2 },
    { name: 'timeouts en medio no cortan la racha', seq: [R, T, R, T, T, R], pausedAt: [5], active: true, streak: 0 },
    { name: 'timeouts en medio tampoco suman', seq: [R, T, T, T, R], pausedAt: [], active: false, streak: 2 },
    { name: 'solo timeouts nunca pausan', seq: [T, T, T, T, T], pausedAt: [], active: false, streak: 0 },
    { name: 'otros errores en medio no cortan ni suman', seq: [R, SESSION_CLOSED, R, MEDIA, OTHER, RATE_LIMIT, R], pausedAt: [6], active: true, streak: 0 },
    { name: 'tras pausar, cada rechazo pausa de nuevo', seq: [R, R, R, R, R], pausedAt: [2, 3, 4], active: true, streak: 0 },
    { name: 'tras pausar, un éxito borra el aviso y hacen falta 3 otra vez', seq: [R, R, R, 'ok', R, R], pausedAt: [2], active: false, streak: 2 },
    { name: 'con aviso activo, 1 rechazo pausa', initial: ACTIVE, seq: [R], pausedAt: [0], active: true, streak: 0 },
    { name: 'con aviso activo, un timeout no pausa ni borra', initial: ACTIVE, seq: [T], pausedAt: [], active: true, streak: 0 },
    { name: 'con aviso activo, éxito lo borra', initial: ACTIVE, seq: ['ok'], pausedAt: [], active: false, streak: 0 },
    { name: 'con aviso activo, éxito y después 1 rechazo no pausa', initial: ACTIVE, seq: ['ok', R], pausedAt: [], active: false, streak: 1 }
];

for (const row of ruleTable) {
    test(`regla de bloqueo: ${row.name}`, () => {
        const { state, pausedAt } = runSequence(row.seq, row.initial ? row.initial() : undefined);
        assert.deepEqual(pausedAt, row.pausedAt);
        assert.equal(state.restriction !== null, row.active);
        assert.equal(state.restrictionStreak.count, row.streak);
    });
}

test('regla de bloqueo: todas las secuencias de largo 1 a 6 coinciden con un modelo independiente', () => {
    const alphabet = ['ok', R, T, OTHER];
    let checked = 0;
    for (let len = 1; len <= 6; len++) {
        const total = alphabet.length ** len;
        for (let n = 0; n < total; n++) {
            const seq = [];
            let x = n;
            for (let k = 0; k < len; k++) {
                seq.push(alphabet[x % alphabet.length]);
                x = Math.floor(x / alphabet.length);
            }
            for (const startActive of [false, true]) {
                // Modelo de referencia escrito aparte de la implementación.
                let active = startActive;
                let streak = 0;
                const expectedPauses = [];
                seq.forEach((o, step) => {
                    if (o === 'ok') { active = false; streak = 0; return; }
                    if (o !== R) return;
                    if (active) { expectedPauses.push(step); return; }
                    streak++;
                    if (streak === RESTRICTION_STREAK_TO_PAUSE) { active = true; streak = 0; expectedPauses.push(step); }
                });
                const result = runSequence(seq, startActive ? ACTIVE() : undefined);
                assert.deepEqual(result.pausedAt, expectedPauses, `secuencia ${seq.join(',')} activo=${startActive}`);
                assert.equal(result.state.restriction !== null, active, `secuencia ${seq.join(',')} activo=${startActive}`);
                checked++;
            }
        }
    }
    assert.ok(checked > 10000);
});

test('regla de bloqueo: since es el primer rechazo de la racha y rejections acumula', () => {
    let state = createRestrictionState();
    state = decideAfterSendError(state, R, '2026-12-07T19:03:00.000Z').state;
    state = decideAfterSendError(state, T, '2026-12-07T19:04:00.000Z').state;
    state = decideAfterSendError(state, R, '2026-12-07T19:05:00.000Z').state;
    const third = decideAfterSendError(state, R, '2026-12-07T19:07:00.000Z');
    assert.equal(third.pause, true);
    assert.equal(third.reason, 'restriction');
    assert.deepEqual(third.state.restriction, {
        since: '2026-12-07T19:03:00.000Z',
        rejections: 3,
        pausedAt: '2026-12-07T19:07:00.000Z'
    });

    const again = decideAfterSendError(third.state, R, '2026-12-08T14:35:00.000Z');
    assert.equal(again.pause, true);
    assert.equal(again.reason, 'restriction-active');
    assert.deepEqual(again.state.restriction, {
        since: '2026-12-07T19:03:00.000Z',
        rejections: 4,
        pausedAt: '2026-12-08T14:35:00.000Z'
    });
});

test('regla de bloqueo: no modifica el estado que recibe', () => {
    const state = ACTIVE();
    const copy = JSON.parse(JSON.stringify(state));
    decideAfterSendError(state, R, '2026-12-09T00:00:00.000Z');
    decideAfterSendSuccess(state);
    assert.deepEqual(state, copy);
});

test('regla de bloqueo: un aviso persistido mal formado no cuenta como activo', () => {
    for (const restriction of [{}, { since: '' }, { since: 5 }, 'sí', true]) {
        const decision = decideAfterSendError({ restriction, restrictionStreak: null }, R, '2026-12-09T00:00:00.000Z');
        assert.equal(decision.pause, false, JSON.stringify(restriction));
        assert.equal(decision.state.restrictionStreak.count, 1);
    }
    assert.equal(decideAfterSendError(undefined, R).pause, false);
});

test('decideAfterSendSuccess avisa si borró un aviso activo', () => {
    assert.equal(decideAfterSendSuccess(ACTIVE()).cleared, true);
    assert.equal(decideAfterSendSuccess(createRestrictionState()).cleared, false);
});

// ----------------------------------------------------------------------------
// Contadores
// ----------------------------------------------------------------------------

test('contadores nuevos: todo en cero y todas las clases presentes', () => {
    const counters = createCampaignCounters();
    assert.equal(counters.failedCount, 0);
    assert.equal(counters.skippedCount, 0);
    assert.deepEqual(counters.failedContacts, []);
    assert.deepEqual(Object.keys(counters.stats.errorCounts).sort(), [...ERROR_CLASS_LIST].sort());
    assert.equal(counters.stats.autoPauses, 0);
    assert.equal(counters.lastEvent, null);
    assert.equal(counters.restriction, null);
});

test('restaurar contadores: conserva lo válido y descarta lo mal formado', () => {
    const persisted = {
        failedCount: 4,
        skippedCount: 1,
        failedContacts: [
            { index: 0, numero: 50411111111, motivo: 'WhatsApp rechazó el mensaje' },
            { index: 'x', numero: '1', motivo: 'malo' },
            null
        ],
        stats: { errorCounts: { restriction: 3, timeout: -2, inventada: 9 }, autoPauses: 1 },
        lastEvent: { type: 'paused_restriction', at: '2026-12-07T19:07:00.000Z' },
        restriction: { since: '2026-12-07T19:03:00.000Z', rejections: 3, pausedAt: '2026-12-07T19:07:00.000Z' },
        restrictionStreak: { count: 2, since: '2026-12-07T19:00:00.000Z' }
    };
    const restored = restoreCampaignCounters(persisted);
    assert.equal(restored.failedCount, 4);
    assert.equal(restored.skippedCount, 1);
    assert.deepEqual(restored.failedContacts, [{ index: 0, numero: '50411111111', motivo: 'WhatsApp rechazó el mensaje' }]);
    assert.equal(restored.stats.errorCounts.restriction, 3);
    assert.equal(restored.stats.errorCounts.timeout, 0);
    assert.equal(restored.stats.errorCounts.inventada, undefined);
    assert.equal(restored.stats.autoPauses, 1);
    assert.deepEqual(restored.lastEvent, persisted.lastEvent);
    assert.deepEqual(restored.restriction, persisted.restriction);
    assert.deepEqual(restored.restrictionStreak, { count: 0, since: null });

    const fromNothing = restoreCampaignCounters(undefined);
    assert.deepEqual(fromNothing, createCampaignCounters());

    const bad = restoreCampaignCounters({ failedCount: -1, skippedCount: 1.5, lastEvent: { type: 'otro', at: 'x' }, stats: 'x' });
    assert.equal(bad.failedCount, 0);
    assert.equal(bad.skippedCount, 0);
    assert.equal(bad.lastEvent, null);
    assert.equal(bad.stats.autoPauses, 0);
});

test('lista de no entregados: respeta el tope', () => {
    const list = [];
    for (let i = 0; i < MAX_FAILED_CONTACTS; i++) {
        assert.equal(pushFailedContact(list, { index: i, numero: i, motivo: 'Otro error' }), true);
    }
    assert.equal(pushFailedContact(list, { index: MAX_FAILED_CONTACTS, numero: 1, motivo: 'Otro error' }), false);
    assert.equal(list.length, MAX_FAILED_CONTACTS);
    assert.equal(MAX_FAILED_CONTACTS, 20000);

    const restored = restoreCampaignCounters({ failedContacts: [...list, { index: 1, numero: '1', motivo: 'x' }] });
    assert.equal(restored.failedContacts.length, MAX_FAILED_CONTACTS);
});
