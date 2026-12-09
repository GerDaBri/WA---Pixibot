// Número de prueba: QR, sesión guardada, guion de eventos, registro de envíos y la
// regla de que la ráfaga solo existe con el adaptador falso.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');

const { TestAdapter, findDuplicates, readLedger, LEDGER_FILE, SESSION_FILE, TEST_PHONE } = require('../bot/adapters/test-adapter');
const { createAdapter } = require('../bot/adapters');
const { classifySendError, ERROR_CLASSES } = require('../bot/utils/send-errors');
const logic = require('../bot/whatsapp-logic');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixibot-prueba-'));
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
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function freshDir() {
    return fs.mkdtempSync(path.join(tmpRoot, 'caso-'));
}

function waitForEvent(adapter, event, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`sin evento ${event}`)), timeoutMs);
        adapter.on(event, (...args) => { clearTimeout(timer); resolve(args); });
    });
}

test('sin sesión muestra un QR que se escanea solo; con sesión guardada conecta sin QR', async () => {
    const dir = freshDir();
    const sessionPath = path.join(dir, 'session');
    const first = new TestAdapter({ scenario: 'normal', timeScale: 0.01 });
    const qrs = [];
    const ready = new Promise(resolve => first.initialize(sessionPath, { onQrCode: (qr) => qrs.push(qr), onClientReady: resolve }));
    await ready;
    assert.equal(qrs.length, 1);
    assert.ok(fs.existsSync(path.join(sessionPath, SESSION_FILE)));
    assert.equal(first.isAuthenticated(), true);
    assert.equal(first.getPhoneNumber(), TEST_PHONE);
    await first.destroy();

    const second = new TestAdapter({ scenario: 'normal', timeScale: 0.01 });
    const qrsAgain = [];
    await new Promise(resolve => second.initialize(sessionPath, { onQrCode: (qr) => qrsAgain.push(qr), onClientReady: resolve }));
    assert.equal(qrsAgain.length, 0);
    await second.destroy();
});

test('el guion responde por número de intento y el registro sigue entre reinicios', async () => {
    const dir = freshDir();
    const sessionPath = path.join(dir, 'session');
    const scenario = { scanAfterMs: 1, events: [{ at: 2, type: 'restriction', times: 2 }, { at: 5, type: 'rate-limit' }] };
    const adapter = new TestAdapter({ scenario, timeScale: 0.01 });
    await new Promise(resolve => adapter.initialize(sessionPath, { onClientReady: resolve }));

    const outcomes = [];
    for (let i = 0; i < 4; i++) {
        try {
            await adapter.sendTextMessage(`99${i}`, 'hola', '504');
            outcomes.push('ok');
        } catch (error) {
            outcomes.push(classifySendError(error));
        }
    }
    assert.deepEqual(outcomes, ['ok', ERROR_CLASSES.RESTRICTION, ERROR_CLASSES.RESTRICTION, 'ok']);
    await adapter.destroy();

    // Otra «apertura de la app»: el 5.º intento sigue el guion.
    const reopened = new TestAdapter({ scenario, timeScale: 0.01 });
    await new Promise(resolve => reopened.initialize(sessionPath, { onClientReady: resolve }));
    await assert.rejects(reopened.sendTextMessage('995', 'hola', '504'), (error) => classifySendError(error) === ERROR_CLASSES.RATE_LIMIT);
    await reopened.destroy();

    const ledger = readLedger(path.join(dir, LEDGER_FILE));
    assert.deepEqual(ledger.map(e => e.resultado), ['entregado', 'rechazado', 'rechazado', 'entregado', 'limitado']);
    assert.equal(ledger[0].numero, '504990');
});

test('cerrar sesión desde el teléfono borra la sesión y avisa LOGOUT', async () => {
    const dir = freshDir();
    const sessionPath = path.join(dir, 'session');
    const adapter = new TestAdapter({ scenario: { scanAfterMs: 1, events: [{ at: 1, type: 'logout' }] }, timeScale: 0.01 });
    const events = [];
    await new Promise(resolve => adapter.initialize(sessionPath, {
        onClientReady: resolve,
        onAuthFailure: (m) => events.push(['auth', m]),
        onDisconnected: (r) => events.push(['disc', r])
    }));
    await assert.rejects(adapter.sendTextMessage('1', 'hola'), (error) => classifySendError(error) === ERROR_CLASSES.SESSION_CLOSED);
    assert.deepEqual(events, [['auth', 'LOGOUT'], ['disc', 'LOGOUT']]);
    assert.equal(fs.existsSync(path.join(sessionPath, SESSION_FILE)), false);
    assert.equal(adapter.isAuthenticated(), false);
    await adapter.destroy();
});

test('los números terminados en 00 no tienen WhatsApp; caso contrario, el resto sí', async () => {
    const dir = freshDir();
    const adapter = new TestAdapter({ scenario: 'normal', timeScale: 0.01 });
    await new Promise(resolve => adapter.initialize(path.join(dir, 'session'), { onClientReady: resolve }));
    assert.deepEqual(await adapter.checkNumberRegistered('9912300', '504'), { exists: false, checked: true });
    assert.deepEqual(await adapter.checkNumberRegistered('9912345', '504'), { exists: true, checked: true });
    await adapter.destroy();
});

test('findDuplicates cuenta solo lo entregado', () => {
    const dir = freshDir();
    const ledgerPath = path.join(dir, LEDGER_FILE);
    const lines = [
        { numero: 'a', resultado: 'entregado' },
        { numero: 'a', resultado: 'rechazado' },
        { numero: 'b', resultado: 'entregado' },
        { numero: 'b', resultado: 'entregado' }
    ];
    fs.writeFileSync(ledgerPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n{cortada');
    assert.deepEqual(findDuplicates(ledgerPath), [{ numero: 'b', veces: 2 }]);
});

test('escenario desconocido o evento inválido se rechazan', () => {
    assert.throws(() => new TestAdapter({ scenario: 'no-existe' }), /desconocido/);
    assert.throws(() => new TestAdapter({ scenario: { events: [{ at: 0, type: 'restriction' }] } }), /inválido/);
    assert.throws(() => new TestAdapter({ scenario: { events: [{ at: 1, type: 'explota' }] } }), /inválido/);
});

test('la fábrica crea el número de prueba solo con «prueba»; el resto es el WhatsApp real', () => {
    assert.equal(createAdapter('prueba', { scenario: 'normal' }).isTestAdapter, true);
    assert.notEqual(createAdapter('baileys').isTestAdapter, true);
});

test('el modo prueba rechaza un factor de tiempo fuera de rango', () => {
    assert.throws(() => logic.enableTestMode({ timeScale: 0 }), /fuera de rango/);
    assert.throws(() => logic.enableTestMode({ timeScale: 2 }), /fuera de rango/);
    assert.equal(logic.getTestMode(), null);
});

function writeExcel(count) {
    const rows = Array.from({ length: count }, (_, i) => ({ numero: `50499${String(i).padStart(6, '0')}`, nombre: `C${i}` }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Hoja1');
    const excelPath = path.join(freshDir(), 'c.xlsx');
    XLSX.writeFile(workbook, excelPath);
    return excelPath;
}

function plainFake(extra = {}) {
    return {
        isAuthenticated: () => true,
        getConnectionState: () => 'connected',
        getPhoneNumber: () => '50400000000',
        verifyConnectionAlive: async () => true,
        ensureConnectionReady: async () => true,
        updateActivity: () => {},
        checkNumberRegistered: async () => ({ exists: true, checked: true }),
        sendTextMessage: async () => ({ key: { id: 'x' } }),
        sendMediaMessage: async () => ({ key: { id: 'x' } }),
        destroy: async () => {},
        ...extra
    };
}

async function timedCampaign(fake) {
    logic.clearCampaign();
    logic.setAdapterForTesting(fake);
    const started = Date.now();
    await logic.startSending({
        excelPath: writeExcel(3), message: 'Hola', messageType: 1, pausaCada: 1000, pausaMinima: 0, pausaMaxima: 0,
        sendDelay: 1, maxRetries: 1, timeout: 5000, countryCode: '', validateNumbers: false,
        throttleStepMs: 0, rateLimitCooldownBaseMs: 0, skipSpacingMinMs: 0, skipSpacingMaxMs: 0
    }, () => {}, () => {}, 0, null, null);
    assert.equal(logic.getCampaignStatus().status, 'finished');
    return Date.now() - started;
}

test('clase: con el modo prueba encendido, la ráfaga solo ocurre con el número de prueba', async () => {
    logic.enableTestMode({ scenario: 'normal', timeScale: 1 / 100 });
    const burst = await timedCampaign(plainFake({ isTestAdapter: true }));
    assert.ok(burst < 800, `con el número de prueba tardó ${burst} ms`);

    // Caso contrario: cualquier otro adaptador (el WhatsApp real) respeta la espera completa.
    const real = await timedCampaign(plainFake());
    assert.ok(real >= 1900, `con otro adaptador tardó ${real} ms`);
});
