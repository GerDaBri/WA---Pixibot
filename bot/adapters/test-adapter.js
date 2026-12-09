/**
 * Número de prueba: un WhatsApp falso que no se conecta a nada.
 *
 * Muestra un QR que se «escanea» solo, guarda una sesión falsa en disco (al reabrir
 * la app ya está conectado) y responde a los envíos según un guion de eventos
 * (rechazos, límite, sesión cerrada, corte de conexión, cierre de sesión desde el
 * teléfono). Cada intento de envío queda en un registro JSONL que hace de «lado de
 * WhatsApp»: con él se comprueba que ningún contacto recibió dos veces el mensaje,
 * incluso entre reinicios de la app.
 */

const fs = require('fs');
const path = require('path');
const BaseWhatsAppAdapter = require('./base-adapter');

const TEST_PHONE = '50400000000';
const SESSION_FILE = 'sesion-prueba.json';
const LEDGER_FILE = 'prueba-envios.jsonl';

const EVENT_TYPES = Object.freeze([
    'restriction',
    'rate-limit',
    'session-closed',
    'connection-drop',
    'timeout-delivered',
    'logout'
]);

/**
 * `at` es el número de intento de envío (1, 2, 3...) contado desde que existe el
 * registro, así el guion sigue donde quedó aunque la app se reinicie.
 */
const SCENARIOS = Object.freeze({
    normal: {
        scanAfterMs: 3000,
        noWhatsAppSuffix: '00',
        events: []
    },
    completo: {
        scanAfterMs: 3000,
        noWhatsAppSuffix: '00',
        // El guion se repite cada 35 intentos, así cada campaña de prueba vuelve a pasar por todo.
        cycle: 35,
        events: [
            { at: 4, type: 'restriction', times: 3 },
            { at: 9, type: 'session-closed', reconnectMs: 4000 },
            { at: 14, type: 'connection-drop', durationMs: 6000 },
            { at: 19, type: 'rate-limit', times: 2 },
            { at: 24, type: 'timeout-delivered' },
            { at: 29, type: 'logout' }
        ]
    }
});

function resolveScenario(scenario) {
    if (scenario && typeof scenario === 'object') return validateScenario(scenario);
    const name = typeof scenario === 'string' && scenario ? scenario : 'completo';
    if (SCENARIOS[name]) return SCENARIOS[name];
    if (fs.existsSync(name)) {
        return validateScenario(JSON.parse(fs.readFileSync(name, 'utf8')));
    }
    throw new Error(`Escenario de prueba desconocido: ${name}`);
}

function validateScenario(scenario) {
    const events = Array.isArray(scenario.events) ? scenario.events : [];
    for (const event of events) {
        if (!Number.isInteger(event.at) || event.at < 1 || !EVENT_TYPES.includes(event.type)) {
            throw new Error(`Evento de prueba inválido: ${JSON.stringify(event)}`);
        }
    }
    return {
        scanAfterMs: Number.isFinite(scenario.scanAfterMs) ? scenario.scanAfterMs : 3000,
        noWhatsAppSuffix: typeof scenario.noWhatsAppSuffix === 'string' ? scenario.noWhatsAppSuffix : '00',
        cycle: Number.isInteger(scenario.cycle) && scenario.cycle > 0 ? scenario.cycle : null,
        events
    };
}

function readLedger(ledgerPath) {
    if (!fs.existsSync(ledgerPath)) return [];
    return fs.readFileSync(ledgerPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => {
            try { return JSON.parse(line); } catch { return null; }
        })
        .filter(Boolean);
}

/** Contactos que recibieron el mensaje más de una vez, según el registro. */
function findDuplicates(ledgerPath) {
    const delivered = new Map();
    for (const entry of readLedger(ledgerPath)) {
        if (entry.resultado !== 'entregado') continue;
        delivered.set(entry.numero, (delivered.get(entry.numero) || 0) + 1);
    }
    return [...delivered].filter(([, count]) => count > 1).map(([numero, veces]) => ({ numero, veces }));
}

class TestAdapter extends BaseWhatsAppAdapter {
    /**
     * @param {object} options
     * @param {string|object} [options.scenario] nombre de un escenario, ruta a un JSON o el objeto
     * @param {number} [options.timeScale] factor para las esperas del propio adaptador (1 = real)
     */
    constructor({ scenario = 'completo', timeScale = 1 } = {}) {
        super();
        this.scenario = resolveScenario(scenario);
        this.timeScale = timeScale > 0 ? timeScale : 1;
        this.sessionPath = null;
        this.ledgerPath = null;
        this.attempts = 0;
        this.timers = new Set();
        this.dropUntil = 0;
        this.externalLogger = null;
        this.isTestAdapter = true;
    }

    _ms(value) {
        return Math.max(1, Math.round(value * this.timeScale));
    }

    _later(fn, ms) {
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            fn();
        }, this._ms(ms));
        this.timers.add(timer);
        return timer;
    }

    _log(message) {
        this.externalLogger?.info(`Número de prueba: ${message}`);
    }

    _sessionFile() {
        return path.join(this.sessionPath, SESSION_FILE);
    }

    _connect() {
        this.connectionState = 'connected';
        this.dropUntil = 0;
        this.clientInfo = {
            me: { id: `${TEST_PHONE}@s.whatsapp.net`, name: 'Número de prueba' },
            pushname: 'Número de prueba'
        };
        this._log('conectado');
        this.emit('ready');
    }

    _showQr() {
        this.connectionState = 'waiting_qr';
        this.clientInfo = null;
        this.emit('qr', `PRUEBA-${Date.now()}`);
        this._log('QR mostrado');
        this._later(() => {
            if (this.connectionState !== 'waiting_qr') return;
            fs.writeFileSync(this._sessionFile(), JSON.stringify({ numero: TEST_PHONE, desde: new Date().toISOString() }));
            this._log('QR escaneado');
            this._connect();
        }, this.scenario.scanAfterMs);
    }

    async initialize(sessionPath, callbacks = {}) {
        this.sessionPath = sessionPath;
        this.ledgerPath = path.join(path.dirname(sessionPath), LEDGER_FILE);
        this.attempts = readLedger(this.ledgerPath).length;
        fs.mkdirSync(sessionPath, { recursive: true });

        this.callbacks = {};
        if (callbacks.onQrCode) this.on('qr', callbacks.onQrCode);
        if (callbacks.onClientReady) this.on('ready', callbacks.onClientReady);
        if (callbacks.onDisconnected) this.on('disconnected', callbacks.onDisconnected);
        if (callbacks.onAuthFailure) this.on('auth_failure', callbacks.onAuthFailure);

        this.connectionState = 'connecting';
        if (fs.existsSync(this._sessionFile())) {
            this._later(() => this._connect(), 300);
        } else {
            this._later(() => this._showQr(), 300);
        }
    }

    _eventFor(rawAttempt) {
        const cycle = this.scenario.cycle;
        const attempt = cycle ? ((rawAttempt - 1) % cycle) + 1 : rawAttempt;
        for (const event of this.scenario.events) {
            const times = Number.isInteger(event.times) && event.times > 0 ? event.times : 1;
            if (attempt >= event.at && attempt < event.at + times) return event;
        }
        return null;
    }

    _record(numero, tipo, resultado) {
        fs.appendFileSync(this.ledgerPath, JSON.stringify({
            n: this.attempts,
            t: new Date().toISOString(),
            numero,
            tipo,
            resultado
        }) + '\n');
    }

    _isConnected() {
        if (this.connectionState !== 'connected') return false;
        if (this.dropUntil && Date.now() < this.dropUntil) return false;
        return true;
    }

    async _send(phoneNumber, countryCode, tipo) {
        const numero = this.formatJID(phoneNumber, countryCode).split('@')[0];
        if (!this._isConnected()) {
            throw new Error('WhatsApp client is not connected');
        }

        this.attempts++;
        const event = this._eventFor(this.attempts);
        await new Promise(resolve => this._later(resolve, 300));

        switch (event?.type) {
            case 'restriction':
                this._record(numero, tipo, 'rechazado');
                throw new Error('bad-request');
            case 'rate-limit':
                this._record(numero, tipo, 'limitado');
                throw Object.assign(new Error('rate-overlimit'), { output: { statusCode: 429 } });
            case 'session-closed':
                // Como el adaptador real: un corte pasajero se reconecta solo, sin avisar «disconnected».
                this._record(numero, tipo, 'sesion-cerrada');
                this.connectionState = 'disconnected';
                this._later(() => {
                    if (fs.existsSync(this._sessionFile())) this._connect();
                }, event.reconnectMs || 4000);
                throw new Error('Connection Closed');
            case 'connection-drop':
                this._record(numero, tipo, 'sin-conexion');
                this.dropUntil = Date.now() + this._ms(event.durationMs || 6000);
                throw new Error('WhatsApp client is not connected');
            case 'timeout-delivered':
                // WhatsApp lo recibió pero la respuesta nunca llega: un reintento duplicaría el mensaje.
                this._record(numero, tipo, 'entregado');
                return new Promise(() => {});
            case 'logout':
                this._record(numero, tipo, 'sesion-cerrada-telefono');
                fs.rmSync(this._sessionFile(), { force: true });
                this.connectionState = 'disconnected';
                this.clientInfo = null;
                this.emit('auth_failure', 'LOGOUT');
                this.emit('disconnected', 'LOGOUT');
                throw new Error('Connection Closed');
            default:
                this._record(numero, tipo, 'entregado');
                return { key: { id: `PRUEBA-${this.attempts}`, remoteJid: `${numero}@s.whatsapp.net` } };
        }
    }

    sendTextMessage(phoneNumber, text, countryCode = '') {
        return this._send(phoneNumber, countryCode, 'texto');
    }

    sendMediaMessage(phoneNumber, mediaPath, caption = '', countryCode = '') {
        if (!fs.existsSync(mediaPath)) {
            return Promise.reject(new Error(`Media file not found: ${mediaPath}`));
        }
        return this._send(phoneNumber, countryCode, 'multimedia');
    }

    formatJID(phoneNumber, countryCode = '') {
        let clean = String(phoneNumber).replace(/[^0-9]/g, '');
        const code = String(countryCode || '').replace(/[^0-9]/g, '');
        if (code && !clean.startsWith(code)) clean = code + clean;
        return `${clean}@s.whatsapp.net`;
    }

    async checkNumberRegistered(phoneNumber, countryCode = '') {
        if (!this._isConnected()) return { exists: false, checked: false };
        const numero = this.formatJID(phoneNumber, countryCode).split('@')[0];
        const suffix = this.scenario.noWhatsAppSuffix;
        return { exists: !(suffix && numero.endsWith(suffix)), checked: true };
    }

    async isRegistered(phoneNumber, countryCode = '') {
        return (await this.checkNumberRegistered(phoneNumber, countryCode)).exists;
    }

    async getProfilePicture() {
        return null;
    }

    async verifyConnectionAlive() {
        return this._isConnected();
    }

    async ensureConnectionReady(maxWaitMs = 60000) {
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
            if (this._isConnected()) return true;
            if (this.connectionState === 'connected' && this.dropUntil && Date.now() >= this.dropUntil) {
                this.dropUntil = 0;
                this._log('conexión recuperada');
                return true;
            }
            if (this.connectionState !== 'connected' && !fs.existsSync(this._sessionFile())) return false;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return this._isConnected();
    }

    async checkAndReconnect() {
        return this.ensureConnectionReady(this._ms(10000));
    }

    async forceReconnect() {
        if (fs.existsSync(this._sessionFile())) this._connect();
    }

    updateActivity() {}

    getTimeSinceLastActivity() {
        return 0;
    }

    setExternalLogger(externalLogger) {
        this.externalLogger = externalLogger;
    }

    async logout() {
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        if (this.sessionPath) fs.rmSync(this._sessionFile(), { force: true });
        this.connectionState = 'disconnected';
        this.clientInfo = null;
    }

    async destroy() {
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        this.connectionState = 'disconnected';
        this.clientInfo = null;
        this.callbacks = {};
    }
}

module.exports = {
    TestAdapter,
    SCENARIOS,
    EVENT_TYPES,
    TEST_PHONE,
    LEDGER_FILE,
    SESSION_FILE,
    readLedger,
    findDuplicates
};
