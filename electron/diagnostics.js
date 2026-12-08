/**
 * Diagnóstico que el cliente manda a soporte con un botón: el final del registro
 * de la app, con teléfonos, emails y tokens tapados, comprimido con gzip.
 * No se envían los mensajes ni el Excel: solo app.log y app1.log.
 */

const fsp = require('fs').promises;
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');

const { redactSensitive } = require('../bot/utils/redact');
const { authHeaders, requestLicenseServer } = require('./license-server');

const gzip = promisify(zlib.gzip);

const DIAGNOSTIC_LOG_BYTES = 2 * 1024 * 1024;
const NOTE_MAX_CHARS = 500;
const DIAGNOSTIC_TIMEOUT_MS = 60000;

// app.log es el más reciente; con la rotación (bot/utils/logger.js) el anterior queda en app1.log.
const LOG_FILES_NEWEST_FIRST = ['app.log', 'app1.log'];

async function readTail(filePath, maxBytes) {
    let handle;
    try {
        handle = await fsp.open(filePath, 'r');
    } catch (error) {
        if (error.code === 'ENOENT') return { buffer: Buffer.alloc(0), truncated: false };
        throw error;
    }
    try {
        const { size } = await handle.stat();
        const length = Math.min(size, maxBytes);
        const buffer = Buffer.alloc(length);
        if (length > 0) await handle.read(buffer, 0, length, size - length);
        return { buffer, truncated: size > length };
    } finally {
        await handle.close();
    }
}

/** Si el corte cayó en medio de una línea, se descarta ese pedazo. */
function dropPartialFirstLine(buffer) {
    const newline = buffer.indexOf(0x0a);
    return newline === -1 ? Buffer.alloc(0) : buffer.subarray(newline + 1);
}

/**
 * Los últimos `maxBytes` del registro, entre app.log y app1.log, en orden cronológico.
 * @returns {Promise<string>}
 */
async function readRecentLog(logsDir, maxBytes = DIAGNOSTIC_LOG_BYTES) {
    const parts = [];
    let remaining = maxBytes;
    for (const name of LOG_FILES_NEWEST_FIRST) {
        if (remaining <= 0) break;
        const { buffer, truncated } = await readTail(path.join(logsDir, name), remaining);
        const usable = truncated ? dropPartialFirstLine(buffer) : buffer;
        remaining -= buffer.length;
        if (usable.length > 0) parts.unshift(usable);
    }
    return Buffer.concat(parts).toString('utf8');
}

/** Nota del cliente recortada a 500 caracteres y en base64 (UTF-8) para el encabezado. */
function encodeNote(note) {
    if (typeof note !== 'string') return '';
    const trimmed = Array.from(note.trim()).slice(0, NOTE_MAX_CHARS).join('');
    return trimmed ? Buffer.from(trimmed, 'utf8').toString('base64') : '';
}

async function buildDiagnosticBody(logsDir) {
    const text = await readRecentLog(logsDir);
    return gzip(Buffer.from(redactSensitive(text), 'utf8'));
}

/**
 * Qué le pasó al envío, en categorías que la pantalla sabe explicar.
 * @returns {'offline'|'unauthorized'|'rate_limited'|'too_large'|'server'}
 */
const FAILURE_KINDS = Object.freeze(['offline', 'unauthorized', 'rate_limited', 'too_large', 'storage', 'server']);

function failureKind(result) {
    if (!result || result.networkError) return 'offline';
    if (result.status === 401 || result.status === 403) return 'unauthorized';
    if (result.status === 429) return 'rate_limited';
    if (result.status === 413) return 'too_large';
    if (result.status === 507) return 'storage';
    return 'server';
}

/**
 * Arma y manda el diagnóstico.
 * @returns {Promise<{success:true, code:string}|{success:false, kind:string, status?:number}>}
 */
async function sendDiagnostic({ serverUrl, token, deviceId, brand, appVersion, logsDir, note, timeoutMs = DIAGNOSTIC_TIMEOUT_MS }) {
    if (!token) return { success: false, kind: 'unauthorized' };

    const body = await buildDiagnosticBody(logsDir);
    const headers = {
        ...authHeaders({ token, deviceId }),
        'Content-Type': 'application/gzip',
        'X-App-Brand': brand,
        'X-App-Version': appVersion
    };
    const encodedNote = encodeNote(note);
    if (encodedNote) headers['X-Diagnostic-Note'] = encodedNote;

    const result = await requestLicenseServer({ serverUrl, path: '/diagnostic', headers, body, timeoutMs });
    if (result.status === 200 && result.body && typeof result.body.code === 'string') {
        return { success: true, code: result.body.code };
    }
    return { success: false, kind: failureKind(result), status: result.status };
}

module.exports = {
    DIAGNOSTIC_LOG_BYTES,
    NOTE_MAX_CHARS,
    readRecentLog,
    encodeNote,
    buildDiagnosticBody,
    FAILURE_KINDS,
    failureKind,
    sendDiagnostic
};
