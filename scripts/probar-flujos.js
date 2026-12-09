#!/usr/bin/env node
/**
 * Recorre los flujos de envío de punta a punta con el número de prueba, en ráfaga
 * (las esperas se acortan), sin tocar ningún WhatsApp real.
 *
 *   node scripts/probar-flujos.js                 todos los flujos
 *   node scripts/probar-flujos.js --flujo completo|reinicio|pausa-detener
 *   node scripts/probar-flujos.js --contactos 60 --conservar
 *
 * Usa el motor real (bot/whatsapp-logic.js), la persistencia real de la campaña
 * (electron/campaign-persistence.js) y el registro del número de prueba como «lado
 * de WhatsApp» para contar qué recibió cada contacto.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..');
const TIME_SCALE = 1 / 200;
const STEP_TIMEOUT_MS = 60000;

function parseArgs(argv) {
    const args = { flujo: 'todos', contactos: 40, conservar: false, hijo: false, dir: null, escenario: null };
    for (let i = 0; i < argv.length; i++) {
        const value = argv[i + 1];
        switch (argv[i]) {
            case '--flujo': args.flujo = value; i++; break;
            case '--contactos': args.contactos = Number(value); i++; break;
            case '--conservar': args.conservar = true; break;
            case '--hijo': args.hijo = true; break;
            case '--dir': args.dir = value; i++; break;
            case '--escenario': args.escenario = value; i++; break;
            default: break;
        }
    }
    if (!Number.isInteger(args.contactos) || args.contactos < 1 || args.contactos > 5000) {
        throw new Error('--contactos va de 1 a 5000');
    }
    return args;
}

// ----------------------------------------------------------------------------
// Entorno de una corrida: carpeta, Excel, almacenes y motor
// ----------------------------------------------------------------------------

function createJsonStore(filePath) {
    const read = () => {
        try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return {}; }
    };
    const write = (data) => {
        const tmp = `${filePath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data));
        fs.renameSync(tmp, filePath);
    };
    return {
        get: (key) => read()[key],
        set: (key, value) => { const data = read(); data[key] = value; write(data); },
        delete: (key) => { const data = read(); delete data[key]; write(data); }
    };
}

function numberFor(index) {
    // Uno de cada diez termina en 00: el número de prueba dice que no tiene WhatsApp.
    const tail = index % 10 === 9 ? '00' : String(10 + (index % 89)).padStart(2, '0');
    return `9${String(index).padStart(5, '0')}${tail}`;
}

function writeExcel(dir, count) {
    const rows = Array.from({ length: count }, (_, i) => ({ item: i + 1, numero: numberFor(i), nombre: `Cliente ${i + 1}` }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Hoja1');
    const excelPath = path.join(dir, 'contactos.xlsx');
    XLSX.writeFile(workbook, excelPath);
    return excelPath;
}

function campaignConfig(excelPath) {
    return {
        excelPath,
        message: 'Hola {{nombre}}, este es un mensaje de prueba.',
        messageType: 1,
        pausaCada: 10,
        pausaMinima: 1,
        pausaMaxima: 2,
        sendDelay: 5,
        maxRetries: 3,
        timeout: 60000,
        countryCode: '504',
        validateNumbers: true
    };
}

function silenceConsole() {
    const saved = {};
    for (const method of ['log', 'warn', 'error', 'info']) {
        saved[method] = console[method];
        console[method] = () => {};
    }
    return () => Object.assign(console, saved);
}

function openEngine(dir, scenario) {
    const logic = require(path.join(ROOT, 'bot', 'whatsapp-logic'));
    const { createCampaignPersistence, createFileJournal } = require(path.join(ROOT, 'electron', 'campaign-persistence'));
    logic.enableTestMode({ scenario, timeScale: TIME_SCALE });
    const persistence = createCampaignPersistence({
        campaignStore: createJsonStore(path.join(dir, 'campana.json')),
        failedStore: createJsonStore(path.join(dir, 'no-entregados.json')),
        journal: createFileJournal(path.join(dir, 'no-entregados.journal'))
    });
    const sessionPath = path.join(dir, 'session');
    const panel = [];
    const onProgress = (progress) => { if (progress && progress.id) persistence.onProgress(progress); };
    const onLog = (line) => panel.push(line);

    let readyCount = 0;
    const connect = () => logic.initializeClient(
        sessionPath,
        () => {},
        () => { readyCount++; },
        (reason) => {
            persistence.saveFull(logic.getCampaignStatus());
            // Como App.js: tras un cierre de sesión pide un QR nuevo.
            if (reason === 'LOGOUT') setTimeout(() => { void connect(); }, 5);
        },
        () => {},
        null
    );
    return { logic, persistence, panel, onProgress, onLog, connect, readyCount: () => readyCount };
}

async function waitFor(condition, label, timeoutMs = STEP_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error(`Tiempo agotado esperando: ${label}`);
}

const isReady = (logic) => logic.getClientStatus().status === 'ready';

/** Como la persona: reanuda cada pausa automática (tras reconectar si hizo falta) hasta terminar. */
async function driveToEnd(engine, maxResumes = 40) {
    const { logic } = engine;
    const pauses = [];
    for (;;) {
        await waitFor(() => !['running', 'pausing'].includes(logic.getCampaignStatus().status), 'que la campaña se detenga o pause');
        const status = logic.getCampaignStatus();
        if (status.status !== 'paused') return { status, pauses };
        pauses.push(status.lastEvent ? status.lastEvent.type : 'sin-evento');
        if (pauses.length > maxResumes) throw new Error('Demasiadas pausas');
        await waitFor(() => isReady(logic), 'que WhatsApp vuelva a estar conectado');
        logic.resumeSending(status.id);
        await waitFor(() => logic.getCampaignStatus().status !== 'paused', 'que la campaña se reanude');
    }
}

// ----------------------------------------------------------------------------
// Comprobaciones contra el registro del número de prueba
// ----------------------------------------------------------------------------

function ledgerOf(dir) {
    const { readLedger, LEDGER_FILE } = require(path.join(ROOT, 'bot', 'adapters', 'test-adapter'));
    return readLedger(path.join(dir, LEDGER_FILE));
}

function checkDeliveries(dir, status, total, checks) {
    const { findDuplicates, LEDGER_FILE } = require(path.join(ROOT, 'bot', 'adapters', 'test-adapter'));
    const ledger = ledgerOf(dir);
    const duplicates = findDuplicates(path.join(dir, LEDGER_FILE));
    const delivered = new Set(ledger.filter(e => e.resultado === 'entregado').map(e => e.numero));
    const noWhatsApp = Array.from({ length: total }, (_, i) => `504${numberFor(i)}`).filter(n => n.endsWith('00'));

    checks.push(['ningún contacto recibió el mensaje dos veces', duplicates.length === 0,
        duplicates.length ? duplicates.map(d => `${d.numero} x${d.veces}`).join(', ') : `${delivered.size} contactos con un solo mensaje`]);
    checks.push(['no se intentó enviar a los números sin WhatsApp', noWhatsApp.every(n => !ledger.some(e => e.numero === n)),
        `${noWhatsApp.length} números sin WhatsApp`]);
    const processed = status.sent + status.failedCount + status.skippedCount + (status.untrackedCount || 0);
    checks.push(['enviados + no entregados + omitidos = total', processed === total,
        `${status.sent} + ${status.failedCount} + ${status.skippedCount} = ${processed} de ${total}`]);
    const { ERROR_REASONS, ERROR_CLASSES, UNCONFIRMED_SEND_REASON } = require(path.join(ROOT, 'bot', 'utils', 'send-errors'));
    const unconfirmedReasons = [UNCONFIRMED_SEND_REASON, ERROR_REASONS[ERROR_CLASSES.TIMEOUT], ERROR_REASONS[ERROR_CLASSES.MEDIA]];
    const unconfirmed = new Set((status.failedContacts || []).filter(f => unconfirmedReasons.includes(f.motivo)).map(f => `504${f.numero}`.replace(/^504504/, '504')));
    const deliveredUnconfirmed = [...delivered].filter(n => unconfirmed.has(n)).length;
    checks.push(['cada mensaje que recibió WhatsApp figura como enviado o como «sin confirmación»', status.sent + deliveredUnconfirmed === delivered.size,
        `app: ${status.sent} enviados + ${deliveredUnconfirmed} sin confirmación; WhatsApp: ${delivered.size}`]);
}

function report(name, checks, extra = '') {
    const failed = checks.filter(([, ok]) => !ok);
    console.log(`\n== ${name}: ${failed.length === 0 ? 'PASA' : `FALLA (${failed.length})`}${extra ? ` · ${extra}` : ''}`);
    for (const [label, ok, detail] of checks) {
        console.log(`  ${ok ? 'PASA ' : 'FALLA'} ${label}${detail ? ` — ${detail}` : ''}`);
    }
    return failed.length === 0;
}

// ----------------------------------------------------------------------------
// Flujos
// ----------------------------------------------------------------------------

async function flowCompleto(baseDir, total) {
    const dir = fs.mkdtempSync(path.join(baseDir, 'completo-'));
    const restore = silenceConsole();
    const checks = [];
    let result;
    try {
        const engine = openEngine(dir, 'completo');
        const { logic } = engine;
        await engine.connect();
        await waitFor(() => isReady(logic), 'el escaneo del QR');
        checks.push(['el QR se escanea y queda conectado', true, `número ${logic.getClientStatus().phoneNumber}`]);

        const started = Date.now();
        void logic.startSending(campaignConfig(writeExcel(dir, total)), engine.onProgress, engine.onLog, 0, null, null);
        result = await driveToEnd(engine);
        const { status, pauses } = result;

        checks.push(['la campaña termina', status.status === 'finished', `estado ${status.status} en ${((Date.now() - started) / 1000).toFixed(1)} s`]);
        checks.push(['tres rechazos seguidos pausan por bloqueo', pauses.includes('paused_restriction'), `pausas: ${pauses.join(', ') || 'ninguna'}`]);
        checks.push(['el cierre de sesión desde el teléfono pausa y pide QR', pauses.includes('paused_session') && engine.readyCount() >= 2,
            `conexiones: ${engine.readyCount()}`]);
        checks.push(['el límite de WhatsApp no cuenta como no entregado', status.stats.errorCounts['rate-limit'] >= 1,
            `límites: ${status.stats.errorCounts['rate-limit']}`]);
        checks.push(['la lista de no entregados trae a los no entregados y a los omitidos', status.failedContacts.length === status.failedCount + status.skippedCount,
            `${status.failedContacts.length} en la lista`]);
        checkDeliveries(dir, status, total, checks);
        logic.clearCampaign();
        await logic.destroyClientInstance?.();
    } finally {
        restore();
    }
    return report('Campaña completa con bloqueo, sesión cerrada, corte, límite y cierre de sesión', checks);
}

async function flowPausaDetener(baseDir, total) {
    const dir = fs.mkdtempSync(path.join(baseDir, 'pausa-'));
    const restore = silenceConsole();
    const checks = [];
    try {
        const engine = openEngine(dir, 'normal');
        const { logic } = engine;
        await engine.connect();
        await waitFor(() => isReady(logic), 'el escaneo del QR');
        void logic.startSending(campaignConfig(writeExcel(dir, total)), engine.onProgress, engine.onLog, 0, null, null);

        const delivered = () => ledgerOf(dir).filter(e => e.resultado === 'entregado').length;
        await waitFor(() => delivered() >= 5, '5 entregados');
        const { id } = logic.getCampaignStatus();
        logic.pauseSending(id);
        const atPause = delivered();
        await new Promise(resolve => setTimeout(resolve, 500));
        checks.push(['en pausa no sale ningún mensaje más (salvo el que estaba en curso)', delivered() - atPause <= 1,
            `${delivered() - atPause} después de pausar`]);

        logic.resumeSending(id);
        await waitFor(() => delivered() >= atPause + 2, '2 entregados más');
        // La persona toca «Pausar» y «Reanudar» seguido, varias veces.
        for (let n = 0; n < 5; n++) {
            logic.pauseSending(id);
            logic.resumeSending(id);
            await new Promise(resolve => setTimeout(resolve, 7));
        }
        await waitFor(() => delivered() >= atPause + 5, '5 entregados más');
        logic.stopSending(id);
        const atStop = delivered();
        await waitFor(() => logic.getCampaignStatus().status === 'stopped', 'que quede detenida');
        await new Promise(resolve => setTimeout(resolve, 500));
        checks.push(['detenida no sale ningún mensaje más (salvo el que estaba en curso)', delivered() - atStop <= 1,
            `${delivered() - atStop} después de detener`]);

        const stored = engine.persistence.loadStored();
        checks.push(['una campaña detenida queda guardada como detenida (al reabrir no se retoma)', stored && stored.status === 'stopped',
            `guardada: ${stored ? stored.status : 'nada'}`]);
        const status = logic.getCampaignStatus();
        const processed = status.sent + status.failedCount + status.skippedCount;
        checks.push(['los procesados coinciden con el avance', processed === status.currentIndex,
            `${processed} procesados, avance ${status.currentIndex}`]);
        const { findDuplicates, LEDGER_FILE } = require(path.join(ROOT, 'bot', 'adapters', 'test-adapter'));
        const duplicates = findDuplicates(path.join(dir, LEDGER_FILE));
        checks.push(['ningún contacto recibió el mensaje dos veces', duplicates.length === 0, `${duplicates.length} duplicados`]);
        logic.clearCampaign();
    } finally {
        restore();
    }
    return report('Pausar, reanudar y detener', checks);
}

/** Proceso hijo: abre la app de prueba, retoma la campaña guardada (o la empieza) y envía. */
async function childMain(args) {
    silenceConsole();
    const engine = openEngine(args.dir, args.escenario || 'normal');
    const { logic, persistence } = engine;
    await engine.connect();
    await waitFor(() => isReady(logic), 'conexión');

    const stored = persistence.loadStored();
    if (stored && (stored.status === 'running' || stored.status === 'paused')) {
        // Como main.js al abrir: restaura en pausa y la persona reanuda.
        logic.restartSendingFromState(stored, engine.onProgress, engine.onLog, null);
        logic.resumeSending(stored.id);
    } else if (!stored) {
        void logic.startSending(campaignConfig(path.join(args.dir, 'contactos.xlsx')), engine.onProgress, engine.onLog, 0, null, null);
    }
    const { status } = await driveToEnd(engine);
    persistence.saveFull(status);
    process.exit(0);
}

function runChild(dir, killAfterDeliveries) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [__filename, '--hijo', '--dir', dir], { stdio: 'ignore' });
        let killed = false;
        const ledgerPath = path.join(dir, 'prueba-envios.jsonl');
        const startCount = fs.existsSync(ledgerPath) ? ledgerOf(dir).length : 0;
        const watcher = setInterval(() => {
            if (killAfterDeliveries === null) return;
            const delivered = ledgerOf(dir).length - startCount;
            if (delivered >= killAfterDeliveries && !killed) {
                killed = true;
                child.kill('SIGKILL');
            }
        }, 2);
        const guard = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('El proceso de prueba no terminó')); }, STEP_TIMEOUT_MS);
        child.on('exit', (code) => {
            clearInterval(watcher);
            clearTimeout(guard);
            resolve({ code, killed });
        });
    });
}

async function flowReinicio(baseDir, total) {
    const dir = fs.mkdtempSync(path.join(baseDir, 'reinicio-'));
    writeExcel(dir, total);
    const checks = [];
    const killPoints = [3, 1, 4, 2, 5, 1, 3];
    let restarts = 0;
    for (const point of killPoints) {
        const { killed } = await runChild(dir, point);
        if (!killed) break;
        restarts++;
    }
    const last = await runChild(dir, null);
    const { createCampaignPersistence, createFileJournal } = require(path.join(ROOT, 'electron', 'campaign-persistence'));
    const status = createCampaignPersistence({
        campaignStore: createJsonStore(path.join(dir, 'campana.json')),
        failedStore: createJsonStore(path.join(dir, 'no-entregados.json')),
        journal: createFileJournal(path.join(dir, 'no-entregados.journal'))
    }).loadStored();
    checks.push(['la app cerrada de golpe retoma donde quedó y termina', last.code === 0 && status && status.status === 'finished',
        `${restarts} cierres de golpe, estado final ${status ? status.status : 'nada'}`]);
    if (status) checkDeliveries(dir, status, total, checks);
    return report('Cierre de golpe de la app en medio del envío', checks);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.hijo) return childMain(args);

    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixibot-flujos-'));
    const flows = {
        completo: () => flowCompleto(baseDir, args.contactos),
        'pausa-detener': () => flowPausaDetener(baseDir, args.contactos),
        reinicio: () => flowReinicio(baseDir, Math.min(args.contactos, 40))
    };
    const selected = args.flujo === 'todos' ? Object.keys(flows) : [args.flujo];
    let allOk = true;
    try {
        for (const name of selected) {
            if (!flows[name]) throw new Error(`Flujo desconocido: ${name}`);
            // Cada flujo en su propio proceso: el motor guarda estado global.
            if (args.flujo === 'todos') {
                const code = await new Promise((resolve) => {
                    const child = spawn(process.execPath, [__filename, '--flujo', name, '--contactos', String(args.contactos), ...(args.conservar ? ['--conservar'] : [])], { stdio: 'inherit' });
                    child.on('exit', resolve);
                });
                allOk = allOk && code === 0;
            } else {
                allOk = (await flows[name]()) && allOk;
            }
        }
    } finally {
        if (args.conservar) console.log(`\nArchivos de la corrida: ${baseDir}`);
        else fs.rmSync(baseDir, { recursive: true, force: true });
    }
    process.exit(allOk ? 0 : 1);
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exit(2);
});
