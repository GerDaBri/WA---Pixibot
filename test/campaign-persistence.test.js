// La lista de no entregados ya no viaja en cada aviso de progreso ni se escribe por
// contacto, y la reanudación tras reiniciar la app no la pierde. Corre el lazo real.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');

const logic = require('../bot/whatsapp-logic');
const { createCampaignPersistence, withoutFailedList, SETTLED_STATUSES } = require('../electron/campaign-persistence');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixibot-persist-'));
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

/** Almacén en memoria que cuenta escrituras y bytes, como electron-store reescribiendo su archivo. */
function countingStore() {
    const data = new Map();
    const store = {
        writes: 0,
        bytesWritten: 0,
        maxWriteBytes: 0,
        get: (key) => (data.has(key) ? JSON.parse(data.get(key)) : undefined),
        set: (key, value) => {
            data.set(key, JSON.stringify(value));
            const fileBytes = [...data.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
            store.writes++;
            store.bytesWritten += fileBytes;
            store.maxWriteBytes = Math.max(store.maxWriteBytes, fileBytes);
        },
        delete: (key) => { data.delete(key); store.writes++; }
    };
    return store;
}

const OUTCOME_ERRORS = {
    'bad-request': () => new Error('bad-request'),
    other: () => new Error('')
};

function fakeAdapter(outcomes) {
    return {
        isAuthenticated: () => true,
        getConnectionState: () => 'open',
        getPhoneNumber: () => '50400000000',
        verifyConnectionAlive: async () => true,
        ensureConnectionReady: async () => false,
        updateActivity: () => {},
        checkNumberRegistered: async () => ({ exists: true, checked: true }),
        sendTextMessage: (numero) => {
            const outcome = outcomes.get(String(numero));
            return outcome === 'ok' ? Promise.resolve({ key: { id: 'x' } }) : Promise.reject(OUTCOME_ERRORS[outcome]());
        },
        sendMediaMessage: () => Promise.reject(new Error('sin multimedia en esta prueba')),
        destroy: async () => {}
    };
}

function numberFor(index) {
    return `5049${String(index).padStart(7, '0')}`;
}

function writeExcel(count) {
    const rows = Array.from({ length: count }, (_, i) => ({ item: i + 1, numero: numberFor(i), nombre: `Cliente ${i + 1}` }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Hoja1');
    const excelPath = path.join(tmpDir, `c-${Date.now()}-${Math.random().toString(36).slice(2)}.xlsx`);
    XLSX.writeFile(workbook, excelPath);
    return excelPath;
}

const CONFIG = {
    message: 'Hola {{nombre}}', messageType: 1, pausaCada: 1000, pausaMinima: 0, pausaMaxima: 0,
    sendDelay: 0, maxRetries: 1, timeout: 5, countryCode: '504', validateNumbers: true,
    throttleStepMs: 0, rateLimitCooldownBaseMs: 0, skipSpacingMinMs: 0, skipSpacingMaxMs: 0
};

async function waitUntilSettled(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!['running', 'stopping'].includes(logic.getCampaignStatus().status)) return;
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    throw new Error('La campaña no se detuvo a tiempo');
}

test('withoutFailedList quita solo la lista', () => {
    const campaign = { id: 'c', status: 'running', failedCount: 2, failedContacts: [{ index: 0 }], stats: {} };
    assert.deepEqual(withoutFailedList(campaign), { id: 'c', status: 'running', failedCount: 2, stats: {} });
    assert.equal(withoutFailedList(null), null);
    assert.deepEqual([...SETTLED_STATUSES].sort(), ['finished', 'paused', 'stopped']);
});

test('la lista se escribe solo al quedar quieta la campaña y la reanudación tras reiniciar no la pierde', async () => {
    // 2 fallos comunes, éxitos en medio, 3 rechazos que pausan por restricción y 2 contactos más.
    const plan = ['ok', 'other', 'ok', 'other', 'ok', 'bad-request', 'bad-request', 'bad-request', 'ok', 'ok'];
    const outcomes = new Map(plan.map((outcome, i) => [numberFor(i), outcome]));
    logic.clearCampaign();
    logic.setAdapterForTesting(fakeAdapter(outcomes));

    const campaignStore = countingStore();
    const failedStore = countingStore();
    const persistence = createCampaignPersistence({ campaignStore, failedStore });
    const toRenderer = [];
    const onProgress = (progress) => {
        persistence.onProgress(progress);
        toRenderer.push(withoutFailedList(progress));
    };

    await logic.startSending({ ...CONFIG, excelPath: writeExcel(plan.length) }, onProgress, () => {}, 0, null, null);
    await waitUntilSettled();

    const paused = logic.getCampaignStatus();
    assert.equal(paused.status, 'paused');
    assert.equal(paused.lastEvent.type, 'paused_restriction');
    assert.equal(paused.failedContacts.length, 5);

    // Ningún aviso al renderer lleva la lista, y el estado de la campaña guardado tampoco.
    assert.ok(toRenderer.length >= plan.length - 2);
    assert.ok(toRenderer.every(update => !('failedContacts' in update)));
    assert.ok(!('failedContacts' in campaignStore.get('campaign')));
    // La lista se escribió una sola vez (al pausar), no por contacto.
    assert.equal(failedStore.writes, 1);
    assert.ok(campaignStore.writes >= plan.length - 2, 'el estado liviano sí se guarda por contacto');

    // «Reinicio»: otro proceso lee lo guardado y retoma.
    logic.clearCampaign();
    const afterRestart = createCampaignPersistence({ campaignStore, failedStore });
    const stored = afterRestart.loadStored();
    assert.equal(stored.failedContacts.length, 5);
    assert.deepEqual(stored.failedContacts.map(f => f.index), [1, 3, 5, 6, 7]);

    const updatesAfterRestart = [];
    logic.restartSendingFromState(stored, (progress) => {
        afterRestart.onProgress(progress);
        updatesAfterRestart.push(progress);
    }, () => {});
    const restored = logic.getCampaignStatus();
    assert.equal(restored.status, 'paused');
    assert.equal(restored.failedContacts.length, 5);
    assert.ok(restored.restriction, 'el aviso de restricción también sobrevive');
    assert.equal(failedStore.writes, 1, 'retomar sin cambios no reescribe la lista');

    // Se reanuda y termina: la lista final conserva lo de antes del reinicio.
    logic.resumeSending(restored.id);
    await waitUntilSettled();
    const finished = logic.getCampaignStatus();
    assert.equal(finished.status, 'finished');
    assert.equal(finished.sent, 5);
    assert.equal(finished.failedCount, 5);
    assert.equal(afterRestart.loadStored().failedContacts.length, 5);
});

test('una campaña de 20.000 fallidos no reescribe 1,5 MB por contacto', () => {
    const campaignStore = countingStore();
    const failedStore = countingStore();
    const persistence = createCampaignPersistence({ campaignStore, failedStore });
    const failedContacts = [];
    const base = { id: 'campaign-1', status: 'running', config: { message: 'Hola', excelPath: 'x.xlsx' }, sent: 0, total: 20000 };
    for (let i = 0; i < 20000; i++) {
        failedContacts.push({ index: i, numero: numberFor(i), motivo: 'WhatsApp rechazó el mensaje' });
        persistence.onProgress({ ...base, failedCount: i + 1, failedContacts });
    }
    persistence.onProgress({ ...base, status: 'paused', failedCount: 20000, failedContacts });
    assert.equal(failedStore.writes, 1);
    assert.ok(campaignStore.maxWriteBytes < 2048, `cada escritura del estado: ${campaignStore.maxWriteBytes} bytes`);
    assert.ok(failedStore.maxWriteBytes > 1000000, 'la lista completa sí se guardó una vez');
});

function memoryJournal() {
    const journal = {
        text: '',
        bytesAppended: 0,
        appends: 0,
        append: (chunk) => { journal.text += chunk; journal.bytesAppended += Buffer.byteLength(chunk); journal.appends++; },
        read: () => journal.text,
        clear: () => { journal.text = ''; }
    };
    return journal;
}

test('clase: un cierre forzado en cualquier punto deja la lista guardada igual al contador', () => {
    // Secuencia con éxitos, fallos y omitidos, una pausa en el medio y otra campaña al final.
    const steps = [];
    for (let i = 0; i < 60; i++) steps.push(i % 3 === 0 ? 'ok' : (i % 3 === 1 ? 'failed' : 'skipped'));
    for (let crashAt = 0; crashAt <= steps.length; crashAt++) {
        const campaignStore = countingStore();
        const failedStore = countingStore();
        const journal = memoryJournal();
        const persistence = createCampaignPersistence({ campaignStore, failedStore, journal });
        const failedContacts = [];
        let failedCount = 0;
        let skippedCount = 0;
        for (let i = 0; i < crashAt; i++) {
            if (steps[i] === 'failed') failedCount++;
            if (steps[i] === 'skipped') skippedCount++;
            if (steps[i] !== 'ok') failedContacts.push({ index: i, numero: numberFor(i), motivo: steps[i] });
            const status = i === 30 ? 'paused' : 'running';
            persistence.onProgress({ id: 'campaign-1', status, failedCount, skippedCount, failedContacts: [...failedContacts] });
        }
        // Cierre forzado: no hay saveFull. Otro proceso lee lo que quedó en disco.
        const stored = createCampaignPersistence({ campaignStore, failedStore, journal }).loadStored();
        const savedLength = stored && Array.isArray(stored.failedContacts) ? stored.failedContacts.length : 0;
        assert.equal(savedLength, failedCount + skippedCount, `corte en el paso ${crashAt}`);
        if (stored && stored.failedContacts) {
            assert.deepEqual(stored.failedContacts.map(f => f.index), failedContacts.map(f => f.index), `orden e índices en el paso ${crashAt}`);
        }
        assert.ok(failedStore.writes <= 1, `la lista completa solo se escribe al pausar (paso ${crashAt}: ${failedStore.writes})`);
    }
});

test('anexo: una línea cortada a medias no rompe la lectura y la lista de otra campaña no se mezcla', () => {
    const campaignStore = countingStore();
    const failedStore = countingStore();
    const journal = memoryJournal();
    const persistence = createCampaignPersistence({ campaignStore, failedStore, journal });
    const items = [{ index: 1, numero: numberFor(1), motivo: 'x' }, { index: 4, numero: numberFor(4), motivo: 'y' }];
    persistence.onProgress({ id: 'campaign-1', status: 'running', failedCount: 2, failedContacts: items });
    journal.text += '{"c":"campaign-1","i":9,"n":"5049';
    journal.text += '\n{"c":"campaign-otra","i":7,"n":"1","m":"z"}\n';
    const stored = createCampaignPersistence({ campaignStore, failedStore, journal }).loadStored();
    assert.deepEqual(stored.failedContacts.map(f => f.index), [1, 4]);
});

test('anexo: tras una línea cortada, lo que se anota después de reabrir no se pierde', () => {
    const campaignStore = countingStore();
    const failedStore = countingStore();
    const journal = memoryJournal();
    const items = [{ index: 1, numero: numberFor(1), motivo: 'x' }];
    createCampaignPersistence({ campaignStore, failedStore, journal })
        .onProgress({ id: 'campaign-1', status: 'running', failedCount: 1, failedContacts: items });
    journal.text += '{"c":"campaign-1","i":9,"n":"5049';
    const reopened = createCampaignPersistence({ campaignStore, failedStore, journal });
    const restored = reopened.loadStored();
    const next = [...restored.failedContacts, { index: 12, numero: numberFor(12), motivo: 'y' }];
    reopened.onProgress({ id: 'campaign-1', status: 'running', failedCount: 2, failedContacts: next });
    const again = createCampaignPersistence({ campaignStore, failedStore, journal }).loadStored();
    assert.deepEqual(again.failedContacts.map(f => f.index), [1, 12]);
});

test('disco lleno al guardar la lista: no corta el aviso y el anexo la conserva', () => {
    const campaignStore = countingStore();
    const failingStore = { get: () => undefined, set: () => { throw new Error('ENOSPC'); }, delete: () => {} };
    const journal = memoryJournal();
    const errors = [];
    const persistence = createCampaignPersistence({ campaignStore, failedStore: failingStore, journal, onError: (e) => errors.push(e.message) });
    const items = [{ index: 2, numero: numberFor(2), motivo: 'x' }];
    persistence.onProgress({ id: 'campaign-1', status: 'running', failedCount: 1, failedContacts: items });
    assert.doesNotThrow(() => persistence.onProgress({ id: 'campaign-1', status: 'paused', failedCount: 1, failedContacts: items }));
    assert.doesNotThrow(() => persistence.saveFull({ id: 'campaign-1', status: 'paused', failedCount: 1, failedContacts: items }));
    assert.ok(errors.includes('ENOSPC'));
    const stored = createCampaignPersistence({ campaignStore, failedStore: failingStore, journal }).loadStored();
    assert.deepEqual(stored.failedContacts.map(f => f.index), [2]);
});

test('anexo: 20.000 no entregados escriben bytes en proporción a la lista, no a su cuadrado', () => {
    const campaignStore = countingStore();
    const failedStore = countingStore();
    const journal = memoryJournal();
    const persistence = createCampaignPersistence({ campaignStore, failedStore, journal });
    const failedContacts = [];
    const base = { id: 'campaign-1', status: 'running', sent: 0, total: 20000 };
    for (let i = 0; i < 20000; i++) {
        failedContacts.push({ index: i, numero: numberFor(i), motivo: 'WhatsApp rechazó el mensaje' });
        persistence.onProgress({ ...base, failedCount: i + 1, failedContacts });
    }
    assert.equal(failedStore.writes, 0, 'mientras envía no se reescribe la lista');
    assert.ok(journal.bytesAppended < 20000 * 120, `anexo: ${journal.bytesAppended} bytes`);
    persistence.onProgress({ ...base, status: 'paused', failedCount: 20000, failedContacts });
    assert.equal(failedStore.writes, 1);
    assert.equal(journal.text, '', 'al guardar la lista completa el anexo se vacía');
    assert.equal(createCampaignPersistence({ campaignStore, failedStore, journal }).loadStored().failedContacts.length, 20000);
});

test('anexo en archivo: se escribe, se lee y se borra', () => {
    const { createFileJournal } = require('../electron/campaign-persistence');
    const file = path.join(tmpDir, 'journal-test.jsonl');
    const journal = createFileJournal(file);
    assert.equal(journal.read(), '');
    journal.append('a\n');
    journal.append('b\n');
    assert.equal(journal.read(), 'a\nb\n');
    journal.clear();
    assert.equal(fs.existsSync(file), false);
    journal.clear();
});

test('guardado completo al cerrar la app: escribe la lista aunque la campaña siga corriendo', () => {
    const campaignStore = countingStore();
    const failedStore = countingStore();
    const persistence = createCampaignPersistence({ campaignStore, failedStore });
    const running = { id: 'campaign-2', status: 'running', failedContacts: [{ index: 3, numero: '1', motivo: 'Otro error' }] };
    persistence.onProgress(running);
    assert.equal(failedStore.writes, 0);
    assert.equal(persistence.saveFull(running), true);
    assert.equal(failedStore.writes, 1);
    assert.equal(createCampaignPersistence({ campaignStore, failedStore }).loadStored().failedContacts.length, 1);
    // Caso contrario: una campaña inactiva no se guarda.
    assert.equal(persistence.saveFull({ id: 'x', status: 'inactive' }), false);
});

test('la lista de otra campaña no se mezcla y el formato anterior se sigue leyendo', () => {
    const campaignStore = countingStore();
    const failedStore = countingStore();
    failedStore.set('list', { campaignId: 'campaign-vieja', items: [{ index: 0, numero: '1', motivo: 'x' }] });
    campaignStore.set('campaign', { id: 'campaign-nueva', status: 'paused' });
    const persistence = createCampaignPersistence({ campaignStore, failedStore });
    assert.equal(persistence.loadStored().failedContacts, undefined);

    campaignStore.set('campaign', { id: 'campaign-v1', status: 'paused', failedContacts: [{ index: 2, numero: '2', motivo: 'y' }] });
    assert.equal(persistence.loadStored().failedContacts.length, 1);

    persistence.clear();
    assert.equal(persistence.loadStored(), null);
    assert.equal(failedStore.get('list'), undefined);
});
