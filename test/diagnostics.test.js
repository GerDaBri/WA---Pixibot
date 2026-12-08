const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const {
    DIAGNOSTIC_LOG_BYTES,
    readRecentLog,
    encodeNote,
    buildDiagnosticBody,
    failureKind
} = require('../electron/diagnostics');
const { isRenewedToken, joinServerUrl } = require('../electron/license-server');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixibot-diag-'));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function logsDir(files) {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'logs-'));
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    return dir;
}

function lines(prefix, count, width = 100) {
    return Array.from({ length: count }, (_, i) => `${prefix} ${String(i).padStart(7, '0')} `.padEnd(width - 1, '.') + '\n').join('');
}

test('registro: con app.log chico completa con el final de app1.log, en orden', async () => {
    const dir = logsDir({ 'app1.log': lines('viejo', 30000), 'app.log': lines('nuevo', 10) });
    const text = await readRecentLog(dir);
    assert.ok(Buffer.byteLength(text) <= DIAGNOSTIC_LOG_BYTES);
    assert.ok(Buffer.byteLength(text) > DIAGNOSTIC_LOG_BYTES - 200);
    assert.ok(text.endsWith(lines('nuevo', 10)), 'app.log completo al final');
    assert.ok(text.includes('viejo 0029999'), 'lo último de app1.log');
    assert.ok(!text.includes('viejo 0000000'), 'lo más viejo queda afuera');
    assert.match(text.split('\n')[0], /^viejo \d{7} \.+$/, 'la primera línea está entera');
});

test('registro: con app.log grande no se lee app1.log', async () => {
    const dir = logsDir({ 'app1.log': lines('viejo', 100), 'app.log': lines('nuevo', 30000) });
    const text = await readRecentLog(dir);
    assert.ok(!text.includes('viejo'));
    assert.ok(Buffer.byteLength(text) <= DIAGNOSTIC_LOG_BYTES);
    assert.ok(text.includes('nuevo 0029999'));
});

test('registro: sin archivos devuelve vacío; con solo app.log, lo devuelve entero', async () => {
    assert.equal(await readRecentLog(logsDir({})), '');
    assert.equal(await readRecentLog(logsDir({ 'app.log': 'una línea\n' })), 'una línea\n');
});

test('cuerpo del diagnóstico: gzip válido, tapado y sin números completos', async () => {
    const dir = logsDir({
        'app1.log': '2026-12-08T19:00:00.000Z [INFO]: Login ok for ventas@teknopro.hn\n',
        'app.log': '2026-12-08T19:03:00.000Z [ERROR]: Failed to send message to 50499998888@s.whatsapp.net: bad-request\n'
    });
    const body = await buildDiagnosticBody(dir);
    assert.equal(body[0], 0x1f);
    assert.equal(body[1], 0x8b);
    const text = zlib.gunzipSync(body).toString('utf8');
    assert.ok(text.includes('504******88@s.whatsapp.net'));
    assert.ok(text.includes('v***@teknopro.hn'));
    assert.doesNotMatch(text, /\d{8,}/);
});

test('nota: base64 en UTF-8, recortada a 500 caracteres; vacía no viaja', () => {
    assert.equal(Buffer.from(encodeNote('Desde ayer no sale ningún mensaje'), 'base64').toString('utf8'), 'Desde ayer no sale ningún mensaje');
    const long = 'ñ'.repeat(800);
    assert.equal(Array.from(Buffer.from(encodeNote(long), 'base64').toString('utf8')).length, 500);
    assert.equal(encodeNote('   '), '');
    assert.equal(encodeNote(undefined), '');
});

test('fallo del envío en categorías que la pantalla explica', () => {
    assert.equal(failureKind({ networkError: true }), 'offline');
    assert.equal(failureKind({ status: 401 }), 'unauthorized');
    assert.equal(failureKind({ status: 403 }), 'unauthorized');
    assert.equal(failureKind({ status: 429 }), 'rate_limited');
    assert.equal(failureKind({ status: 413 }), 'too_large');
    assert.equal(failureKind({ status: 507 }), 'storage');
    for (const status of [400, 404, 411, 500]) assert.equal(failureKind({ status }), 'server');
});

test('token renovado: se guarda solo si viene uno distinto y con forma de token', () => {
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const current = `${part({ alg: 'HS256' })}.${part({ user_id: 1 })}.${part('firma-vieja')}`;
    const renewed = `${part({ alg: 'HS256' })}.${part({ user_id: 1 })}.${part('firma-nueva')}`;
    assert.equal(isRenewedToken(current, { valid: true, token: renewed }), true);
    assert.equal(isRenewedToken(current, { valid: true }), false);
    assert.equal(isRenewedToken(current, { valid: true, token: current }), false);
    assert.equal(isRenewedToken(current, { valid: true, token: 'no-es-un-token' }), false);
    assert.equal(isRenewedToken(current, { valid: true, token: 12345 }), false);
    assert.equal(isRenewedToken(current, null), false);
});

test('URL del servidor sin barras dobles', () => {
    assert.equal(joinServerUrl('http://localhost/servidor/', '/report'), 'http://localhost/servidor/report');
    assert.equal(joinServerUrl('https://licencias.example.com', '/diagnostic'), 'https://licencias.example.com/diagnostic');
});

test('clase: cada respuesta del servidor tiene un texto, y lo que no se arregla solo no promete que se arregla', () => {
    const { FAILURE_KINDS, failureKind } = require('../electron/diagnostics');
    const { DIAGNOSTIC_FAILURE_TEXTS } = require('../src/diagnosticTexts');
    const inputs = [{ networkError: true }, null];
    for (let status = 100; status < 600; status++) if (status !== 200) inputs.push({ status });
    const seen = new Set();
    for (const input of inputs) {
        const kind = failureKind(input);
        assert.ok(FAILURE_KINDS.includes(kind), `${JSON.stringify(input)} -> ${kind}`);
        assert.ok(DIAGNOSTIC_FAILURE_TEXTS[kind], `sin texto para ${kind}`);
        seen.add(kind);
    }
    assert.deepEqual([...seen].sort(), [...FAILURE_KINDS].sort(), 'todos los tipos se alcanzan y todos tienen texto');
    assert.equal(failureKind({ status: 507 }), 'storage');
    for (const [kind, text] of Object.entries(DIAGNOSTIC_FAILURE_TEXTS)) {
        const promise = /prob[aá] de nuevo|unos minutos|más tarde/i.test(`${text.title} ${text.detail}`);
        assert.equal(promise, text.canRetry, `${kind}: el texto y el botón Reintentar tienen que decir lo mismo`);
    }
    assert.equal(DIAGNOSTIC_FAILURE_TEXTS.storage.title, 'No se pudo guardar el diagnóstico.');
    assert.equal(DIAGNOSTIC_FAILURE_TEXTS.storage.detail, 'Avisá a soporte.');
});
