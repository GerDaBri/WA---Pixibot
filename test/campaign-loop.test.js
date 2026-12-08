// Corre el lazo real de startSending contra un adaptador falso que responde según un guion.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');

const logic = require('../bot/whatsapp-logic');
const { ERROR_CLASS_LIST, RESTRICTION_STREAK_TO_PAUSE } = require('../bot/utils/send-errors');

const RESTRICTION_PAUSE_MESSAGE = 'WhatsApp está rechazando los mensajes (3 seguidos). La campaña se pausó para no gastar contactos. Esperá entre 24 y 48 horas y comprobá desde el teléfono que podés enviar un mensaje normal antes de reanudar.';
const RESTRICTION_AGAIN_MESSAGE = 'WhatsApp volvió a rechazar el mensaje. La campaña sigue pausada.';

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
                expected.motivos.push([index, 'Tiempo de espera agotado']); break;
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
    assert.deepEqual(status.failedContacts, [{ index: 0, numero: numberFor(0), motivo: 'Error al subir el archivo' }]);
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
