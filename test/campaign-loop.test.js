// Corre el lazo real de startSending contra un adaptador falso que responde según un guion.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');

const logic = require('../bot/whatsapp-logic');
const { ERROR_CLASS_LIST, RESTRICTION_STREAK_TO_PAUSE } = require('../bot/utils/send-errors');

const RESTRICTION_PAUSE_MESSAGE = `Campaña pausada: no se pudieron entregar ${RESTRICTION_STREAK_TO_PAUSE} mensajes seguidos. Revisá si WhatsApp restringió o bloqueó tu número; si no, puede que esos números no tengan WhatsApp.`;
const RESTRICTION_AGAIN_MESSAGE = 'El primer mensaje tampoco se entregó. La campaña sigue pausada.';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixibot-test-'));
const silenced = {};

test.before(() => {
    for (const method of ['log', 'warn', 'error']) {
        silenced[method] = console[method];
        console[method] = () => {};
    }
});

test.after(() => {
    Object.assign(console, silenced);
    logic.clearCampaign();
    logic.setAdapterForTesting(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------
// Guion y adaptador falso
// ----------------------------------------------------------------------------

/**
 * Cada contacto es una lista de resultados para sus intentos sucesivos:
 * 'ok', 'bad-request', 'timeout', 'session-closed', 'rate-limit', 'other', 'media-failed'.
 * Además: 'not-on-whatsapp' (lo omite la validación) e 'invalid' (número corto).
 */
const OUTCOME_SCRIPTS = {
    'ok': ['ok'],
    'bad-request': ['bad-request'],
    'timeout': ['timeout'],
    'other': ['other'],
    'session-closed': ['session-closed', 'ok'],
    'rate-limit': ['rate-limit', 'ok'],
    'not-on-whatsapp': ['not-on-whatsapp'],
    'invalid': ['invalid']
};

function numberFor(index) {
    return `5049${String(index).padStart(7, '0')}`;
}

function buildContacts(scripts) {
    return scripts.map((attempts, index) => ({
        item: index + 1,
        numero: attempts[0] === 'invalid' ? '123' : numberFor(index),
        nombre: `Cliente ${index + 1}`,
        attempts: [...attempts]
    }));
}

function writeExcel(contacts) {
    const rows = contacts.map(({ item, numero, nombre }) => ({ item, numero, nombre }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Hoja1');
    const excelPath = path.join(tmpDir, `contactos-${Date.now()}-${Math.random().toString(36).slice(2)}.xlsx`);
    XLSX.writeFile(workbook, excelPath);
    return excelPath;
}

function createFakeAdapter(contacts) {
    const byNumber = new Map(contacts.map(c => [String(c.numero), c]));
    const calls = new Map();
    const pending = new Map();

    function respond(numero) {
        const key = String(numero);
        calls.set(key, (calls.get(key) || 0) + 1);
        const contact = byNumber.get(key);
        const outcome = contact.attempts.length > 1 ? contact.attempts.shift() : contact.attempts[0];
        switch (outcome) {
            case 'ok':
                return Promise.resolve({ key: { id: 'x' } });
            case 'bad-request':
                return Promise.reject(new Error('bad-request'));
            case 'timeout':
                return new Promise(() => {});
            case 'session-closed':
                return Promise.reject(new Error('Connection Closed'));
            case 'rate-limit':
                return Promise.reject(Object.assign(new Error('rate-overlimit'), { output: { statusCode: 429 } }));
            case 'media-failed':
                return Promise.reject(new Error('Media upload failed on all hosts'));
            case 'other':
                return Promise.reject(new Error(''));
            case 'hold':
                return new Promise(resolve => pending.set(key, resolve));
            case 'hold:ok':
            case 'hold:bad-request':
            case 'hold:other':
            case 'hold:rate-limit':
            case 'hold:session-closed': {
                const finalOutcome = outcome.slice('hold:'.length);
                return new Promise((resolve, reject) => pending.set(key, () => {
                    pending.delete(key);
                    contact.attempts.unshift(finalOutcome);
                    respond(numero).then(resolve, reject);
                }));
            }
            default:
                throw new Error(`Resultado desconocido en el guion: ${outcome}`);
        }
    }

    return {
        calls,
        pending,
        isAuthenticated: () => true,
        getConnectionState: () => 'open',
        getPhoneNumber: () => '50400000000',
        verifyConnectionAlive: async () => true,
        ensureConnectionReady: async () => false,
        updateActivity: () => {},
        checkNumberRegistered: async (numero) => {
            const contact = byNumber.get(String(numero));
            const notOnWhatsApp = contact && contact.attempts[0] === 'not-on-whatsapp';
            return { exists: !notOnWhatsApp, checked: true };
        },
        sendTextMessage: (numero) => respond(numero),
        sendMediaMessage: (numero) => respond(numero),
        destroy: async () => {}
    };
}

const BASE_CONFIG = {
    message: 'Hola {{nombre}}',
    messageType: 1,
    pausaCada: 1000,
    pausaMinima: 0,
    pausaMaxima: 0,
    sendDelay: 0,
    maxRetries: 1,
    timeout: 5,
    countryCode: '504',
    validateNumbers: true,
    throttleStepMs: 0,
    rateLimitCooldownBaseMs: 0,
    skipSpacingMinMs: 0,
    skipSpacingMaxMs: 0
};

function processedOf(status) {
    return status.sent + status.failedCount + status.skippedCount;
}

async function waitUntilSettled(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const { status } = logic.getCampaignStatus();
        if (status !== 'running') return status;
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    throw new Error('La campaña no terminó a tiempo');
}

/**
 * Arranca una campaña nueva con el guion dado. Comprueba el invariante en cada
 * aviso de progreso. Si `resumeUntilDone`, reanuda tras cada pausa hasta terminar.
 */
async function runCampaign(scripts, { config = {}, resumeUntilDone = true, maxResumes = 30 } = {}) {
    logic.clearCampaign();
    const contacts = buildContacts(scripts);
    const fake = createFakeAdapter(contacts);
    logic.setAdapterForTesting(fake);

    const logs = [];
    const violations = [];
    const onProgress = (progress) => {
        if (processedOf(progress) !== progress.currentIndex) {
            violations.push(`sent ${progress.sent} + failed ${progress.failedCount} + skipped ${progress.skippedCount} != currentIndex ${progress.currentIndex}`);
        }
    };

    const fullConfig = { ...BASE_CONFIG, ...config, excelPath: writeExcel(contacts) };
    await logic.startSending(fullConfig, onProgress, (m) => logs.push(m), 0, null, null);

    let resumes = 0;
    while (resumeUntilDone && logic.getCampaignStatus().status === 'paused') {
        resumes++;
        if (resumes > maxResumes) throw new Error('Demasiadas reanudaciones');
        logic.resumeSending(logic.getCampaignStatus().id);
        await waitUntilSettled();
    }

    return { status: logic.getCampaignStatus(), logs, violations, fake, contacts, resumes, onProgress };
}

// ----------------------------------------------------------------------------
// Criterios de la regla de bloqueo en el lazo real
// ----------------------------------------------------------------------------

test('el 3.er bad-request seguido pausa la campaña y guarda restriction', async () => {
    const scripts = [['bad-request'], ['bad-request'], ['bad-request'], ['ok'], ['ok']];
    const { status, logs, violations, fake } = await runCampaign(scripts, { resumeUntilDone: false, config: { maxRetries: 3 } });

    assert.deepEqual(violations, []);
    assert.equal(status.status, 'paused');
    assert.equal(status.currentIndex, 3);
    assert.equal(status.sent, 0);
    assert.equal(status.failedCount, 3);
    assert.ok(status.restriction);
    assert.equal(status.restriction.rejections, 3);
    assert.match(status.restriction.since, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(status.restriction.pausedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(status.restriction.since <= status.restriction.pausedAt);
    assert.equal(status.lastEvent.type, 'paused_restriction');
    assert.equal(status.stats.autoPauses, 1);
    assert.equal(status.stats.errorCounts.restriction, 3);
    assert.ok(logs.includes(RESTRICTION_PAUSE_MESSAGE));
    // bad-request no se reintenta aunque maxRetries sea 3
    for (let i = 0; i < 3; i++) assert.equal(fake.calls.get(numberFor(i)), 1);
    // los contactos siguientes no se tocaron
    assert.equal(fake.calls.get(numberFor(3)), undefined);
});

test('caso contrario: 2 rechazos, éxito, 2 rechazos no pausa', async () => {
    const scripts = [['bad-request'], ['bad-request'], ['ok'], ['bad-request'], ['bad-request']];
    const { status, violations, resumes } = await runCampaign(scripts);

    assert.deepEqual(violations, []);
    assert.equal(resumes, 0);
    assert.equal(status.status, 'finished');
    assert.equal(status.restriction, null);
    assert.equal(status.sent, 1);
    assert.equal(status.failedCount, 4);
    assert.equal(status.stats.autoPauses, 0);
    assert.equal(status.lastEvent.type, 'finished');
    assert.deepEqual(status.failedContacts.map(c => c.index), [0, 1, 3, 4]);
    assert.ok(status.failedContacts.every(c => c.motivo === 'WhatsApp rechazó el mensaje'));
});

test('con restriction restaurado desde el estado persistido, el 1.er rechazo pausa', async () => {
    const scripts = [['bad-request'], ['bad-request'], ['bad-request'], ['bad-request'], ['ok']];
    const first = await runCampaign(scripts, { resumeUntilDone: false });
    assert.equal(first.status.status, 'paused');

    // Lo que main.js guarda en electron-store y lee al reiniciar.
    const persisted = JSON.parse(JSON.stringify(first.status));
    logic.clearCampaign();
    assert.equal(logic.getCampaignStatus().restriction, null);

    const logs = [];
    const violations = [];
    logic.restartSendingFromState(persisted, (p) => {
        if (processedOf(p) !== p.currentIndex) violations.push(p.currentIndex);
    }, (m) => logs.push(m));

    const restored = logic.getCampaignStatus();
    for (const key of ['failedCount', 'skippedCount', 'failedContacts', 'stats', 'lastEvent', 'restriction', 'sent', 'currentIndex']) {
        assert.deepEqual(restored[key], persisted[key], key);
    }

    logic.resumeSending(restored.id);
    assert.equal(await waitUntilSettled(), 'paused');

    const after = logic.getCampaignStatus();
    assert.deepEqual(violations, []);
    assert.equal(after.currentIndex, 4);
    assert.equal(after.failedCount, 4);
    assert.equal(after.restriction.rejections, 4);
    assert.equal(after.restriction.since, persisted.restriction.since);
    assert.equal(after.stats.autoPauses, 2);
    assert.equal(after.lastEvent.type, 'paused_restriction');
    assert.ok(logs.includes(RESTRICTION_AGAIN_MESSAGE));
});

test('caso contrario: con restriction restaurado, si el 1.º sale bien restriction queda en null', async () => {
    const first = await runCampaign([['bad-request'], ['bad-request'], ['bad-request'], ['ok'], ['ok']], { resumeUntilDone: false });
    const persisted = JSON.parse(JSON.stringify(first.status));
    assert.ok(persisted.restriction);
    logic.clearCampaign();

    logic.restartSendingFromState(persisted, () => {}, () => {});
    logic.resumeSending(persisted.id);
    assert.equal(await waitUntilSettled(), 'finished');

    const after = logic.getCampaignStatus();
    assert.equal(after.restriction, null);
    assert.equal(after.sent, 2);
    assert.equal(after.failedCount, 3);
    assert.equal(processedOf(after), after.total);
    assert.equal(after.lastEvent.type, 'finished');
});

test('en la reanudación sin reinicio la racha y el aviso siguen vigentes', async () => {
    // Reanuda desde la memoria (sin restartSendingFromState): el aviso sigue activo.
    const scripts = [['bad-request'], ['bad-request'], ['bad-request'], ['bad-request'], ['bad-request'], ['ok']];
    const { status, resumes, violations } = await runCampaign(scripts);
    assert.deepEqual(violations, []);
    assert.equal(resumes, 3);
    assert.equal(status.stats.autoPauses, 3);
    assert.equal(status.sent, 1);
    assert.equal(status.failedCount, 5);
    assert.equal(status.restriction, null);
});

// ----------------------------------------------------------------------------
// Invariante de contadores en todas las combinaciones del guion
// ----------------------------------------------------------------------------

function expectedFor(outcomes) {
    const expected = {
        sent: 0, failedCount: 0, skippedCount: 0, autoPauses: 0, restrictionActive: false,
        errorCounts: Object.fromEntries(ERROR_CLASS_LIST.map(c => [c, 0])),
        motivos: []
    };
    let active = false;
    let streak = 0;
    outcomes.forEach((outcome, index) => {
        switch (outcome) {
            case 'ok':
                expected.sent++; active = false; streak = 0; break;
            case 'session-closed':
                expected.sent++; expected.errorCounts['session-closed']++; active = false; streak = 0; break;
            case 'rate-limit':
                expected.sent++; expected.errorCounts['rate-limit']++; active = false; streak = 0; break;
            case 'bad-request':
                expected.failedCount++; expected.errorCounts.restriction++;
                expected.motivos.push([index, 'WhatsApp rechazó el mensaje']);
                if (active) { expected.autoPauses++; } else if (++streak === RESTRICTION_STREAK_TO_PAUSE) { active = true; streak = 0; expected.autoPauses++; }
                break;
            case 'timeout':
                expected.failedCount++; expected.errorCounts.timeout++;
                expected.motivos.push([index, 'Sin confirmación de WhatsApp']); break;
            case 'other':
                expected.failedCount++; expected.errorCounts.other++;
                expected.motivos.push([index, 'Otro error']); break;
            case 'not-on-whatsapp':
                expected.skippedCount++; expected.motivos.push([index, 'El número no tiene WhatsApp']); break;
            case 'invalid':
                expected.skippedCount++; expected.motivos.push([index, 'Número inválido o vacío']); break;
            default:
                throw new Error(outcome);
        }
    });
    expected.restrictionActive = active;
    return expected;
}

test('invariante: enviados + fallidos + omitidos = procesados, en todas las combinaciones de 3 contactos', async () => {
    const kinds = Object.keys(OUTCOME_SCRIPTS);
    let runs = 0;
    for (const a of kinds) {
        for (const b of kinds) {
            for (const c of kinds) {
                const outcomes = [a, b, c];
                const label = outcomes.join(',');
                const { status, violations } = await runCampaign(outcomes.map(o => OUTCOME_SCRIPTS[o]));
                const expected = expectedFor(outcomes);

                assert.deepEqual(violations, [], label);
                assert.equal(status.status, 'finished', label);
                assert.equal(status.currentIndex, 3, label);
                assert.equal(processedOf(status), 3, label);
                assert.equal(status.sent, expected.sent, label);
                assert.equal(status.failedCount, expected.failedCount, label);
                assert.equal(status.skippedCount, expected.skippedCount, label);
                assert.deepEqual(status.stats.errorCounts, expected.errorCounts, label);
                assert.equal(status.stats.autoPauses, expected.autoPauses, label);
                assert.equal(status.restriction !== null, expected.restrictionActive, label);
                assert.deepEqual(status.failedContacts.map(f => [f.index, f.motivo]), expected.motivos, label);
                assert.equal(status.lastEvent.type, 'finished', label);
                runs++;
            }
        }
    }
    assert.equal(runs, kinds.length ** 3);
});

test('invariante: guion largo con todos los casos mezclados y reanudaciones', async () => {
    const outcomes = [
        'ok', 'bad-request', 'timeout', 'bad-request', 'not-on-whatsapp', 'bad-request', // pausa (3 rechazos, timeout neutro)
        'bad-request', // aviso activo: pausa con 1
        'session-closed', // pausa sin avanzar, al reanudar sale bien y borra el aviso
        'rate-limit', 'invalid', 'other', 'bad-request', 'bad-request', 'ok'
    ];
    const { status, violations } = await runCampaign(outcomes.map(o => OUTCOME_SCRIPTS[o]));
    const expected = expectedFor(outcomes);
    assert.deepEqual(violations, []);
    assert.equal(status.status, 'finished');
    assert.equal(processedOf(status), outcomes.length);
    assert.equal(status.sent, expected.sent);
    assert.equal(status.failedCount, expected.failedCount);
    assert.equal(status.skippedCount, expected.skippedCount);
    assert.equal(status.stats.autoPauses, 2);
    assert.deepEqual(status.stats.errorCounts, expected.errorCounts);
});

// ----------------------------------------------------------------------------
// Otras auto-pausas, eventos y ciclo de vida de los contadores
// ----------------------------------------------------------------------------

test('rate-limit sostenido pausa sin avanzar ni contar como fallido', async () => {
    const scripts = [['rate-limit', 'rate-limit', 'rate-limit', 'ok'], ['ok']];
    const first = await runCampaign(scripts, { resumeUntilDone: false });
    assert.equal(first.status.status, 'paused');
    assert.equal(first.status.lastEvent.type, 'paused_rate_limit');
    assert.equal(first.status.currentIndex, 0);
    assert.equal(first.status.failedCount, 0);
    assert.equal(first.status.stats.errorCounts['rate-limit'], 3);
    assert.equal(first.status.stats.autoPauses, 1);

    logic.resumeSending(first.status.id);
    assert.equal(await waitUntilSettled(), 'finished');
    const after = logic.getCampaignStatus();
    assert.equal(after.sent, 2);
    assert.equal(processedOf(after), 2);
});

test('10 fallos seguidos pausan por fallos y el 10.º cuenta como fallido', async () => {
    const scripts = Array.from({ length: 12 }, (_, i) => (i < 10 ? ['other'] : ['ok']));
    const { status, violations } = await runCampaign(scripts, { resumeUntilDone: false });
    assert.deepEqual(violations, []);
    assert.equal(status.status, 'paused');
    assert.equal(status.lastEvent.type, 'paused_failures');
    assert.equal(status.failedCount, 10);
    assert.equal(status.currentIndex, 10);
    assert.equal(status.stats.autoPauses, 1);
});

test('multimedia que falla al subir se cuenta como fallido con su motivo', async () => {
    const mediaPath = path.join(tmpDir, 'imagen.jpg');
    fs.writeFileSync(mediaPath, Buffer.alloc(64));
    const { status, violations } = await runCampaign([['media-failed'], ['ok']], { config: { messageType: 2, mediaPath } });
    assert.deepEqual(violations, []);
    assert.equal(status.status, 'finished');
    assert.equal(status.failedCount, 1);
    assert.equal(status.stats.errorCounts.media, 1);
    assert.deepEqual(status.failedContacts, [{ index: 0, numero: numberFor(0), motivo: 'No se confirmó el envío del archivo adjunto' }]);
});

test('pausa del usuario y detención quedan en lastEvent', async () => {
    logic.clearCampaign();
    const contacts = buildContacts([['hold'], ['ok']]);
    const fake = createFakeAdapter(contacts);
    logic.setAdapterForTesting(fake);
    const running = logic.startSending({ ...BASE_CONFIG, excelPath: writeExcel(contacts) }, () => {}, () => {}, 0, null, null);

    const deadline = Date.now() + 5000;
    while (!fake.pending.has(numberFor(0)) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    const { id } = logic.getCampaignStatus();
    assert.equal(logic.pauseSending(id), true);
    assert.equal(logic.getCampaignStatus().lastEvent.type, 'paused_user');

    // El envío en curso termina bien después de la pausa y cuenta como enviado.
    fake.pending.get(numberFor(0))();
    while (logic.getCampaignStatus().sent < 1 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    const paused = logic.getCampaignStatus();
    assert.equal(paused.status, 'paused');
    assert.equal(paused.sent, 1);
    assert.equal(processedOf(paused), paused.currentIndex);

    assert.equal(logic.stopSending(id), true);
    assert.equal(logic.getCampaignStatus().lastEvent.type, 'stopped');
    await running;
    const stopped = logic.getCampaignStatus();
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.lastEvent.type, 'stopped');
});

test('clase: si el usuario detiene durante un envío, la campaña termina detenida aunque ese envío dispare una pausa automática', async () => {
    const lastIndexOf = (scripts) => scripts.length - 1;
    const cases = [
        ['envío que sale bien', [['hold:ok', 'ok']]],
        ['3.er rechazo de WhatsApp (pausa por bloqueo)', [['bad-request'], ['bad-request'], ['hold:bad-request', 'bad-request']]],
        ['10.º fallo seguido (pausa por fallos)', [...Array.from({ length: 9 }, () => ['other']), ['hold:other', 'other']]],
        ['límite de WhatsApp sostenido (pausa por límite)', [['rate-limit', 'rate-limit', 'hold:rate-limit', 'rate-limit']]],
        ['sesión cerrada (pausa por sesión)', [['hold:session-closed', 'session-closed']]]
    ];
    for (const [name, scripts] of cases) {
        logic.clearCampaign();
        const contacts = buildContacts([...scripts, ['ok']]);
        const fake = createFakeAdapter(contacts);
        logic.setAdapterForTesting(fake);
        const progress = [];
        const running = logic.startSending({ ...BASE_CONFIG, excelPath: writeExcel(contacts) }, (p) => progress.push(p), () => {}, 0, null, null);

        const held = numberFor(lastIndexOf(scripts));
        const deadline = Date.now() + 5000;
        while (!fake.pending.has(held) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 2));
        }
        assert.ok(fake.pending.has(held), `${name}: el envío no quedó en curso`);
        const before = logic.getCampaignStatus();
        assert.equal(logic.stopSending(before.id), true);
        fake.pending.get(held)();
        await running;
        await waitUntilSettled();

        const after = logic.getCampaignStatus();
        assert.equal(after.status, 'stopped', `${name}: quedó «${after.status}»`);
        assert.equal(after.lastEvent.type, 'stopped', `${name}: evento «${after.lastEvent.type}»`);
        assert.equal(after.stats.autoPauses, before.stats.autoPauses, `${name}: no cuenta una pausa automática`);
        assert.equal(progress[progress.length - 1].status, 'stopped', `${name}: main.js recibe «stopped» y deja suspender el equipo`);
    }
});

test('la pausa por sesión cerrada queda como evento paused_session', async () => {
    const { status } = await runCampaign([['session-closed', 'ok'], ['ok']], { resumeUntilDone: false });
    assert.equal(status.status, 'paused');
    assert.equal(status.lastEvent.type, 'paused_session');
});

test('clearCampaign y una campaña nueva reinician los contadores; editar la configuración no los pisa', async () => {
    const first = await runCampaign([['bad-request'], ['bad-request'], ['bad-request'], ['ok']], { resumeUntilDone: false });
    assert.equal(first.status.failedCount, 3);

    const updated = logic.updateActiveCampaignConfig({ sendDelay: 5, currentIndex: 3 });
    assert.ok(updated);
    assert.equal(updated.failedCount, 3);
    assert.ok(updated.restriction);
    assert.equal(updated.stats.errorCounts.restriction, 3);
    assert.equal(updated.failedContacts.length, 3);

    logic.clearCampaign();
    const cleared = logic.getCampaignStatus();
    assert.equal(cleared.failedCount, 0);
    assert.equal(cleared.skippedCount, 0);
    assert.deepEqual(cleared.failedContacts, []);
    assert.equal(cleared.restriction, null);
    assert.equal(cleared.lastEvent, null);
    assert.equal(cleared.stats.autoPauses, 0);

    // Campaña nueva sin clearCampaign previo, sobre una pausada.
    await runCampaign([['bad-request'], ['bad-request'], ['bad-request']], { resumeUntilDone: false });
    const contacts = buildContacts([['ok']]);
    logic.setAdapterForTesting(createFakeAdapter(contacts));
    await logic.startSending({ ...BASE_CONFIG, excelPath: writeExcel(contacts) }, () => {}, () => {}, 0, null, null);
    const fresh = logic.getCampaignStatus();
    assert.equal(fresh.status, 'finished');
    assert.equal(fresh.failedCount, 0);
    assert.equal(fresh.restriction, null);
    assert.equal(fresh.stats.errorCounts.restriction, 0);
    assert.equal(fresh.sent, 1);
});

test('el progreso que recibe main.js trae los mismos campos que getCampaignStatus', async () => {
    logic.clearCampaign();
    const contacts = buildContacts([['ok']]);
    logic.setAdapterForTesting(createFakeAdapter(contacts));
    const seen = [];
    await logic.startSending({ ...BASE_CONFIG, excelPath: writeExcel(contacts) }, (p) => seen.push(p), () => {}, 0, null, null);
    const keys = Object.keys(logic.getCampaignStatus()).sort();
    assert.ok(seen.length > 0);
    for (const progress of seen) assert.deepEqual(Object.keys(progress).sort(), keys);
    for (const key of ['failedCount', 'skippedCount', 'failedContacts', 'stats', 'lastEvent', 'restriction']) {
        assert.ok(keys.includes(key), key);
    }
});

test('los textos del Registro de Actividad no llevan emojis', async () => {
    const outcomes = ['bad-request', 'not-on-whatsapp', 'bad-request', 'bad-request', 'bad-request', 'session-closed', 'rate-limit', 'other', 'ok'];
    const { logs } = await runCampaign(outcomes.map(o => OUTCOME_SCRIPTS[o]));
    const emoji = /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{23E9}-\u{23FF}]/u;
    assert.ok(logs.length > 5);
    for (const line of logs) assert.ok(!emoji.test(line), line);
});

// ----------------------------------------------------------------------------
// Duplicados: un envío sin confirmación no se repite
// ----------------------------------------------------------------------------

test('un texto sin confirmación de WhatsApp no se reintenta; caso contrario, un error común sí', async () => {
    const unconfirmed = await runCampaign([['timeout'], ['ok']], { config: { maxRetries: 3 } });
    assert.equal(unconfirmed.fake.calls.get(numberFor(0)), 1);
    assert.deepEqual(unconfirmed.status.failedContacts, [{ index: 0, numero: numberFor(0), motivo: 'Sin confirmación de WhatsApp' }]);
    assert.equal(unconfirmed.status.sent, 1);

    const common = await runCampaign([['other', 'other', 'ok']], { config: { maxRetries: 3 } });
    assert.equal(common.fake.calls.get(numberFor(0)), 3);
    assert.equal(common.status.sent, 1);
});

test('mientras un envío está en curso queda anotado, y se borra al saber el resultado', async () => {
    logic.clearCampaign();
    const contacts = buildContacts([['hold:ok'], ['ok']]);
    const fake = createFakeAdapter(contacts);
    logic.setAdapterForTesting(fake);
    const seen = [];
    const running = logic.startSending({ ...BASE_CONFIG, excelPath: writeExcel(contacts) }, (p) => seen.push(p.pendingSend), () => {}, 0, null, null);
    const deadline = Date.now() + 5000;
    while (!fake.pending.has(numberFor(0)) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.deepEqual(logic.getCampaignStatus().pendingSend, { index: 0, numero: numberFor(0) });
    fake.pending.get(numberFor(0))();
    await running;
    assert.equal(logic.getCampaignStatus().pendingSend, null);
    assert.ok(seen.some(p => p && p.index === 0), 'se guardó antes de enviar');
});

test('clase: al reabrir con un envío en curso, ese contacto no se reenvía; en los demás estados se envía normal', async () => {
    const cases = [
        ['en curso en el contacto actual', { index: 1, numero: numberFor(1) }, true],
        ['sin envío en curso', null, false],
        ['anotado de otro contacto', { index: 0, numero: numberFor(0) }, false],
        ['anotado con formato inválido', { index: 'x' }, false]
    ];
    for (const [name, pendingSend, skipsContact] of cases) {
        const first = await runCampaign([['ok'], ['ok'], ['ok']], { resumeUntilDone: false });
        const persisted = JSON.parse(JSON.stringify({ ...first.status, status: 'paused', currentIndex: 1, sent: 1, failedContacts: [], pendingSend }));
        persisted.config.currentIndex = 1;
        logic.clearCampaign();

        const contacts = buildContacts([['ok'], ['ok'], ['ok']]);
        const fake = createFakeAdapter(contacts);
        logic.setAdapterForTesting(fake);
        const logs = [];
        logic.restartSendingFromState(persisted, () => {}, (m) => logs.push(m));
        const restored = logic.getCampaignStatus();
        assert.equal(restored.pendingSend, null, name);
        logic.resumeSending(restored.id);
        assert.equal(await waitUntilSettled(), 'finished', name);

        const after = logic.getCampaignStatus();
        assert.equal(processedOf(after), 3, name);
        if (skipsContact) {
            assert.equal(fake.calls.get(numberFor(1)), undefined, `${name}: no se reenvía`);
            assert.equal(after.failedCount, 1, name);
            assert.deepEqual(after.failedContacts, [{ index: 1, numero: numberFor(1), motivo: 'Sin confirmación: revisalo en el teléfono' }], name);
            assert.ok(logs.some(l => l.includes('No se reenvía')), name);
        } else {
            assert.equal(fake.calls.get(numberFor(1)), 1, `${name}: se envía`);
            assert.equal(after.failedCount, 0, name);
            assert.equal(after.sent, 3, name);
        }
    }
});
test('clase: pausar y reanudar enseguida nunca arranca un segundo envío (en la espera, con un envío en curso y varias veces)', async () => {
    async function waitUntil(condition, label) {
        const deadline = Date.now() + 5000;
        while (!condition()) {
            if (Date.now() > deadline) throw new Error(`tiempo agotado: ${label}`);
            await new Promise(resolve => setTimeout(resolve, 2));
        }
    }
    const cases = [
        ['en la espera entre mensajes', [['ok'], ['ok'], ['ok'], ['ok']], async (fake) => {
            await waitUntil(() => fake.calls.get(numberFor(0)) === 1 && logic.getCampaignStatus().sent === 1, 'primer envío');
            const { id } = logic.getCampaignStatus();
            logic.pauseSending(id);
            logic.resumeSending(id);
        }],
        ['con un envío en curso', [['hold:ok'], ['ok'], ['ok'], ['ok'], ['ok'], ['ok']], async (fake) => {
            await waitUntil(() => fake.pending.has(numberFor(0)), 'envío en curso');
            const { id } = logic.getCampaignStatus();
            logic.pauseSending(id);
            logic.resumeSending(id);
            await new Promise(resolve => setTimeout(resolve, 150));
            fake.pending.get(numberFor(0))();
        }],
        ['tres veces seguidas', [['hold:ok'], ['ok'], ['ok'], ['ok'], ['ok']], async (fake) => {
            await waitUntil(() => fake.pending.has(numberFor(0)), 'envío en curso');
            const { id } = logic.getCampaignStatus();
            for (let n = 0; n < 3; n++) {
                logic.pauseSending(id);
                logic.resumeSending(id);
            }
            await new Promise(resolve => setTimeout(resolve, 150));
            fake.pending.get(numberFor(0))();
        }]
    ];
    for (const [name, scripts, act] of cases) {
        logic.clearCampaign();
        const contacts = buildContacts(scripts);
        const fake = createFakeAdapter(contacts);
        logic.setAdapterForTesting(fake);
        const violations = [];
        const running = logic.startSending({ ...BASE_CONFIG, sendDelay: 0.2, timeout: 5000, excelPath: writeExcel(contacts) }, (p) => {
            if (processedOf(p) > p.currentIndex) violations.push(`${processedOf(p)} > ${p.currentIndex}`);
        }, () => {}, 0, null, null);
        await act(fake);
        await running;
        await waitUntil(() => logic.getCampaignStatus().status === 'finished', `${name}: terminar`);
        const after = logic.getCampaignStatus();
        for (let i = 0; i < scripts.length; i++) {
            // El adaptador falso cuenta dos llamadas para un «hold:» (retener y luego responder).
            const expectedCalls = scripts[i][0].startsWith('hold:') ? 2 : 1;
            assert.equal(fake.calls.get(numberFor(i)), expectedCalls, `${name}: contacto ${i} recibió ${fake.calls.get(numberFor(i))}`);
        }
        assert.equal(after.sent, scripts.length, name);
        assert.equal(processedOf(after), scripts.length, name);
        assert.deepEqual(violations, [], name);
    }
});
// ----------------------------------------------------------------------------
// Un solo lazo de envío: operaciones del usuario en los momentos clave
// ----------------------------------------------------------------------------

const tick = () => new Promise(resolve => setImmediate(resolve));
const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(condition, label, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`tiempo agotado: ${label}`);
        await tick();
    }
}

const probeNumber = (group, index) => `5${group}9000${String(index).padStart(3, '0')}`;

function writeProbeExcel(group, count) {
    const rows = Array.from({ length: count }, (_, i) => ({ item: i + 1, numero: probeNumber(group, i), nombre: `C${i}` }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Hoja1');
    const excelPath = path.join(tmpDir, `sonda-${group}-${Date.now()}-${Math.random().toString(36).slice(2)}.xlsx`);
    XLSX.writeFile(workbook, excelPath);
    return excelPath;
}

/**
 * WhatsApp falso para las pruebas del lazo: cuenta intentos, entregas y envíos simultáneos
 * por campaña (el segundo dígito del número), y anota todo envío que salga sin su marca.
 */
function createLoopProbe() {
    const probe = {
        isTestAdapter: true,
        ready: true,
        alive: true,
        plans: new Map(),
        attempts: new Map(),
        delivered: new Map(),
        holds: [],
        holdVerification: false,
        verifications: [],
        reconnections: [],
        unmarked: [],
        maxInFlight: new Map(),
        totalAttempts: 0
    };
    const inFlight = new Map();

    async function send(numero) {
        const key = String(numero);
        const group = key[1];
        probe.totalAttempts++;
        probe.attempts.set(key, (probe.attempts.get(key) || 0) + 1);
        const pending = logic.getCampaignStatus().pendingSend;
        if (!pending || pending.numero !== key) probe.unmarked.push(key);
        inFlight.set(group, (inFlight.get(group) || 0) + 1);
        probe.maxInFlight.set(group, Math.max(probe.maxInFlight.get(group) || 0, inFlight.get(group)));
        const plan = probe.plans.get(key);
        const step = plan && plan.length ? plan.shift() : 'ok';
        try {
            if (step === 'hold') await new Promise(resolve => probe.holds.push(resolve));
            if (step === 'error') throw new Error('algo raro');
            probe.delivered.set(key, (probe.delivered.get(key) || 0) + 1);
            return { key: { id: 'x' } };
        } finally {
            inFlight.set(group, inFlight.get(group) - 1);
        }
    }

    Object.assign(probe, {
        isAuthenticated: () => probe.ready,
        getConnectionState: () => 'open',
        getPhoneNumber: () => '50400000000',
        verifyConnectionAlive: () => (probe.holdVerification
            ? new Promise(resolve => probe.verifications.push(resolve))
            : Promise.resolve(probe.alive)),
        ensureConnectionReady: () => (probe.alive ? Promise.resolve(true) : new Promise(resolve => probe.reconnections.push(resolve))),
        updateActivity: () => {},
        checkNumberRegistered: async () => ({ exists: true, checked: true }),
        sendTextMessage: send,
        sendMediaMessage: send,
        destroy: async () => {},
        /** WhatsApp vuelve y responde todo lo que tenía retenido. */
        releaseAll() {
            probe.ready = true;
            probe.alive = true;
            probe.holdVerification = false;
            for (const resolve of probe.verifications.splice(0)) resolve(true);
            for (const resolve of probe.holds.splice(0)) resolve();
            for (const resolve of probe.reconnections.splice(0)) resolve(true);
        },
        deliveredInGroup(group) {
            let count = 0;
            for (const [key, times] of probe.delivered) if (key[1] === String(group)) count += times;
            return count;
        }
    });
    return probe;
}

// Con el modo prueba, 2 s de espera entre mensajes y entre reintentos son 4 ms.
const PROBE_CONFIG = { ...BASE_CONFIG, sendDelay: 2, timeout: 2500000, maxRetries: 2, countryCode: '' };
const PROBE_CONTACTS = 3;

function startProbeCampaign(probe, group, violations, logs = []) {
    const excelPath = writeProbeExcel(group, PROBE_CONTACTS);
    const promise = logic.startSending({ ...PROBE_CONFIG, excelPath }, (p) => {
        const processed = p.sent + p.failedCount + p.skippedCount + (p.untrackedCount || 0);
        if (processed !== p.currentIndex) violations.push(`${p.status}: ${processed} procesados con avance ${p.currentIndex}`);
    }, (line) => logs.push(line), 0, null, null);
    return { excelPath, promise };
}

const current = () => logic.getCampaignStatus();

const LOOP_MOMENTS = {
    'en la espera entre mensajes': async () => {
        await waitFor(() => current().sent === 1, 'primer envío');
    },
    'con un envío en curso': async (probe) => {
        await waitFor(() => probe.holds.length === 1, 'envío en curso');
    },
    'estacionado en una pausa': async (probe, started) => {
        await waitFor(() => current().sent === 1, 'primer envío');
        assert.equal(logic.pauseSending(current().id), true);
        await started.promise;
    },
    'esperando a que WhatsApp esté listo': async () => {
        await tick();
        await tick();
    },
    'comprobando la conexión antes de enviar': async (probe) => {
        await waitFor(() => probe.verifications.length === 1, 'comprobación pendiente');
    },
    'esperando una reconexión que no vuelve': async (probe) => {
        await waitFor(() => probe.reconnections.length === 1, 'reconexión pendiente');
    },
    'en la espera entre reintentos': async (probe) => {
        await waitFor(() => probe.attempts.get(probeNumber(0, 0)) === 1 && current().pendingSend === null, 'primer intento fallido');
    }
};

function prepareMoment(name, probe) {
    if (name === 'con un envío en curso') probe.plans.set(probeNumber(0, 0), ['hold']);
    if (name === 'esperando a que WhatsApp esté listo') probe.ready = false;
    if (name === 'comprobando la conexión antes de enviar') probe.holdVerification = true;
    if (name === 'esperando una reconexión que no vuelve') probe.alive = false;
    if (name === 'en la espera entre reintentos') probe.plans.set(probeNumber(0, 0), ['error']);
}

/** Cada operación comprueba su efecto inmediato y dice en qué estado tiene que terminar la campaña. */
const USER_OPERATIONS = {
    pausar(ctx, label) {
        const before = current();
        assert.equal(logic.pauseSending(before.id), before.status === 'running', `${label}: pausar`);
        if (before.status === 'running') assert.equal(current().status, 'paused', `${label}: pausar`);
    },
    reanudar(ctx, label) {
        const before = current();
        assert.equal(logic.resumeSending(before.id), before.status === 'paused', `${label}: reanudar`);
        if (before.status === 'paused') assert.equal(current().status, 'running', `${label}: reanudar`);
    },
    detener(ctx, label) {
        const before = current();
        assert.equal(logic.stopSending(before.id), before.id !== null, `${label}: detener`);
        if (before.status === 'running' || before.status === 'paused') {
            assert.ok(['stopping', 'stopped'].includes(current().status), `${label}: detener dejó «${current().status}»`);
            ctx.expected = 'stopped';
        } else {
            assert.equal(current().status, before.status, `${label}: detener no cambia una campaña quieta`);
        }
    },
    limpiar(ctx, label) {
        logic.clearCampaign();
        assert.equal(current().status, 'inactive', `${label}: limpiar`);
        assert.equal(current().id, null, `${label}: limpiar`);
        ctx.expected = 'inactive';
    },
    nueva(ctx, label) {
        const before = current();
        const group = ctx.nextGroup;
        const started = startProbeCampaign(ctx.probe, group, ctx.violations, ctx.logs);
        const after = current();
        if (before.status === 'running' || before.status === 'stopping') {
            assert.equal(after.status, before.status, `${label}: una campaña activa rechaza otro inicio`);
            assert.equal(after.config.excelPath, before.config.excelPath, `${label}: la campaña activa sigue siendo la misma`);
            assert.equal(after.currentIndex, before.currentIndex, `${label}: el inicio rechazado no toca el avance`);
        } else {
            assert.equal(after.status, 'running', `${label}: campaña nueva`);
            assert.equal(after.config.excelPath, started.excelPath, `${label}: campaña nueva`);
            ctx.nextGroup++;
            ctx.group = group;
            ctx.expected = 'finished';
        }
    }
};

function sequencesUpTo(names, maxLength) {
    let level = [[]];
    const all = [];
    for (let length = 1; length <= maxLength; length++) {
        level = level.flatMap(prefix => names.map(name => [...prefix, name]));
        all.push(...level);
    }
    return all;
}

async function runLoopScenario(moment, operations, withGaps) {
    const label = `${moment} → ${operations.join(' → ')}${withGaps ? ' (con respiro)' : ''}`;
    logic.clearCampaign();
    const probe = createLoopProbe();
    logic.setAdapterForTesting(probe);
    prepareMoment(moment, probe);

    const ctx = { probe, violations: [], logs: [], expected: 'finished', group: 0, nextGroup: 1 };
    const started = startProbeCampaign(probe, 0, ctx.violations, ctx.logs);
    await LOOP_MOMENTS[moment](probe, started);

    for (const operation of operations) {
        USER_OPERATIONS[operation](ctx, label);
        if (withGaps) await tick();
    }

    // En pausa no sale ningún intento nuevo, aunque WhatsApp ya haya vuelto. El que estaba
    // en curso ya está contado.
    const attemptsAtPause = probe.totalAttempts;
    probe.releaseAll();

    if (current().status === 'paused') {
        await sleepMs(12);
        assert.equal(current().status, 'paused', `${label}: la pausa se sostiene`);
        assert.equal(probe.totalAttempts, attemptsAtPause, `${label}: en pausa salió un intento`);
    }

    // Como la persona: reanuda lo que quedó en pausa. Si queda «en marcha» sin lazo, o
    // «deteniendo» para siempre, esto se agota.
    await waitFor(() => {
        const { status, id } = current();
        if (status === 'paused') {
            assert.equal(logic.resumeSending(id), true, `${label}: reanudar al final`);
            return false;
        }
        return ['finished', 'stopped', 'inactive'].includes(status);
    }, `${label}: quedó «${current().status}»`, 4000);

    const final = current();
    assert.equal(final.status, ctx.expected, `${label}: estado final`);
    assert.deepEqual(ctx.violations, [], `${label}: invariante`);
    assert.deepEqual(probe.unmarked, [], `${label}: envío sin marca`);
    for (const [group, max] of probe.maxInFlight) {
        assert.ok(max <= 1, `${label}: ${max} envíos a la vez en la campaña ${group}`);
    }
    for (const [numero, times] of probe.delivered) {
        assert.equal(times, 1, `${label}: ${numero} recibió ${times} mensajes`);
    }
    for (const [numero, times] of probe.attempts) {
        const allowed = numero === probeNumber(0, 0) && moment === 'en la espera entre reintentos' ? 2 : 1;
        assert.ok(times <= allowed, `${label}: ${numero} tuvo ${times} intentos`);
    }
    const processed = final.sent + final.failedCount + final.skippedCount + (final.untrackedCount || 0);
    assert.equal(processed, final.currentIndex, `${label}: invariante final`);
    if (ctx.expected === 'finished') {
        assert.equal(final.sent, PROBE_CONTACTS, `${label}: enviados`);
        for (let i = 0; i < PROBE_CONTACTS; i++) {
            assert.equal(probe.delivered.get(probeNumber(ctx.group, i)), 1, `${label}: contacto ${i} de la campaña vigente`);
        }
    } else if (ctx.expected === 'stopped') {
        assert.equal(final.sent, probe.deliveredInGroup(ctx.group), `${label}: enviados contra lo que recibió WhatsApp`);
        assert.equal(final.pendingSend, null, `${label}: sin envío en curso al detener`);
    } else {
        assert.equal(final.sent, 0, `${label}: campaña limpia`);
    }
    return { label, probe, attempts: probe.totalAttempts };
}

test('clase: pausar, reanudar, detener, campaña nueva y limpiar, en cualquier orden y momento, dejan un solo lazo, ningún duplicado y un estado quieto', async () => {
    logic.enableTestMode({ scenario: 'normal', timeScale: 1 / 500 });
    const operations = Object.keys(USER_OPERATIONS);
    const deepMoments = ['en la espera entre mensajes', 'con un envío en curso', 'estacionado en una pausa'];
    const finished = [];
    let runs = 0;
    for (const moment of Object.keys(LOOP_MOMENTS)) {
        const maxLength = deepMoments.includes(moment) ? 3 : 2;
        for (const sequence of sequencesUpTo(operations, maxLength)) {
            finished.push(await runLoopScenario(moment, sequence, false));
            runs++;
            // Las mismas operaciones como clics separados: el lazo llega a reaccionar entre una y otra.
            if (sequence.length === 2) {
                finished.push(await runLoopScenario(moment, sequence, true));
                runs++;
            }
        }
    }
    assert.equal(runs, 3 * (5 + 25 * 2 + 125) + 4 * (5 + 25 * 2));

    // Ningún lazo anulado o superado vuelve a enviar después de que su caso terminó.
    logic.clearCampaign();
    await sleepMs(150);
    for (const { label, probe, attempts } of finished) {
        assert.equal(probe.totalAttempts, attempts, `${label}: salió un envío después de terminar`);
    }
});

test('pausar, reanudar y detener con un envío en curso termina detenida, no «deteniendo»', async () => {
    const result = await runLoopScenario('con un envío en curso', ['pausar', 'reanudar', 'detener'], true);
    assert.equal(current().status, 'stopped');
    assert.equal(current().sent, 1);
    assert.equal(result.probe.totalAttempts, 1);
});

test('un segundo inicio con la campaña en marcha se rechaza sin frenarla; caso contrario, sobre una detenida arranca', async () => {
    logic.clearCampaign();
    const probe = createLoopProbe();
    logic.setAdapterForTesting(probe);
    probe.plans.set(probeNumber(0, 0), ['hold']);
    const violations = [];
    const logs = [];
    startProbeCampaign(probe, 0, violations, logs);
    await waitFor(() => probe.holds.length === 1, 'envío en curso');
    const first = current();

    await startProbeCampaign(probe, 1, violations, logs).promise;
    assert.equal(current().id, first.id);
    assert.equal(current().status, 'running');
    assert.ok(logs.includes('Esperá a que la campaña actual se detenga para iniciar otra.'));

    probe.releaseAll();
    await waitFor(() => current().status === 'finished', 'la primera campaña termina');
    assert.equal(current().sent, PROBE_CONTACTS);
    assert.equal(probe.deliveredInGroup(0), PROBE_CONTACTS);
    assert.equal(probe.deliveredInGroup(1), 0);

    await startProbeCampaign(probe, 2, violations, logs).promise;
    assert.equal(current().status, 'finished');
    assert.equal(probe.deliveredInGroup(2), PROBE_CONTACTS);
    assert.deepEqual(violations, []);
});

test('un lazo que espera a WhatsApp no traba lo que sigue: la misma campaña envía cuando conecta y una nueva no lo espera', async () => {
    logic.clearCampaign();
    const waiting = createLoopProbe();
    waiting.ready = false;
    logic.setAdapterForTesting(waiting);
    const violations = [];
    startProbeCampaign(waiting, 0, violations);
    await sleepMs(20);
    const { id } = current();
    assert.equal(current().status, 'running');
    assert.equal(waiting.totalAttempts, 0);

    // El cliente se reinicia mientras tanto: llega otro adaptador, sin ningún aviso de «listo».
    assert.equal(logic.pauseSending(id), true);
    assert.equal(logic.resumeSending(id), true);
    const reconnected = createLoopProbe();
    logic.setAdapterForTesting(reconnected);
    await waitFor(() => current().status === 'finished', 'la campaña envía al conectar', 3000);
    assert.equal(reconnected.deliveredInGroup(0), PROBE_CONTACTS);
    assert.equal(waiting.totalAttempts, 0);

    // Caso de la campaña nueva: la anterior quedó esperando una reconexión que nunca vuelve.
    logic.clearCampaign();
    const stuck = createLoopProbe();
    stuck.alive = false;
    logic.setAdapterForTesting(stuck);
    startProbeCampaign(stuck, 0, violations);
    await waitFor(() => stuck.reconnections.length === 1, 'reconexión pendiente');
    assert.equal(logic.stopSending(current().id), true);
    await waitFor(() => current().status === 'stopped', 'detener no espera a la reconexión', 1000);

    const fresh = createLoopProbe();
    logic.setAdapterForTesting(fresh);
    await startProbeCampaign(fresh, 1, violations).promise;
    assert.equal(current().status, 'finished');
    assert.equal(fresh.deliveredInGroup(1), PROBE_CONTACTS);
    assert.equal(stuck.totalAttempts, 0);
    assert.deepEqual(violations, []);
});

test('la marca de envío en curso se borra cuando WhatsApp responde con un error común; caso contrario, queda mientras no hay respuesta', async () => {
    logic.clearCampaign();
    const probe = createLoopProbe();
    logic.setAdapterForTesting(probe);
    probe.plans.set(probeNumber(0, 0), ['error', 'hold']);
    const seen = [];
    const excelPath = writeProbeExcel(0, PROBE_CONTACTS);
    logic.startSending({ ...PROBE_CONFIG, excelPath }, (p) => seen.push(JSON.parse(JSON.stringify(p))), () => {}, 0, null, null);

    await waitFor(() => probe.attempts.get(probeNumber(0, 0)) === 1 && current().pendingSend === null, 'primer intento fallido');
    const savedBetweenRetries = seen[seen.length - 1];
    assert.equal(savedBetweenRetries.pendingSend, null, 'lo último guardado no trae la marca');
    assert.equal(savedBetweenRetries.currentIndex, 0);

    await waitFor(() => probe.holds.length === 1, 'segundo intento en curso');
    const savedDuringAttempt = seen[seen.length - 1];
    assert.deepEqual(savedDuringAttempt.pendingSend, { index: 0, numero: probeNumber(0, 0) });

    // La app se cierra entre reintentos: al reabrir, ese contacto se envía.
    logic.clearCampaign();
    probe.releaseAll();
    const reopened = createLoopProbe();
    logic.setAdapterForTesting(reopened);
    logic.restartSendingFromState({ ...savedBetweenRetries, status: 'paused' }, () => {}, () => {});
    assert.equal(logic.resumeSending(current().id), true);
    await waitFor(() => current().status === 'finished', 'termina tras reabrir');
    assert.equal(reopened.delivered.get(probeNumber(0, 0)), 1);
    assert.equal(current().failedCount, 0);

    // Caso contrario: se cierra con el intento en curso y ese contacto no se reenvía.
    logic.clearCampaign();
    const reopenedMidSend = createLoopProbe();
    logic.setAdapterForTesting(reopenedMidSend);
    logic.restartSendingFromState({ ...savedDuringAttempt, status: 'paused' }, () => {}, () => {});
    assert.equal(logic.resumeSending(current().id), true);
    await waitFor(() => current().status === 'finished', 'termina tras reabrir con envío en curso');
    assert.equal(reopenedMidSend.delivered.get(probeNumber(0, 0)), undefined);
    assert.equal(current().failedCount, 1);
    assert.equal(current().sent, PROBE_CONTACTS - 1);
});

test('detener una campaña sin lazo vivo la deja detenida al instante; una terminada sigue terminada', async () => {
    const first = await runCampaign([['bad-request'], ['bad-request'], ['bad-request'], ['ok']], { resumeUntilDone: false });
    const persisted = JSON.parse(JSON.stringify(first.status));
    logic.clearCampaign();
    logic.restartSendingFromState(persisted, () => {}, () => {});
    const progress = [];
    logic.restartSendingFromState(persisted, (p) => progress.push(p.status), () => {});
    assert.equal(logic.stopSending(persisted.id), true);
    assert.equal(current().status, 'stopped');
    assert.equal(progress[progress.length - 1], 'stopped');
    assert.equal(logic.resumeSending(persisted.id), false);

    const done = await runCampaign([['ok']]);
    assert.equal(done.status.status, 'finished');
    assert.equal(logic.stopSending(done.status.id), true);
    assert.equal(current().status, 'finished');
    assert.equal(current().lastEvent.type, 'finished');
});
