const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const winston = require('winston');

const {
    createAppLogFileTransport,
    APP_LOG_MAX_BYTES,
    APP_LOG_MAX_FILES
} = require('../bot/utils/logger');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixibot-log-test-'));

test.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function lineFormat() {
    return winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ timestamp, level, message }) => `${timestamp} [${level.toUpperCase()}]: ${message}`)
    );
}

function closeLogger(logger) {
    return new Promise((resolve) => {
        logger.on('finish', () => setTimeout(resolve, 50));
        logger.end();
    });
}

test('app.log rota a 5 MB con 3 archivos y escribe desde info', () => {
    const transport = createAppLogFileTransport(path.join(tmpRoot, 'config'));
    assert.equal(APP_LOG_MAX_BYTES, 5 * 1024 * 1024);
    assert.equal(APP_LOG_MAX_FILES, 3);
    assert.equal(transport.maxsize, 5 * 1024 * 1024);
    assert.equal(transport.maxFiles, 3);
    assert.equal(transport.tailable, true);
    assert.equal(transport.level, 'info');
    assert.equal(transport.filename, 'app.log');
    transport.close?.();
});

test('el nivel efectivo del archivo deja fuera el debug, aunque el logger pida debug', async () => {
    const dir = path.join(tmpRoot, 'nivel');
    fs.mkdirSync(dir);
    for (const loggerLevel of ['info', 'debug']) {
        const file = path.join(dir, 'app.log');
        if (fs.existsSync(file)) fs.rmSync(file);
        const logger = winston.createLogger({ level: loggerLevel, format: lineFormat(), transports: [createAppLogFileTransport(dir)] });
        logger.debug('Baileys Adapter: Credentials saved, disk verified: true');
        logger.debug('Baileys Adapter: Credentials backup created for x');
        logger.info('linea info visible');
        logger.warn('linea warn visible');
        await closeLogger(logger);
        const content = fs.readFileSync(file, 'utf8');
        assert.ok(content.includes('linea info visible'), loggerLevel);
        assert.ok(content.includes('linea warn visible'), loggerLevel);
        assert.ok(!content.includes('Credentials saved'), loggerLevel);
        assert.ok(!content.includes('Credentials backup created'), loggerLevel);
    }
});

test('al rotar no quedan más de 3 archivos y app.log es el más reciente', async () => {
    const dir = path.join(tmpRoot, 'rotacion');
    fs.mkdirSync(dir);
    const logger = winston.createLogger({
        level: 'info',
        format: lineFormat(),
        transports: [createAppLogFileTransport(dir, { maxsize: 2048 })]
    });
    for (let i = 0; i < 400; i++) {
        logger.info(`linea ${String(i).padStart(4, '0')} ${'x'.repeat(60)}`);
        if (i % 40 === 0) await new Promise(resolve => setTimeout(resolve, 5));
    }
    logger.info('ULTIMA LINEA');
    await closeLogger(logger);

    const files = fs.readdirSync(dir).sort();
    assert.ok(files.length <= 3, files.join(', '));
    assert.ok(files.includes('app.log'));
    for (const file of files) assert.match(file, /^app\d?\.log$/);

    // De más viejo a más nuevo: app2.log, app1.log, app.log (puede estar vacío si recién rotó).
    const ordered = ['app2.log', 'app1.log', 'app.log'].filter(f => files.includes(f));
    const lines = ordered.flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean));
    assert.match(lines[lines.length - 1], /ULTIMA LINEA/);
    const numbers = lines.map(l => (l.match(/linea (\d{4})/) || [])[1]).filter(Boolean).map(Number);
    assert.ok(numbers[0] > 0, 'las líneas más viejas se descartan');
    for (let i = 1; i < numbers.length; i++) assert.ok(numbers[i] > numbers[i - 1], 'orden cronológico');
});

test('clase: app.log se escribe con números, emails, tokens y carpeta de usuario ya tapados', async () => {
    const dir = path.join(tmpRoot, 'tapado');
    fs.mkdirSync(dir);
    const phones = ['50499998888', '99998888', '13055550123', '1234567890123456'];
    const forms = [
        (p) => `Message Send: Attempting to send message to ${p}`,
        (p) => `Failed to send message to ${p}@s.whatsapp.net: bad-request`,
        (p) => `Contacto ${p.slice(0, 3)} ${p.slice(3, 7)}-${p.slice(7)}`,
        (p) => `Contacto (${p.slice(0, 3)}) ${p.slice(3, 7)}.${p.slice(7)}`,
        (p) => `Supervisores: ["${p}"]`,
        (p) => `jid ${p}:12@lid`,
        (p) => `numero ${Array.from(p).join(' ')}`
    ];
    const logger = winston.createLogger({ level: 'info', format: lineFormat(), transports: [createAppLogFileTransport(dir)] });
    for (const phone of phones) for (const form of forms) logger.info(form(phone));
    logger.info('Login ok for ap.alvarez@gmail.com desde C:\\Users\\gbfe\\AppData\\Roaming\\pixibot');
    logger.warn('Objeto', { numero: '50477776666' });
    await closeLogger(logger);

    const content = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
    const digitsOnly = content.replace(/\D/g, '');
    for (const phone of phones) assert.ok(!digitsOnly.includes(phone), `quedó ${phone} en app.log`);
    assert.ok(!content.includes('ap.alvarez'));
    assert.ok(!content.includes('gbfe'));
    assert.ok(content.includes('a***@gmail.com'));
    assert.match(content, /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[INFO\]/, 'la fecha de cada línea sigue legible');
});

test('las líneas repetidas de credenciales del adaptador van a debug', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'bot', 'adapters', 'baileys-adapter.js'), 'utf8');
    for (const text of ['Credentials saved, disk verified', 'Credentials backup created for']) {
        const lines = source.split('\n').filter(line => line.includes('externalLogger') && line.includes(text));
        assert.equal(lines.length, 1, text);
        assert.match(lines[0], /externalLogger\?\.debug\(/, text);
    }
});

test('whatsapp-logic usa el logger de la app y no abre un segundo app.log', () => {
    const logic = require('../bot/whatsapp-logic');
    const external = winston.createLogger({ level: 'info', transports: [new winston.transports.Console({ silent: true })] });
    logic.setLogger(external);
    const dir = path.join(tmpRoot, 'sin-segundo');
    logic.initializeLogger(dir);
    assert.equal(logic.getLogger(), external);
    assert.equal(fs.existsSync(path.join(dir, 'app.log')), false);
});
