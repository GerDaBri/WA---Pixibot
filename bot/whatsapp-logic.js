/**
 * WhatsApp Logic Module - Baileys Implementation
 *
 * This module provides WhatsApp messaging functionality using the Baileys adapter.
 * It manages campaigns, message sending, and WhatsApp client lifecycle.
 */

const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');
const winston = require('winston');
const os = require('os');
// Note: qrcode conversion is handled in main.js, not here

// Import the Baileys adapter
const { createAdapter } = require('./adapters');

// Import utility modules
const { initializeLogging, createLogger: createModuleLogger, getMainLogger, createAppLogFileTransport } = require('./utils/logger');
const {
    ERROR_CLASSES,
    SKIP_REASONS,
    UNCONFIRMED_SEND_REASON,
    RESTRICTION_STREAK_TO_PAUSE,
    classifySendError,
    reasonFor,
    isRestrictionError,
    isRateLimitError,
    isSessionClosedError,
    decideAfterSendError,
    decideAfterSendSuccess,
    createCampaignCounters,
    restoreCampaignCounters,
    pushFailedContact
} = require('./utils/send-errors');
const { classifyError, isRecoverable, withRetry, withTimeout, formatUserMessage } = require('./utils/error-handler');
const { retryWithBackoff, CircuitBreaker } = require('./utils/retry');
const { safeDelete, safeCopy, safeRead, safeWrite, ensureDir } = require('./utils/file-ops');
const { TIMEOUTS, RETRIES, CLIENT_STATES, CAMPAIGN_STATES, ERROR_TYPES } = require('./config/defaults');
const SessionManager = require('./managers/session-manager');

// ============================================================================
// GLOBAL STATE
// ============================================================================

let adapter = null; // WhatsApp adapter instance
let logger = null;  // Winston logger instance

// Número de prueba: solo con el adaptador falso las esperas se acortan, así una
// ráfaga nunca puede salir por un WhatsApp real.
let testMode = null;

function enableTestMode({ scenario = 'completo', timeScale = 1 / 60 } = {}) {
    if (!(timeScale > 0 && timeScale <= 1)) {
        throw new Error(`timeScale fuera de rango: ${timeScale}`);
    }
    testMode = Object.freeze({ scenario, timeScale });
    return testMode;
}

function getTestMode() {
    return testMode;
}

function scaledMs(ms) {
    if (!testMode || !adapter || adapter.isTestAdapter !== true) return ms;
    return Math.max(1, Math.round(ms * testMode.timeScale));
}

let clientReadyPromise = null;
let resolveClientReady = null;
let rejectClientReady = null;
let isClientInitializing = false;
let initializationStartTime = null;
const INITIALIZATION_TIMEOUT_MS = 180000; // 3 minutes max for initialization

// Reconnection state
let isReconnecting = false;
let reconnectAttempts = 0;
const maxReconnectAttempts = 5;
const reconnectDelay = 5000;
let reconnectTimeout = null;

// ----------------------------------------------------------------------------
// Media-send tuning (anti-duplicate + size guard)
// ----------------------------------------------------------------------------
// For media, the per-attempt timeout is scaled by file size so a large upload's FIRST
// attempt rarely expires. A media timeout is intentionally NOT retried (the upload may
// already have completed on WhatsApp's side), so a generous first attempt avoids both
// duplicate deliveries and premature failures.
const MEDIA_TIMEOUT_BASE_MS = 30000;            // base allowance for any media upload
const MEDIA_TIMEOUT_MAX_MS = 180000;            // cap a single media attempt at 3 minutes
const MEDIA_UPLOAD_BYTES_PER_MS = 100;          // assume ~100 KB/s effective upload (conservative)
// WhatsApp media size limits (approximate, standard clients)
const MEDIA_MAX_BYTES = 16 * 1024 * 1024;       // photos / videos / audio (~16 MB)
const DOCUMENT_MAX_BYTES = 100 * 1024 * 1024;   // documents (~100 MB)
const NON_DOCUMENT_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.mp4', '.mov', '.avi', '.mp3', '.ogg', '.wav'];

// ============================================================================
// CAMPAIGN STATE
// ============================================================================

function createInitialCampaignState() {
    return {
        id: null,
        status: 'inactive', // inactive, running, pausing, paused, stopping, stopped, finished
        config: {
            countryCode: ''
        },
        contacts: [],
        totalContacts: 0,
        sentCount: 0,
        ...createCampaignCounters(),
        progressCallback: null,
        logCallback: null,
        countdownCallback: null,
        countdownState: {
            isActive: false,
            remainingTime: 0,
            totalTime: 0,
            type: 'idle' // 'idle', 'sending', 'pausing'
        }
    };
}

let campaignState = createInitialCampaignState();

// ============================================================================
// SEND LOOP OWNERSHIP
// ============================================================================

// Una campaña tiene un único lazo de envío y solo él envía y mueve el avance. Pausar
// no lo hace salir: queda estacionado y Reanudar lo despierta; así nunca hay que
// arrancar un segundo lazo mientras el primero sigue vivo. Detener le pide salir.
// Limpiar o empezar otra campaña lo anulan: un lazo anulado no vuelve a enviar ni a
// tocar el estado, por eso nadie tiene que esperarlo.
let activeRun = null;

const CLIENT_READY_POLL_MS = 200;
// Red de seguridad por si el adaptador no respeta sus propios topes (consultas de 60 s).
const ADAPTER_CALL_MAX_MS = 90000;
const ADAPTER_RECONNECT_MARGIN_MS = 60000;

function createLoopRun() {
    let wake = null;
    let settle = null;
    const exitListeners = new Set();

    const run = {
        cancelled: false,
        exitRequested: false,
        parked: false,
        settled: null,

        markSettled() {
            settle();
        },

        poke() {
            if (wake) wake();
        },

        requestExit() {
            run.exitRequested = true;
            for (const listener of [...exitListeners]) listener();
            run.poke();
        },

        /** Espera que termina sola o cuando una operación del usuario despierta al lazo. */
        sleep(ms) {
            return new Promise(resolve => {
                let timer = null;
                const done = () => {
                    if (timer) clearTimeout(timer);
                    if (wake === done) wake = null;
                    resolve();
                };
                wake = done;
                if (Number.isFinite(ms)) timer = setTimeout(done, Math.max(0, ms));
            });
        },

        /**
         * Espera una llamada que no es un envío, sin quedar atado a ella: si piden salir
         * devuelve { interrupted: true }, y si pasa el tope devuelve `timeoutValue`.
         */
        untilExit(promise, timeoutMs = 0, timeoutValue = undefined) {
            return new Promise((resolve, reject) => {
                let timer = null;
                const release = () => {
                    if (timer) clearTimeout(timer);
                    exitListeners.delete(onExit);
                };
                const finish = (result) => {
                    release();
                    resolve(result);
                };
                const onExit = () => finish({ interrupted: true });
                exitListeners.add(onExit);
                if (timeoutMs > 0) {
                    timer = setTimeout(() => finish({ interrupted: false, value: timeoutValue }), timeoutMs);
                }
                Promise.resolve(promise).then(
                    value => finish({ interrupted: false, value }),
                    error => {
                        release();
                        reject(error);
                    }
                );
                if (run.exitRequested) onExit();
            });
        }
    };

    run.settled = new Promise(resolve => { settle = resolve; });
    return run;
}

function revokeActiveRun() {
    const run = activeRun;
    if (!run) return;
    activeRun = null;
    run.cancelled = true;
    run.requestExit();
}

// ============================================================================
// LOGGER INITIALIZATION
// ============================================================================

function initializeLogger(logsDir) {
    if (logger) return;

    try {
        if (!fs.existsSync(logsDir)) {
            fs.mkdirSync(logsDir, { recursive: true });
        }

        logger = winston.createLogger({
            level: 'info',
            format: winston.format.combine(
                winston.format.timestamp(),
                winston.format.printf(({ timestamp, level, message }) => {
                    return `${timestamp} [${level.toUpperCase()}]: ${message}`;
                })
            ),
            transports: [
                createAppLogFileTransport(logsDir),
                new winston.transports.Console({
                    format: winston.format.simple()
                })
            ]
        });

        logger.info('Logger initialized successfully');
    } catch (error) {
        console.error('Failed to initialize logger:', error.message);
    }
}

/**
 * Usa el logger de la app (electron/main.js) en lugar de crear uno propio:
 * dos transportes escribiendo el mismo app.log no se ponen de acuerdo al rotar.
 */
function setLogger(externalLogger) {
    if (externalLogger) logger = externalLogger;
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function tiempoAleatorio(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function formatearTiempo(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
}

/**
 * Safe file operation with retries
 */
async function safeFileOperation(operation, maxRetries = 3, baseDelay = 1000) {
    let lastError;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;
            logger?.warn(`File Operation: Attempt ${attempt}/${maxRetries} failed: ${error.message}`);

            if (attempt < maxRetries) {
                await delay(baseDelay * attempt);
            }
        }
    }

    logger?.error(`File Operation: All ${maxRetries} attempts failed. Last error: ${lastError.message}`);
    throw lastError;
}

/**
 * Safe retry operation wrapper
 */
async function safeRetryOperation(operation, maxRetries = 3, baseDelay = 1000, operationName = 'operation') {
    let lastError;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;
            logger?.warn(`${operationName}: Attempt ${attempt}/${maxRetries} failed: ${error.message}`);

            if (attempt < maxRetries) {
                await delay(baseDelay * attempt);
            }
        }
    }

    throw lastError;
}

/**
 * Safe async operation with timeout
 */
async function safeAsyncOperation(operation, timeoutMs, operationName = 'operation') {
    return Promise.race([
        operation(),
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`${operationName} timeout after ${timeoutMs}ms`)), timeoutMs)
        )
    ]);
}

/**
 * Safe Excel file reading
 */
async function safeReadExcelFile(excelPath, maxRetries = 3) {
    return safeRetryOperation(async () => {
        logger?.info(`[whatsapp-logic]: Force File Handle Release: Intentando liberar handles para: ${excelPath}`);

        if (fs.existsSync(excelPath)) {
            logger?.info(`[whatsapp-logic]: Force File Handle Release: Archivo accesible, no requiere liberación forzada`);
        }

        const workbook = XLSX.readFile(excelPath);
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const data = XLSX.utils.sheet_to_json(sheet);

        return data;
    }, maxRetries, 1000, 'read-excel');
}

/**
 * Safe path deletion
 */
async function safeDeletePath(targetPath, maxRetries = 3) {
    return safeRetryOperation(async () => {
        if (fs.existsSync(targetPath)) {
            fs.rmSync(targetPath, { recursive: true, force: true });
        }
    }, maxRetries, 1000, 'delete-path');
}

// ============================================================================
// COUNTDOWN STATE MANAGEMENT
// ============================================================================

function setCountdownState(type) {
    campaignState.countdownState.type = type;
    campaignState.countdownState.isActive = type !== 'idle';

    if (campaignState.countdownCallback) {
        campaignState.countdownCallback({
            type: campaignState.countdownState.type,
            isActive: campaignState.countdownState.isActive,
            remainingTime: campaignState.countdownState.remainingTime,
            totalTime: campaignState.countdownState.totalTime
        });
    }
}

function notifyCountdown(remainingTime, totalTime) {
    campaignState.countdownState.remainingTime = remainingTime;
    campaignState.countdownState.totalTime = totalTime;

    if (campaignState.countdownCallback) {
        campaignState.countdownCallback({
            type: campaignState.countdownState.type,
            isActive: campaignState.countdownState.isActive,
            remainingTime,
            totalTime
        });
    }
}

/**
 * Espera entre mensajes o pausa programada, con cuenta regresiva.
 * Devuelve true si se cumplió entera y false si la campaña dejó de estar en marcha
 * (pausa, detención o lazo anulado): el lazo vuelve a su tope y decide ahí.
 * Una pausa seguida de un Reanudar antes de que la espera lo note no la corta.
 */
async function controlledDelay(requestedMs, type, run) {
    const delayMs = scaledMs(requestedMs);
    const countdownType = type === 'pause' ? 'pausing' : 'sending';
    const interrupted = () => run.cancelled || campaignState.status !== 'running';

    if (interrupted()) return false;
    setCountdownState(countdownType);
    // Notify initial countdown immediately so UI shows correct time from the start
    notifyCountdown(delayMs, delayMs);

    const endTime = Date.now() + delayMs;
    let lastConnectionCheck = Date.now();
    const CONNECTION_CHECK_INTERVAL = 60000; // Check connection every 60 seconds during pauses

    while (Date.now() < endTime) {
        if (interrupted()) return false;
        if (campaignState.countdownState.type !== countdownType) setCountdownState(countdownType);

        // Periodic connection health check during long pauses
        const timeSinceLastCheck = Date.now() - lastConnectionCheck;
        if (type === 'pause' && timeSinceLastCheck >= CONNECTION_CHECK_INTERVAL) {
            lastConnectionCheck = Date.now();

            if (adapter && typeof adapter.verifyConnectionAlive === 'function') {
                const alive = await run.untilExit(adapter.verifyConnectionAlive(), ADAPTER_CALL_MAX_MS, false);
                if (alive.interrupted || interrupted()) return false;
                if (!alive.value) {
                    logger?.warn('controlledDelay: Connection not alive during pause, attempting silent reconnect');
                    console.log('whatsapp-logic: Connection lost during pause, attempting to restore...');

                    // Try to restore connection silently
                    if (adapter && typeof adapter.ensureConnectionReady === 'function') {
                        const restored = await run.untilExit(adapter.ensureConnectionReady(30000), 30000 + ADAPTER_RECONNECT_MARGIN_MS, false);
                        if (restored.interrupted || interrupted()) return false;
                        if (restored.value) {
                            logger?.info('controlledDelay: Connection restored during pause');
                            console.log('whatsapp-logic: Connection restored successfully during pause');
                        } else {
                            logger?.error('controlledDelay: Failed to restore connection during pause');
                            console.log('whatsapp-logic: Failed to restore connection - will retry before sending');
                        }
                    }
                } else {
                    logger?.info('controlledDelay: Connection health check passed during pause');
                }
            }
        }

        const remaining = Math.max(0, endTime - Date.now());
        notifyCountdown(remaining, delayMs);

        // Wait 1 second or remaining time, whichever is smaller
        await run.sleep(Math.min(1000, remaining));
    }

    if (interrupted()) return false;
    notifyCountdown(0, delayMs);

    // Final connection verification before returning (pause is about to end)
    if (type === 'pause' && adapter && typeof adapter.verifyConnectionAlive === 'function') {
        const ready = await run.untilExit(adapter.verifyConnectionAlive(), ADAPTER_CALL_MAX_MS, false);
        if (ready.interrupted || interrupted()) return false;
        if (!ready.value) {
            logger?.warn('controlledDelay: Connection not ready at end of pause, ensuring connection...');
            console.log('whatsapp-logic: Connection check failed at end of pause, restoring...');

            if (adapter && typeof adapter.ensureConnectionReady === 'function') {
                const restored = await run.untilExit(adapter.ensureConnectionReady(30000), 30000 + ADAPTER_RECONNECT_MARGIN_MS, false);
                if (restored.interrupted) return false;
            }
        }
    }

    return !interrupted();
}

// ============================================================================
// PROGRESS NOTIFICATION
// ============================================================================

function notifyProgress() {
    if (campaignState.progressCallback) {
        campaignState.progressCallback(getCampaignStatus());
    }
}

// ============================================================================
// MESSAGE VARIABLE PROCESSING
// ============================================================================

function processMessageVariables(message, contactData) {
    if (!message || !contactData) return message;

    let processed = message;

    // Replace {{variable}} patterns with contact data (double braces from UI)
    for (const [key, value] of Object.entries(contactData)) {
        const regex = new RegExp(`\\{\\{${key}\\}\\}`, 'gi');
        processed = processed.replace(regex, value !== undefined && value !== null ? String(value) : '');
    }

    logger?.info(`[whatsapp-logic]: Message Variable Processing: Mensaje procesado exitosamente. Variables reemplazadas: ${processed !== message ? 'Sí' : 'No'}`);

    return processed;
}

// ============================================================================
// CLIENT INITIALIZATION
// ============================================================================

/**
 * Check and reset stuck initialization
 */
function checkInitializationTimeout() {
    if (isClientInitializing && initializationStartTime) {
        const elapsed = Date.now() - initializationStartTime;
        if (elapsed > INITIALIZATION_TIMEOUT_MS) {
            logger?.error(`Initialization Timeout: Stuck for ${elapsed}ms, forcing reset`);

            isClientInitializing = false;
            initializationStartTime = null;

            if (rejectClientReady) {
                rejectClientReady(new Error(`Initialization timeout after ${INITIALIZATION_TIMEOUT_MS}ms`));
            }
            resolveClientReady = null;
            rejectClientReady = null;
            clientReadyPromise = null;

            return true;
        }
    }
    return false;
}

/**
 * Initialize the WhatsApp client
 */
async function initializeClient(dataPath, onQrCode, onClientReady, onDisconnected, onAuthFailure, logsDir = null) {
    const logPrefix = 'Client Initialization';

    // Initialize logger if logsDir is provided
    if (logsDir && !logger) {
        try {
            initializeLogger(logsDir);
            logger?.info(`${logPrefix}: Logger initialized with logs directory: ${logsDir}`);
        } catch (loggerError) {
            console.error(`Failed to initialize logger: ${loggerError.message}`);
        }
    }

    logger?.info(`${logPrefix}: initializeClient called with dataPath: ${dataPath}`);
    console.log("initializeClient called.");

    // Check for stuck initialization
    checkInitializationTimeout();

    // If initialization is already in progress, wait for it
    if (isClientInitializing) {
        logger?.info(`${logPrefix}: Client initialization already in progress. Waiting for completion.`);
        console.log("Client initialization already in progress. Waiting for it to complete.");

        if (clientReadyPromise) {
            try {
                const timeoutPromise = new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('Client initialization wait timeout after 120 seconds')), 120000)
                );

                await Promise.race([clientReadyPromise, timeoutPromise]);
                logger?.info(`${logPrefix}: Existing client initialization completed successfully.`);
                if (onClientReady) onClientReady();
            } catch (e) {
                logger?.error(`${logPrefix}: Ongoing client initialization failed: ${e.message}`);
                if (onAuthFailure) onAuthFailure(e.message);
            }
            return;
        }
    }

    // If adapter is already initialized and ready, skip re-initialization
    if (adapter && adapter.isAuthenticated()) {
        logger?.info(`${logPrefix}: Client already ready, skipping re-initialization.`);
        console.log("Client already ready, skipping re-initialization.");
        if (onClientReady) onClientReady();
        return;
    }

    // Set initialization flag
    isClientInitializing = true;
    initializationStartTime = Date.now();

    // Create promise for tracking initialization
    // Add .catch() to prevent UnhandledPromiseRejectionWarning when promise is rejected
    // The actual error handling is done via callbacks (onAuthFailure)
    clientReadyPromise = new Promise((resolve, reject) => {
        resolveClientReady = resolve;
        rejectClientReady = reject;
    }).catch((error) => {
        // Error is already handled via onAuthFailure callback
        // This catch prevents UnhandledPromiseRejectionWarning
        logger?.info(`${logPrefix}: Client ready promise rejected (handled): ${error.message}`);
    });

    try {
        // Destroy existing adapter if any
        if (adapter) {
            logger?.info(`${logPrefix}: Destroying existing adapter instance`);
            await adapter.destroy();
            adapter = null;
        }

        // Create new Baileys adapter
        logger?.info(`${logPrefix}: Creating new Baileys adapter`);
        adapter = testMode ? createAdapter('prueba', testMode) : createAdapter('baileys');

        // Attach Winston logger to adapter for file logging
        if (logger && adapter && typeof adapter.setExternalLogger === 'function') {
            adapter.setExternalLogger(logger);
            logger.info(`${logPrefix}: Winston logger attached to Baileys adapter`);
        }

        // Pass QR code directly - main.js handles conversion to data URL
        const wrappedOnQrCode = (qr) => {
            const timestamp = new Date().toISOString();
            logger?.info(`${logPrefix}: QR code received from Baileys`);
            console.log(`[${timestamp}] whatsapp-logic: >>>>>> QR CODE EVENT RECEIVED FROM BAILEYS <<<<<<`);
            console.log(`[${timestamp}] whatsapp-logic: QR length: ${qr?.length || 0}`);
            console.log(`[${timestamp}] whatsapp-logic: Forwarding QR to main.js callback`);
            // Pass raw QR string to main.js which will convert it to data URL
            if (onQrCode) onQrCode(qr);
        };

        // Wrap ready callback
        const wrappedOnClientReady = () => {
            const timestamp = new Date().toISOString();
            logger?.info(`${logPrefix}: Client is ready`);
            console.log(`[${timestamp}] whatsapp-logic: >>>>>> CLIENT READY EVENT RECEIVED <<<<<<`);
            console.log(`[${timestamp}] whatsapp-logic: Client is ready! Notifying main.js`);

            isClientInitializing = false;
            initializationStartTime = null;

            if (resolveClientReady) {
                console.log(`[${timestamp}] whatsapp-logic: Resolving clientReadyPromise`);
                resolveClientReady();
            }
            if (activeRun) activeRun.poke();

            if (onClientReady) {
                console.log(`[${timestamp}] whatsapp-logic: Calling onClientReady callback`);
                onClientReady();
            }
        };

        // Wrap disconnected callback
        const wrappedOnDisconnected = (reason) => {
            const timestamp = new Date().toISOString();
            logger?.info(`${logPrefix}: Client disconnected. Reason: ${reason}`);
            console.log(`[${timestamp}] whatsapp-logic: >>>>>> CLIENT DISCONNECTED EVENT RECEIVED <<<<<<`);
            console.log(`[${timestamp}] whatsapp-logic: Disconnect reason: ${reason}`);

            // Reset initialization state so new initialization can proceed
            isClientInitializing = false;
            initializationStartTime = null;
            console.log(`[${timestamp}] whatsapp-logic: Initialization state reset`);

            // Reject pending promise if exists (to unblock any waiters)
            if (rejectClientReady) {
                console.log(`[${timestamp}] whatsapp-logic: Rejecting clientReadyPromise due to disconnect`);
                rejectClientReady(new Error(`Disconnected: ${reason}`));
                rejectClientReady = null;
                resolveClientReady = null;
            }

            // If campaign is running, pause it
            if (campaignState.status === 'running') {
                logger?.info(`${logPrefix}: Pausing campaign due to disconnection`);
                console.log(`[${timestamp}] whatsapp-logic: Pausing campaign due to disconnection`);
                campaignState.status = 'paused';
                setLastEvent('paused_session');
                notifyProgress();
            }

            if (onDisconnected) {
                console.log(`[${timestamp}] whatsapp-logic: Calling onDisconnected callback`);
                onDisconnected(reason);
            }
        };

        // Wrap auth failure callback
        const wrappedOnAuthFailure = (message) => {
            logger?.error(`${logPrefix}: Authentication failure: ${message}`);
            console.error(`whatsapp-logic: Authentication failure: ${message}`);

            isClientInitializing = false;
            initializationStartTime = null;

            if (rejectClientReady) {
                rejectClientReady(new Error(message));
            }

            if (onAuthFailure) onAuthFailure(message);
        };

        // Initialize the adapter
        await adapter.initialize(dataPath, {
            onQrCode: wrappedOnQrCode,
            onClientReady: wrappedOnClientReady,
            onDisconnected: wrappedOnDisconnected,
            onAuthFailure: wrappedOnAuthFailure
        });

        logger?.info(`${logPrefix}: Adapter initialization started, waiting for connection...`);

    } catch (error) {
        logger?.error(`${logPrefix}: Error during initialization: ${error.message}`);
        console.error(`whatsapp-logic: Error during initialization: ${error.message}`);

        isClientInitializing = false;
        initializationStartTime = null;

        if (rejectClientReady) {
            rejectClientReady(error);
        }

        if (onAuthFailure) onAuthFailure(error.message);
    }
}

// ============================================================================
// CLIENT STATUS
// ============================================================================

function getClientStatus() {
    console.log("whatsapp-logic: getClientStatus called");
    console.log("whatsapp-logic: isClientInitializing:", isClientInitializing);
    console.log("whatsapp-logic: adapter exists:", !!adapter);

    if (adapter && adapter.isAuthenticated()) {
        const phoneNumber = adapter.getPhoneNumber();
        console.log("whatsapp-logic: Returning 'ready' status with phone:", phoneNumber);
        return { status: 'ready', phoneNumber };
    }

    if (adapter && adapter.getConnectionState() === 'waiting_qr') {
        console.log("whatsapp-logic: QR code pending - Returning 'not_ready' status");
        return { status: 'not_ready' };
    }

    if (isClientInitializing) {
        console.log("whatsapp-logic: Returning 'initializing' status");
        return { status: 'initializing' };
    }

    console.log("whatsapp-logic: Returning 'disconnected' status");
    return { status: 'disconnected' };
}

// ============================================================================
// MESSAGE SENDING
// ============================================================================

// ============================================================================
// BAN-RISK MONITOR (adaptive throttling + auto-pause)
// ============================================================================

// Default thresholds; each is overridable via the campaign config.
const RISK_DEFAULTS = {
    rateLimitWindowMs: 10 * 60 * 1000,      // sliding window for counting rate-limit hits
    maxRateLimitsInWindow: 5,               // >= this many in the window -> auto-pause
    maxConsecutiveRateLimits: 3,            // >= this many in a row -> auto-pause
    rateLimitCooldownBaseMs: 5 * 60 * 1000, // base cooldown per rate-limit hit (scales up)
    rateLimitCooldownMaxMs: 30 * 60 * 1000, // cap on a single cooldown
    throttleStepMs: 2000,                   // extra inter-message delay added per throttle level
    maxThrottleLevel: 5,                    // cap (so at most +10s extra delay)
    maxConsecutiveFailures: 10,             // >= this many failed sends in a row -> auto-pause
    skipSpacingMinMs: 800,                  // spacing after skipping a number that is not on WhatsApp
    skipSpacingMaxMs: 2000
};

let riskMonitor = {
    rateLimitTimestamps: [],
    consecutiveRateLimits: 0,
    consecutiveFailures: 0,
    throttleLevel: 0
};

function resetRiskMonitor() {
    riskMonitor = {
        rateLimitTimestamps: [],
        consecutiveRateLimits: 0,
        consecutiveFailures: 0,
        throttleLevel: 0
    };
}

function getRiskConfig() {
    const cfg = campaignState.config || {};
    return {
        rateLimitWindowMs: cfg.rateLimitWindowMs ?? RISK_DEFAULTS.rateLimitWindowMs,
        maxRateLimitsInWindow: cfg.maxRateLimitsInWindow ?? RISK_DEFAULTS.maxRateLimitsInWindow,
        maxConsecutiveRateLimits: cfg.maxConsecutiveRateLimits ?? RISK_DEFAULTS.maxConsecutiveRateLimits,
        rateLimitCooldownBaseMs: cfg.rateLimitCooldownBaseMs ?? RISK_DEFAULTS.rateLimitCooldownBaseMs,
        rateLimitCooldownMaxMs: cfg.rateLimitCooldownMaxMs ?? RISK_DEFAULTS.rateLimitCooldownMaxMs,
        throttleStepMs: cfg.throttleStepMs ?? RISK_DEFAULTS.throttleStepMs,
        maxThrottleLevel: cfg.maxThrottleLevel ?? RISK_DEFAULTS.maxThrottleLevel,
        maxConsecutiveFailures: cfg.maxConsecutiveFailures ?? RISK_DEFAULTS.maxConsecutiveFailures,
        skipSpacingMinMs: cfg.skipSpacingMinMs ?? RISK_DEFAULTS.skipSpacingMinMs,
        skipSpacingMaxMs: cfg.skipSpacingMaxMs ?? RISK_DEFAULTS.skipSpacingMaxMs
    };
}

/** Record a successful send: clears failure counters and relaxes throttling. */
function recordSendSuccess() {
    riskMonitor.consecutiveFailures = 0;
    riskMonitor.consecutiveRateLimits = 0;
    if (riskMonitor.throttleLevel > 0) riskMonitor.throttleLevel--;
}

/** Record a failed send. isRateLimit tightens throttling more aggressively. */
function recordSendFailure(isRateLimit) {
    const cfg = getRiskConfig();
    riskMonitor.consecutiveFailures++;
    if (isRateLimit) {
        riskMonitor.rateLimitTimestamps.push(Date.now());
        riskMonitor.consecutiveRateLimits++;
        riskMonitor.throttleLevel = Math.min(cfg.maxThrottleLevel, riskMonitor.throttleLevel + 2);
    } else {
        riskMonitor.throttleLevel = Math.min(cfg.maxThrottleLevel, riskMonitor.throttleLevel + 1);
    }
}

/** Extra delay (ms) to add to each inter-message gap based on current throttle level. */
function getThrottleExtraMs() {
    const cfg = getRiskConfig();
    return riskMonitor.throttleLevel * cfg.throttleStepMs;
}

/** Cooldown (ms) to wait after a rate-limit hit; grows with consecutive hits. */
function getRateLimitCooldownMs() {
    const cfg = getRiskConfig();
    const scaled = cfg.rateLimitCooldownBaseMs * Math.max(1, riskMonitor.consecutiveRateLimits);
    return Math.min(cfg.rateLimitCooldownMaxMs, scaled);
}

/** Whether sustained rate-limiting/failures warrant auto-pausing the campaign. */
function shouldAutoPauseForRisk() {
    const cfg = getRiskConfig();
    const now = Date.now();
    riskMonitor.rateLimitTimestamps = riskMonitor.rateLimitTimestamps.filter(ts => (now - ts) < cfg.rateLimitWindowMs);
    if (riskMonitor.consecutiveRateLimits >= cfg.maxConsecutiveRateLimits) return true;
    if (riskMonitor.rateLimitTimestamps.length >= cfg.maxRateLimitsInWindow) return true;
    if (riskMonitor.consecutiveFailures >= cfg.maxConsecutiveFailures) return true;
    return false;
}

// ============================================================================
// CAMPAIGN COUNTERS (sent / failed / skipped, restriction notice, events)
// ============================================================================

function setLastEvent(type) {
    campaignState.lastEvent = { type, at: new Date().toISOString() };
}

function recordErrorClass(errorClass) {
    const counts = campaignState.stats.errorCounts;
    counts[errorClass] = (counts[errorClass] || 0) + 1;
}

/** A contact that will not be sent again: counts it and moves past it. */
function recordContactNotDelivered(index, numero, motivo, kind) {
    if (kind === 'skipped') {
        campaignState.skippedCount++;
    } else {
        campaignState.failedCount++;
    }
    pushFailedContact(campaignState.failedContacts, { index, numero, motivo });
    campaignState.config.currentIndex = index + 1;
}

function applyRestrictionAfterError(errorClass) {
    const decision = decideAfterSendError(
        { restriction: campaignState.restriction, restrictionStreak: campaignState.restrictionStreak },
        errorClass
    );
    campaignState.restriction = decision.state.restriction;
    campaignState.restrictionStreak = decision.state.restrictionStreak;
    return decision;
}

function applyRestrictionAfterSuccess() {
    const decision = decideAfterSendSuccess(
        { restriction: campaignState.restriction, restrictionStreak: campaignState.restrictionStreak }
    );
    campaignState.restriction = decision.state.restriction;
    campaignState.restrictionStreak = decision.state.restrictionStreak;
    return decision;
}

/** Pausa por riesgo. Si el usuario ya pidió detener, gana la detención. */
function autoPauseCampaign(eventType) {
    if (isStopRequested()) {
        notifyProgress();
        return false;
    }
    campaignState.stats.autoPauses++;
    setLastEvent(eventType);
    campaignState.status = 'paused';
    notifyProgress();
    return true;
}

function isStopRequested() {
    return campaignState.status === 'stopping' || campaignState.status === 'stopped';
}

function sendInterruptedError() {
    const error = new Error('SEND_INTERRUPTED');
    error.interrupted = true;
    return error;
}

/**
 * Send message with retries
 * Now includes automatic silent reconnection attempt on session closed errors
 *
 * `control` lo da el lazo: decide si puede salir un intento, anota el intento en curso
 * y hace interrumpibles las esperas que no son un envío. Si la campaña deja de estar en
 * marcha antes de un intento, lanza un error con `interrupted`: no quedó nada pendiente.
 */
async function sendMessageWithRetries(phoneNumber, message, mediaPath, maxRetries, initialTimeout, countryCode, control) {
    const guarded = async (promise, timeoutMs, timeoutValue) => {
        const result = await control.untilExit(promise, timeoutMs, timeoutValue);
        if (result.interrupted) throw sendInterruptedError();
        return result.value;
    };
    const logPrefix = `Send Message (${phoneNumber.toString().substring(0, 10)}...)`;
    let lastError;
    let sessionClosed = false;
    let rateLimited = false;
    let restricted = false;
    let reconnectAttempted = false;

    // Scale the media timeout by file size (see MEDIA_TIMEOUT_* notes). Text keeps the caller's timeout.
    let effectiveInitialTimeout = scaledMs(initialTimeout);
    if (mediaPath) {
        try {
            const sizeBytes = fs.statSync(mediaPath).size;
            const sizeBasedMs = MEDIA_TIMEOUT_BASE_MS + Math.ceil(sizeBytes / MEDIA_UPLOAD_BYTES_PER_MS);
            effectiveInitialTimeout = scaledMs(Math.min(MEDIA_TIMEOUT_MAX_MS, Math.max(initialTimeout, sizeBasedMs)));
            logger?.info(`${logPrefix}: Media timeout scaled to ${effectiveInitialTimeout}ms for ${Math.round(sizeBytes / 1024)}KB file`);
        } catch (statErr) {
            logger?.warn(`${logPrefix}: Could not stat media for timeout scaling: ${statErr.message}`);
        }
    }

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const timeout = Math.floor(effectiveInitialTimeout * (1 + (attempt - 1) * 0.5));
            logger?.info(`${logPrefix}: Intento ${attempt}/${maxRetries} con timeout de ${timeout}ms`);

            if (!control.canAttempt()) throw sendInterruptedError();

            // Before first attempt, verify connection is ready
            if (attempt === 1 && adapter && typeof adapter.verifyConnectionAlive === 'function') {
                const isAlive = await guarded(adapter.verifyConnectionAlive(), ADAPTER_CALL_MAX_MS, false);
                if (!isAlive) {
                    logger?.warn(`${logPrefix}: Connection not alive before send, attempting to restore...`);
                    if (adapter && typeof adapter.ensureConnectionReady === 'function') {
                        const restored = await guarded(adapter.ensureConnectionReady(30000), 30000 + ADAPTER_RECONNECT_MARGIN_MS, false);
                        if (!restored) {
                            logger?.error(`${logPrefix}: Failed to restore connection before send`);
                            throw new Error('WhatsApp client is not connected');
                        }
                        logger?.info(`${logPrefix}: Connection restored, proceeding with send`);
                    }
                }
            }

            let sendPromise;

            // Sin ninguna espera entre el permiso, la marca y el envío: un lazo anulado o
            // una campaña pausada no llegan a enviar, y ningún intento sale sin su marca.
            if (!control.canAttempt()) throw sendInterruptedError();
            control.markAttempt();
            if (mediaPath) {
                sendPromise = adapter.sendMediaMessage(phoneNumber, mediaPath, message, countryCode);
            } else {
                sendPromise = adapter.sendTextMessage(phoneNumber, message, countryCode);
            }

            let timeoutTimer = null;
            try {
                await Promise.race([
                    sendPromise,
                    new Promise((_, reject) => {
                        timeoutTimer = setTimeout(() => {
                            const timeoutError = new Error(`Message send timeout after ${timeout}ms`);
                            timeoutError.isTimeout = true;
                            reject(timeoutError);
                        }, timeout);
                    })
                ]);
            } finally {
                clearTimeout(timeoutTimer);
            }

            // Update adapter activity on successful send
            if (adapter && typeof adapter.updateActivity === 'function') {
                adapter.updateActivity();
            }

            if (attempt > 1) {
                logger?.info(`${logPrefix}: Mensaje enviado exitosamente después de ${attempt} intentos`);
            }

            return true;

        } catch (error) {
            if (error.interrupted) throw error;
            lastError = error;
            logger?.warn(`${logPrefix}: Intento ${attempt}/${maxRetries} falló: ${error.message}`);

            // Un vencimiento no dice si WhatsApp lo recibió: la marca queda hasta que el lazo lo anote.
            if (!error.isTimeout) control.attemptFailed();

            // Detect session closed error
            if (isSessionClosedError(error)) {
                // Try to reconnect silently before giving up
                if (!reconnectAttempted && adapter && typeof adapter.ensureConnectionReady === 'function') {
                    // El contacto se va a reintentar de todos modos: sin campaña en marcha no se espera la reconexión.
                    if (!control.canAttempt()) throw sendInterruptedError();
                    reconnectAttempted = true;
                    logger?.info(`${logPrefix}: Session closed detected, attempting silent reconnection...`);
                    console.log(`whatsapp-logic: ${logPrefix} - Attempting silent reconnection...`);

                    const reconnected = await guarded(adapter.ensureConnectionReady(45000), 45000 + ADAPTER_RECONNECT_MARGIN_MS, false);

                    if (reconnected) {
                        logger?.info(`${logPrefix}: Silent reconnection successful, retrying send...`);
                        console.log(`whatsapp-logic: ${logPrefix} - Reconnection successful, retrying...`);
                        // Don't count this as an attempt, continue to retry
                        attempt--;
                        continue;
                    } else {
                        logger?.error(`${logPrefix}: Silent reconnection failed`);
                        console.log(`whatsapp-logic: ${logPrefix} - Silent reconnection failed`);
                    }
                }

                sessionClosed = true;
                logger?.error(`${logPrefix}: SESSION CLOSED DETECTED - No point in retrying`);
                break;
            }

            // A restricted account rejects every message; retrying only spends more attempts
            // against the restriction. Stop and let the campaign loop decide whether to pause.
            if (isRestrictionError(error)) {
                restricted = true;
                logger?.error(`${logPrefix}: RESTRICTION DETECTED (bad-request) - not retrying`);
                break;
            }

            // Detect WhatsApp rate-limiting: retrying within seconds would worsen ban risk.
            // Stop here and let the campaign loop apply a proper cooldown / auto-pause.
            if (isRateLimitError(error)) {
                rateLimited = true;
                logger?.error(`${logPrefix}: RATE LIMIT DETECTED - stopping retries to protect the account`);
                break;
            }

            // Media that times out is NOT retried: the upload may already have completed on
            // WhatsApp's side, so retrying would deliver the same file again. Fail clearly instead.
            // Same for text: WhatsApp may have received it and only the confirmation was lost.
            if (error.isTimeout && !mediaPath) {
                logger?.error(`${logPrefix}: Text send timed out; NOT retrying to avoid duplicate delivery`);
                const unconfirmedError = new Error(`SEND_UNCONFIRMED: ${error.message}`);
                unconfirmedError.isTimeout = true;
                unconfirmedError.errorClass = ERROR_CLASSES.TIMEOUT;
                throw unconfirmedError;
            }
            if (error.isTimeout && mediaPath) {
                logger?.error(`${logPrefix}: Media send timed out; NOT retrying to avoid duplicate delivery`);
                const mediaTimeoutError = new Error(`MEDIA_TIMEOUT: ${error.message}`);
                mediaTimeoutError.mediaTimeout = true;
                mediaTimeoutError.errorClass = ERROR_CLASSES.MEDIA;
                throw mediaTimeoutError;
            }

            // Exponential backoff
            if (attempt < maxRetries) {
                const delayTime = scaledMs(2000 * Math.pow(2, attempt - 1));
                logger?.info(`${logPrefix}: Esperando ${delayTime}ms antes del siguiente intento`);
                const retryAt = Date.now() + delayTime;
                while (Date.now() < retryAt) {
                    if (!control.canAttempt()) throw sendInterruptedError();
                    await control.sleep(retryAt - Date.now());
                }
            }
        }
    }

    // Create appropriate error message
    let errorMsg;
    if (restricted) {
        errorMsg = `RESTRICTED: ${lastError.message}`;
        logger?.error(`${logPrefix}: Rejected by WhatsApp (bad-request) - possible account restriction`);
    } else if (rateLimited) {
        errorMsg = `RATE_LIMITED: ${lastError.message}`;
        logger?.error(`${logPrefix}: Failed due to WhatsApp rate limiting - cooldown required`);
    } else if (sessionClosed) {
        errorMsg = `SESSION_CLOSED: ${lastError.message}`;
        logger?.error(`${logPrefix}: Failed due to session closed - Reconnection required`);
    } else {
        errorMsg = `Failed to send message after ${maxRetries} attempts: ${lastError.message}`;
    }

    logger?.error(`${logPrefix}: ${errorMsg}`);

    const finalError = new Error(errorMsg);
    finalError.sessionClosed = sessionClosed;
    finalError.rateLimited = rateLimited;
    finalError.restricted = restricted;
    if (sessionClosed) {
        finalError.errorClass = ERROR_CLASSES.SESSION_CLOSED;
    } else if (restricted) {
        finalError.errorClass = ERROR_CLASSES.RESTRICTION;
    } else if (rateLimited) {
        finalError.errorClass = ERROR_CLASSES.RATE_LIMIT;
    } else {
        finalError.errorClass = classifySendError(lastError);
    }
    throw finalError;
}

/**
 * Send campaign start notification to supervisors
 */
async function sendCampaignStartNotification(supervisorNumbers, totalContacts, logCallback) {
    const logPrefix = 'Campaign Start Notification';

    if (!supervisorNumbers || supervisorNumbers.length === 0) {
        logger?.info(`${logPrefix}: No supervisor numbers configured, skipping notifications`);
        return true;
    }

    if (!adapter || !adapter.isAuthenticated()) {
        logger?.warn(`${logPrefix}: Client not ready, skipping notifications`);
        return false;
    }

    logger?.info(`${logPrefix}: Sending start notifications to ${supervisorNumbers.length} supervisors`);

    const startMessage = `Campaña iniciada\nContactos: ${totalContacts}\nInicio: ${new Date().toLocaleString()}`;

    let successCount = 0;

    for (const supNum of supervisorNumbers) {
        try {
            await safeRetryOperation(
                async () => await adapter.sendTextMessage(supNum, startMessage),
                3,
                2000,
                `start-notification-${supNum}`
            );
            successCount++;
            logger?.info(`${logPrefix}: Notification sent to supervisor ${supNum}`);
        } catch (error) {
            logger?.error(`${logPrefix}: Failed to notify supervisor ${supNum}: ${error.message}`);
        }
    }

    if (successCount === supervisorNumbers.length) {
        logger?.info(`${logPrefix}: All notifications sent successfully`);
        return true;
    } else {
        logger?.warn(`${logPrefix}: Some notifications failed (${successCount}/${supervisorNumbers.length})`);
        return false;
    }
}

// ============================================================================
// CAMPAIGN MANAGEMENT
// ============================================================================

/**
 * Restart sending from persisted state
 */
function restartSendingFromState(persistedCampaign, callbackProgress, logCallback, countdownCallback = null) {
    console.log("whatsapp-logic: Restarting sending process from persisted state.");

    revokeActiveRun();

    campaignState.id = persistedCampaign.id || `campaign-${Date.now()}`;
    campaignState.status = 'paused';
    campaignState.config = persistedCampaign.config;
    campaignState.config.currentIndex = persistedCampaign.config.currentIndex || persistedCampaign.currentIndex || 0;
    campaignState.sentCount = persistedCampaign.sent || 0;
    campaignState.totalContacts = persistedCampaign.total || 0;
    Object.assign(campaignState, restoreCampaignCounters(persistedCampaign));
    campaignState.progressCallback = callbackProgress;
    campaignState.logCallback = logCallback;
    campaignState.countdownCallback = countdownCallback;

    // La app se cerró con un envío en curso: ese contacto pudo recibirlo, no se reenvía.
    const pending = campaignState.pendingSend;
    campaignState.pendingSend = null;
    if (pending && pending.index === campaignState.config.currentIndex && pending.index < campaignState.totalContacts) {
        recordContactNotDelivered(pending.index, pending.numero, UNCONFIRMED_SEND_REASON, 'failed');
        recordErrorClass(ERROR_CLASSES.TIMEOUT);
        logger?.warn(`Campaign Restore: send to contact ${pending.index} was in progress when the app closed; not resending`);
        if (logCallback) {
            logCallback(`[${pending.index + 1}] ${pending.numero}: la app se cerró mientras se enviaba. No se reenvía; revisalo en el teléfono.`);
        }
    }

    setCountdownState('idle');

    console.log("whatsapp-logic: Campaign state restored - Total contacts:", campaignState.totalContacts, "Current index:", campaignState.config.currentIndex);

    notifyProgress();
}

function launchSendingLoop(isNewCampaign) {
    const run = createLoopRun();
    activeRun = run;
    runSendingLoop(run, isNewCampaign).catch((error) => {
        logger?.error(`whatsapp-logic: send loop ended with an unhandled error: ${error.message}`);
    });
    return run.settled;
}

/**
 * Start a new campaign (campaignId null) or make sure an existing one is sending.
 * The returned promise resolves when the loop first comes to rest: parked in a pause, or finished.
 */
function startSending(config, callbackProgress, logCallback, initialStartIndex = 0, campaignId = null, countdownCallback = null) {
    if (campaignId) {
        if (campaignState.id !== campaignId) {
            console.warn(`whatsapp-logic: Cannot resume campaign ${campaignId}: it is not the campaign in memory`);
            return Promise.resolve();
        }
        if (callbackProgress) campaignState.progressCallback = callbackProgress;
        if (logCallback) campaignState.logCallback = logCallback;
        if (countdownCallback) campaignState.countdownCallback = countdownCallback;
        if (campaignState.status === 'paused') resumeSending(campaignId);
        return activeRun ? activeRun.settled : Promise.resolve();
    }

    // Se decide antes de tocar nada: rechazar un segundo inicio no puede frenar a la campaña en marcha.
    if (['running', 'pausing', 'stopping'].includes(campaignState.status)) {
        console.warn(`whatsapp-logic: Cannot start new campaign while another is active (status: ${campaignState.status})`);
        if (logCallback) {
            logCallback('Esperá a que la campaña actual se detenga para iniciar otra.');
        }
        return Promise.resolve();
    }

    revokeActiveRun();
    resetRiskMonitor();

    campaignState.id = `campaign-${Date.now()}`;
    campaignState.status = 'running';
    campaignState.config = config;
    campaignState.progressCallback = callbackProgress;
    campaignState.logCallback = logCallback;
    campaignState.countdownCallback = countdownCallback;
    campaignState.config.currentIndex = initialStartIndex > 0 ? initialStartIndex : (config.currentIndex > 0 ? config.currentIndex : 0);
    campaignState.sentCount = 0;
    Object.assign(campaignState, createCampaignCounters());
    campaignState.contacts = [];
    campaignState.totalContacts = 0;
    setCountdownState('sending');

    return launchSendingLoop(true);
}

/**
 * Vida de un lazo: envía los contactos y deja la campaña en un estado final.
 * Un lazo anulado sale sin tocar nada: el estado ya es de quien lo anuló.
 */
async function runSendingLoop(run, isNewCampaign) {
    try {
        const completed = await sendContacts(run, isNewCampaign);
        if (run.cancelled) return;

        if (completed) {
            campaignState.status = 'finished';
            setLastEvent('finished');
            logger?.info(`Campaign Finished: sent ${campaignState.sentCount}, failed ${campaignState.failedCount}, skipped ${campaignState.skippedCount}`);
            if (campaignState.logCallback) campaignState.logCallback(`Campaña terminada. Enviados: ${campaignState.sentCount} de ${campaignState.totalContacts}`);

            // Send final notification to supervisors
            const { supervisorNumbers } = campaignState.config;
            if (supervisorNumbers && supervisorNumbers.length > 0) {
                const finalMessage = `Campaña finalizada\nMensajes enviados: ${campaignState.sentCount}`;
                for (const supNum of supervisorNumbers) {
                    try {
                        const notified = await run.untilExit(safeRetryOperation(
                            async () => await adapter.sendTextMessage(supNum, finalMessage),
                            3,
                            2000,
                            `final-notification-${supNum}`
                        ));
                        if (notified.interrupted) break;
                    } catch (finalError) {
                        logger?.error(`Final Notification Error: ${finalError.message}`);
                    }
                }
            }
        }
    } catch (error) {
        if (!run.cancelled) {
            console.error("whatsapp-logic: CRITICAL Error during message sending:", error.message);
            logger?.error(`whatsapp-logic: CRITICAL ERROR during sending: ${error.message}`);
            if (campaignState.logCallback) campaignState.logCallback('La campaña se detuvo por un error. Si se repite, usá «Enviar diagnóstico».');
            campaignState.status = 'stopped';
            setLastEvent('stopped');
        }
    } finally {
        if (activeRun === run) activeRun = null;
        if (!run.cancelled) {
            // Sin lazo no puede quedar «en marcha» ni «deteniendo».
            if (campaignState.status !== 'finished') campaignState.status = 'stopped';
            console.log(`whatsapp-logic: Sending process has finished with status: ${campaignState.status}.`);
            try {
                notifyProgress();
            } catch (notifyError) {
                logger?.error(`whatsapp-logic: progress callback failed at loop end: ${notifyError.message}`);
            }
        }
        run.markSettled();
    }
}

async function parkWhilePaused(run) {
    console.log("whatsapp-logic: Sending paused. Waiting for resume...");
    run.parked = true;
    try {
        if (campaignState.countdownState.type !== 'idle') setCountdownState('idle');
        notifyProgress();
        run.markSettled();
        while (!run.cancelled && campaignState.status === 'paused') {
            await run.sleep(Infinity);
        }
    } finally {
        run.parked = false;
    }
}

async function loadContacts(run, isNewCampaign, logCallback) {
    const excelPath = campaignState.config.excelPath;
    console.log(`whatsapp-logic: Reading Excel file: ${excelPath}`);
    logger?.info('whatsapp-logic: Loading contacts from Excel file');

    const datos = await safeReadExcelFile(excelPath, 3);
    if (run.cancelled) return;
    console.log(`whatsapp-logic: Data loaded from Excel: ${datos.length} rows.`);
    logger?.info(`whatsapp-logic: Loaded ${datos.length} contacts from Excel file`);

    campaignState.contacts = datos;
    campaignState.totalContacts = datos.length;

    notifyProgress();
    if (run.exitRequested) return;

    // Send supervisor notifications for new campaigns only
    const { supervisorNumbers } = campaignState.config;
    if (isNewCampaign && supervisorNumbers && supervisorNumbers.length > 0) {
        try {
            const notification = await run.untilExit(sendCampaignStartNotification(
                supervisorNumbers,
                campaignState.totalContacts,
                logCallback
            ));
            if (!run.cancelled && !notification.interrupted && notification.value) {
                logger?.info(`Campaign Start: Supervisor notifications sent successfully`);
            }
        } catch (notificationError) {
            logger?.error(`Campaign Start: Error sending supervisor notifications: ${notificationError.message}`);
        }
    } else if (!isNewCampaign) {
        logger?.info(`Campaign Start: Skipping notifications for resumed campaign ${campaignState.id}`);
        console.log("whatsapp-logic: Skipping notifications for resumed campaign");
    }

    if (!run.cancelled) {
        logger?.info(`whatsapp-logic: Starting message sending loop from index ${campaignState.config.currentIndex} to ${campaignState.totalContacts - 1}`);
    }
}

/**
 * Recorre los contactos desde el avance guardado.
 * Devuelve true si no queda ninguno por procesar y false si tuvo que salir antes.
 */
async function sendContacts(run, isNewCampaign) {
    const logCallback = (line) => {
        if (!run.cancelled && campaignState.logCallback) campaignState.logCallback(line);
    };

    console.log(`whatsapp-logic: startSending initiated for campaign ${campaignState.id}.`);
    console.log(`whatsapp-logic: Current config:`, JSON.stringify(campaignState.config, null, 2));

    // Pre-flight: validate media size against WhatsApp's limits BEFORE sending to anyone, so a
    // too-large file fails once with a clear message instead of failing (and burning time) per contact.
    if (campaignState.config.messageType == 2 && campaignState.config.mediaPath) {
        try {
            const mp = campaignState.config.mediaPath;
            if (fs.existsSync(mp)) {
                const sizeBytes = fs.statSync(mp).size;
                const ext = path.extname(mp).toLowerCase();
                const limit = NON_DOCUMENT_EXTENSIONS.includes(ext) ? MEDIA_MAX_BYTES : DOCUMENT_MAX_BYTES;
                if (sizeBytes > limit) {
                    const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(1);
                    const limitMB = Math.round(limit / (1024 * 1024));
                    logger?.error(`Campaign Start: Media too large (${sizeMB}MB > ${limitMB}MB), aborting before send`);
                    logCallback(`El archivo adjunto pesa ${sizeMB} MB y WhatsApp acepta hasta ${limitMB} MB. Elegí uno más liviano y volvé a iniciar la campaña.`);
                    campaignState.status = 'stopped';
                    setLastEvent('stopped');
                    setCountdownState('idle');
                    return false;
                }
            }
        } catch (sizeErr) {
            logger?.warn(`Campaign Start: Could not validate media size: ${sizeErr.message}`);
        }
    }

    // El tope del lazo es el único lugar que decide entre salir, estacionarse o seguir:
    // toda espera interrumpida vuelve acá con `continue`.
    let contactsLoaded = false;
    for (;;) {
        if (run.cancelled) return false;

        if (campaignState.status === 'stopping') {
            console.log("whatsapp-logic: Sending process was stopped. Exiting loop.");
            return false;
        }

        if (campaignState.status === 'paused') {
            await parkWhilePaused(run);
            if (!run.cancelled && campaignState.status === 'running') console.log("whatsapp-logic: Sending resumed.");
            continue;
        }

        if (campaignState.status !== 'running') return false;

        if (!contactsLoaded) {
            // Se consulta el adaptador vigente en cada vuelta: una promesa de «listo» puede
            // quedar huérfana cuando el cliente se reinicia o se cierra la sesión.
            if (!(adapter && adapter.isAuthenticated())) {
                await run.sleep(CLIENT_READY_POLL_MS);
                continue;
            }
            await loadContacts(run, isNewCampaign, logCallback);
            contactsLoaded = true;
            continue;
        }

        const i = campaignState.config.currentIndex;
        if (!(i < campaignState.totalContacts)) return true;

        // Get current config values
        const {
            message, mediaPath, messageType, pausaCada,
            pausaMinima, pausaMaxima, sendDelay, maxRetries, timeout, countryCode,
            validateNumbers
        } = campaignState.config;

        const dato = campaignState.contacts[i];
        const numeroKey = Object.keys(dato).find(key => key.toLowerCase() === 'numero');
        const numero = numeroKey ? dato[numeroKey] : undefined;

        console.log(`whatsapp-logic: DEBUG - Contacto actual (index ${i}):`, JSON.stringify(dato, null, 2));
        console.log(`whatsapp-logic: DEBUG - Mensaje original:`, message);

        if (!(numero && numero.toString().length > 6)) {
            console.log(`El contacto ${numero} es invalido, no se le envió mensaje`);
            logCallback(`[${i + 1}] Número inválido o vacío, se omitió`);
            recordContactNotDelivered(i, numero, SKIP_REASONS.INVALID_NUMBER, 'skipped');
            notifyProgress();
            continue;
        }

        // Validate the number is registered on WhatsApp before sending (anti-ban).
        // Sending to non-existent numbers is a strong ban signal. Enabled by default;
        // set config.validateNumbers === false to disable. Fails open on check errors
        // so a transient connectivity problem never drops a valid contact.
        if (validateNumbers !== false && adapter && typeof adapter.checkNumberRegistered === 'function') {
            const lookup = await run.untilExit(
                adapter.checkNumberRegistered(numero, countryCode),
                ADAPTER_CALL_MAX_MS,
                { exists: true, checked: false }
            );
            if (lookup.interrupted || run.cancelled) continue;
            const { exists, checked } = lookup.value;
            if (checked && !exists) {
                logger?.info(`Number Validation: ${numero} is not registered on WhatsApp (index ${i}), skipping`);
                logCallback(`[${i + 1}] ${numero}: no tiene WhatsApp, se omitió`);
                recordContactNotDelivered(i, numero, SKIP_REASONS.NOT_ON_WHATSAPP, 'skipped');
                notifyProgress();
                // Brief spacing before the next onWhatsApp lookup (skipped on the last contact).
                const isLastContact = (i === campaignState.totalContacts - 1);
                if (!isLastContact) {
                    const riskCfg = getRiskConfig();
                    await controlledDelay(tiempoAleatorio(riskCfg.skipSpacingMinMs, riskCfg.skipSpacingMaxMs), 'send', run);
                }
                continue;
            }
            if (!checked) {
                logger?.warn(`Number Validation: Could not verify ${numero} (index ${i}), proceeding with send (fail-open)`);
            }
        }

        const sendControl = {
            // Un intento solo sale con la campaña en marcha y el lazo vigente.
            canAttempt: () => !run.cancelled && campaignState.status === 'running',
            // Queda guardado justo antes de cada intento: si la app se cierra antes de saber
            // el resultado, al reabrir este contacto no se reenvía (podría haberlo recibido).
            markAttempt: () => {
                campaignState.pendingSend = { index: i, numero: String(numero) };
                notifyProgress();
            },
            // WhatsApp respondió con un error: ese intento no llegó, así que mientras se
            // espera para reintentar la marca no debe quedar guardada.
            attemptFailed: () => {
                if (run.cancelled || !campaignState.pendingSend) return;
                campaignState.pendingSend = null;
                notifyProgress();
            },
            sleep: run.sleep,
            untilExit: run.untilExit
        };

        let sendError = null;
        const sendStartTime = Date.now();
        try {
            // Process message variables
            const processedMessage = processMessageVariables(message, dato);
            console.log(`whatsapp-logic: DEBUG - Mensaje procesado:`, processedMessage);

            logger?.info(`Message Send: Attempting to send message to ${numero} (index ${i})`);

            // Send message based on type
            if (messageType == 1) {
                await sendMessageWithRetries(numero, processedMessage, null, maxRetries, timeout, countryCode, sendControl);
            } else if (messageType == 2) {
                await sendMessageWithRetries(numero, processedMessage, mediaPath, maxRetries, timeout, countryCode, sendControl);
            }
        } catch (error) {
            sendError = error;
        }

        // The campaign may have been cleared/replaced during the send await; bail before
        // mutating stale/new state (prevents NaN currentIndex and cross-campaign corruption).
        if (run.cancelled) return false;

        // No salió ningún intento con resultado pendiente: el contacto sigue en su lugar.
        if (sendError && sendError.interrupted) continue;

        campaignState.pendingSend = null;

        if (!sendError) {
            logger?.info(`Message Send: Successfully sent message to ${numero} in ${Date.now() - sendStartTime}ms`);

            logCallback(`[${i + 1}] ${numero}: enviado`);
            campaignState.sentCount++;
            campaignState.config.currentIndex = i + 1;
            recordSendSuccess();
            if (applyRestrictionAfterSuccess().cleared) {
                logger?.info('Message Send: WhatsApp accepted a message again, restriction notice cleared');
            }
            notifyProgress();
        } else {
            logger?.error(`Message Send: Failed to send message to ${numero}: ${sendError.message}`);
            console.error(`whatsapp-logic: Failed to send message to ${numero}:`, sendError.message);

            const errorClass = classifySendError(sendError);
            recordErrorClass(errorClass);

            // Handle WhatsApp rate-limiting (anti-ban): cool down, and auto-pause if sustained.
            // The contact is retried, so it is not counted as failed.
            if (errorClass === ERROR_CLASSES.RATE_LIMIT) {
                recordSendFailure(true);
                logger?.warn(`Message Send: RATE LIMIT detected (consecutive: ${riskMonitor.consecutiveRateLimits})`);

                if (shouldAutoPauseForRisk()) {
                    logger?.error(`Message Send: Auto-pausing campaign - sustained WhatsApp rate limiting`);
                    logCallback('Campaña pausada: WhatsApp limitó los envíos varias veces seguidas. Reanudá más tarde.');
                    autoPauseCampaign('paused_rate_limit');
                    continue;
                }

                const cooldownMs = getRateLimitCooldownMs();
                notifyProgress();
                logCallback(`WhatsApp limitó los envíos. Se reintenta ${numero} en ${formatearTiempo(cooldownMs)}.`);
                const cooled = await controlledDelay(cooldownMs, 'pause', run);
                if (cooled) setCountdownState('sending');
                // The same contact is retried: the progress index did not move.
                continue;
            }

            // Handle session closed error: the contact is retried after reconnecting,
            // so it is not counted as failed.
            if (errorClass === ERROR_CLASSES.SESSION_CLOSED) {
                logger?.error(`Message Send: SESSION CLOSED - Pausing campaign automatically`);

                logCallback('Campaña pausada: se perdió la conexión con WhatsApp. Cuando se conecte, tocá «Reanudar».');

                if (!isStopRequested()) {
                    campaignState.status = 'paused';
                    setLastEvent('paused_session');
                }
                notifyProgress();
                continue;
            }

            // Final failure: the contact is not retried.
            const motivo = reasonFor(errorClass);
            recordContactNotDelivered(i, numero, motivo, 'failed');

            // Media (e.g. video) is intentionally not retried after a timeout in
            // sendMessageWithRetries (the upload may have completed). Surface it clearly.
            if (sendError.mediaTimeout) {
                logCallback(`[${i + 1}] ${numero}: el archivo adjunto tardó demasiado. No se reintentó para no duplicarlo; revisá en el chat si llegó.`);
            } else {
                logCallback(`[${i + 1}] ${numero}: no se entregó (${motivo})`);
            }

            const restrictionDecision = applyRestrictionAfterError(errorClass);
            if (restrictionDecision.pause) {
                logger?.error(`Message Send: Auto-pausing campaign - WhatsApp is rejecting messages (${restrictionDecision.reason})`);
                logCallback(restrictionDecision.reason === 'restriction-active'
                    ? 'El primer mensaje tampoco se entregó. La campaña sigue pausada.'
                    : `Campaña pausada: no se pudieron entregar ${RESTRICTION_STREAK_TO_PAUSE} mensajes seguidos. Revisá si WhatsApp restringió o bloqueó tu número; si no, puede que esos números no tengan WhatsApp.`);
                autoPauseCampaign('paused_restriction');
                continue;
            }

            // Other send failure - track for adaptive throttling and auto-pause on a streak
            recordSendFailure(false);
            if (shouldAutoPauseForRisk()) {
                logger?.error(`Message Send: Auto-pausing campaign - too many consecutive failures`);
                logCallback('Campaña pausada: fallaron varios envíos seguidos. Revisá tu conexión a internet y reanudá.');
                autoPauseCampaign('paused_failures');
                continue;
            }
            notifyProgress();
        }

        // Handle scheduled pause
        const isLastMessage = (i === campaignState.totalContacts - 1);
        if (campaignState.sentCount > 0 && campaignState.sentCount % pausaCada === 0 && !isLastMessage) {
            const tiempoPausa = tiempoAleatorio(pausaMinima * 60000, pausaMaxima * 60000);
            const tiempoFormateado = formatearTiempo(tiempoPausa);
            logCallback(`Pausa programada de ${tiempoFormateado}. Enviados hasta ahora: ${campaignState.sentCount}`);
            const adjustedPauseTime = Math.max(2000, tiempoPausa - 2000);
            const pauseCompleted = await controlledDelay(adjustedPauseTime, 'pause', run);
            if (pauseCompleted) setCountdownState('sending');
        } else if (!isLastMessage) {
            // Apply adaptive throttling: extend the gap when recent errors raise ban risk
            const throttleExtra = getThrottleExtraMs();
            if (throttleExtra > 0) {
                logger?.info(`Throttle: Adding ${throttleExtra}ms extra delay (level ${riskMonitor.throttleLevel}) due to recent errors`);
            }
            await controlledDelay(sendDelay * 1000 + throttleExtra, 'send', run);
        }
    }
}

/**
 * Pause sending
 */
function pauseSending(campaignId) {
    console.log("whatsapp-logic: Pausing sending...");

    if (campaignState.id === campaignId && campaignState.status === 'running') {
        campaignState.status = 'paused';
        setLastEvent('paused_user');
        setCountdownState('idle');
        if (activeRun) activeRun.poke();

        notifyProgress();
        console.log("whatsapp-logic: Campaign paused.");
        return true;
    }

    console.log("whatsapp-logic: Cannot pause - campaign not running or ID mismatch");
    return false;
}

/**
 * Resume sending
 */
function resumeSending(campaignId) {
    console.log("whatsapp-logic: Resuming sending...");

    if (campaignState.id === campaignId && campaignState.status === 'paused') {
        campaignState.status = 'running';
        setCountdownState('sending');
        // Cada reanudación arranca con el monitor de riesgo limpio, haya o no lazo vivo.
        resetRiskMonitor();

        if (activeRun) {
            // El lazo sigue vivo (estacionado, o todavía con un envío en curso): alcanza con
            // dejar la campaña en marcha. Arrancar otro lazo acá duplicaría los envíos.
            activeRun.poke();
        } else {
            console.log("whatsapp-logic: No active sending loop found. Starting a new one from the persisted state.");
            launchSendingLoop(false);
        }

        notifyProgress();
        console.log("whatsapp-logic: Campaign resumed.");
        return true;
    }

    console.log("whatsapp-logic: Cannot resume - campaign not paused or ID mismatch");
    return false;
}

/**
 * Stop sending
 */
function stopSending(campaignId) {
    console.log("whatsapp-logic: Stopping sending...");

    if (!campaignState.id || campaignState.id !== campaignId) {
        console.log("whatsapp-logic: Cannot stop - campaign ID mismatch");
        return false;
    }

    if (['stopping', 'stopped', 'finished'].includes(campaignState.status)) {
        return true;
    }

    setLastEvent('stopped');
    setCountdownState('idle');

    if (activeRun && !activeRun.parked) {
        // El lazo puede tener un envío en curso: sale él, después de anotar ese resultado.
        campaignState.status = 'stopping';
        activeRun.requestExit();
        console.log("whatsapp-logic: Campaign stopping...");
    } else {
        // Estacionado o sin lazo no hay nada en curso que esperar.
        revokeActiveRun();
        campaignState.status = 'stopped';
        console.log("whatsapp-logic: Campaign stopped.");
    }

    notifyProgress();
    return true;
}

/**
 * Clear campaign state
 */
function clearCampaign() {
    console.log("whatsapp-logic: Clearing campaign state...");

    revokeActiveRun();

    // Clear ban-risk monitor counters
    resetRiskMonitor();

    campaignState = createInitialCampaignState();
    setCountdownState('idle');

    console.log("whatsapp-logic: Campaign state cleared. sentCount:", campaignState.sentCount, "currentIndex:", campaignState.config.currentIndex);
    return true;
}

/**
 * Get current campaign status
 */
function getCampaignStatus() {
    return {
        id: campaignState.id,
        status: campaignState.status,
        sent: campaignState.sentCount,
        total: campaignState.totalContacts,
        currentIndex: campaignState.config.currentIndex || 0,
        config: campaignState.config,
        failedCount: campaignState.failedCount,
        skippedCount: campaignState.skippedCount,
        untrackedCount: campaignState.untrackedCount,
        failedContacts: campaignState.failedContacts,
        stats: campaignState.stats,
        lastEvent: campaignState.lastEvent,
        restriction: campaignState.restriction,
        restrictionStreak: campaignState.restrictionStreak,
        pendingSend: campaignState.pendingSend
    };
}

/**
 * Update active campaign configuration
 * @returns {Object|null} - Returns the updated campaign status object, or null if update failed
 */
function updateActiveCampaignConfig(newConfig) {
    if (campaignState.status === 'paused') {
        console.log("whatsapp-logic: Updating active campaign configuration...");
        campaignState.config = { ...campaignState.config, ...newConfig };
        notifyProgress();
        // Return the full campaign status object
        return getCampaignStatus();
    }

    console.log("whatsapp-logic: Cannot update config - campaign not paused");
    return null;
}

// ============================================================================
// CLIENT LIFECYCLE
// ============================================================================

/**
 * Destroy client instance
 */
async function destroyClientInstance() {
    const logPrefix = 'Destroy Client';
    logger?.info(`${logPrefix}: Starting client destruction...`);

    if (adapter) {
        try {
            await adapter.destroy();
            adapter = null;
            logger?.info(`${logPrefix}: Client destroyed successfully`);
        } catch (error) {
            logger?.error(`${logPrefix}: Error destroying client: ${error.message}`);
            adapter = null;
        }
    } else {
        logger?.info(`${logPrefix}: No active client to destroy`);
    }

    // Reset state
    isClientInitializing = false;
    initializationStartTime = null;
    clientReadyPromise = null;
    resolveClientReady = null;
    rejectClientReady = null;
}

/**
 * Logout and clear session
 */
async function logoutAndClearSession(dataPath) {
    const logPrefix = 'Logout & Clear Session';
    logger?.info(`${logPrefix}: Starting logout and session clear for path: ${dataPath}`);

    try {
        if (adapter) {
            await adapter.logout();
            adapter = null;
        }

        // Wait for file handles to release
        await delay(2000);

        // Delete session folder
        if (fs.existsSync(dataPath)) {
            logger?.info(`${logPrefix}: Deleting session folder: ${dataPath}`);
            await safeDeletePath(dataPath, 3);
            logger?.info(`${logPrefix}: Session folder deleted successfully`);
        }

        // Reset state
        isClientInitializing = false;
        initializationStartTime = null;
        clientReadyPromise = null;

        logger?.info(`${logPrefix}: Logout and session clear completed`);

    } catch (error) {
        logger?.error(`${logPrefix}: Error during logout and session clear: ${error.message}`);
        throw error;
    }
}

/**
 * Soft logout and reinitialize (keeps session, just reconnects)
 */
async function softLogoutAndReinitialize(dataPath, onQrCode, onClientReady, onDisconnected, onAuthFailure, logsDir = null) {
    const logPrefix = 'Soft Logout & Reinitialize';
    logger?.info(`${logPrefix}: Starting soft logout and reinitialize...`);

    try {
        // Destroy current adapter
        if (adapter) {
            await adapter.destroy();
            adapter = null;
        }

        // Wait a moment
        await delay(2000);

        // Reinitialize
        await initializeClient(dataPath, onQrCode, onClientReady, onDisconnected, onAuthFailure, logsDir);

        logger?.info(`${logPrefix}: Soft logout and reinitialize completed`);

    } catch (error) {
        logger?.error(`${logPrefix}: Error during soft logout and reinitialize: ${error.message}`);
        throw error;
    }
}

/**
 * Check connection health and reconnect if needed
 * Useful to call after system resume from suspension
 * @returns {Promise<boolean>} - True if connection is healthy
 */
async function checkAndReconnectIfNeeded() {
    const logPrefix = 'Check & Reconnect';
    const timestamp = new Date().toISOString();
    logger?.info(`${logPrefix}: Checking connection health...`);
    console.log(`[${timestamp}] whatsapp-logic: >>>>>> CHECK AND RECONNECT IF NEEDED CALLED <<<<<<`);
    console.log(`[${timestamp}] whatsapp-logic: adapter exists: ${!!adapter}`);

    if (!adapter) {
        logger?.info(`${logPrefix}: No adapter available`);
        console.log(`[${timestamp}] whatsapp-logic: No adapter available, returning false`);
        return false;
    }

    try {
        console.log(`[${timestamp}] whatsapp-logic: Calling adapter.checkAndReconnect()...`);
        // Check if adapter has checkAndReconnect method
        if (typeof adapter.checkAndReconnect === 'function') {
            const isHealthy = await adapter.checkAndReconnect();
            logger?.info(`${logPrefix}: Connection health check result: ${isHealthy ? 'healthy' : 'reconnecting'}`);
            console.log(`[${timestamp}] whatsapp-logic: Health check result: ${isHealthy ? 'HEALTHY' : 'RECONNECTING'}`);
            return isHealthy;
        } else {
            // Fallback: check if authenticated
            const isHealthy = adapter.isAuthenticated();
            logger?.info(`${logPrefix}: Fallback health check (isAuthenticated): ${isHealthy}`);
            console.log(`[${timestamp}] whatsapp-logic: Fallback health check result: ${isHealthy ? 'HEALTHY' : 'NOT AUTHENTICATED'}`);
            return isHealthy;
        }
    } catch (error) {
        logger?.error(`${logPrefix}: Error during health check: ${error.message}`);
        console.error(`[${timestamp}] whatsapp-logic: Error during health check: ${error.message}`);
        return false;
    }
}

/**
 * Force reconnection to WhatsApp
 * Useful after system resume from sleep/suspend
 * @returns {Promise<void>}
 */
async function forceReconnect() {
    const logPrefix = 'Force Reconnect';
    const timestamp = new Date().toISOString();
    logger?.info(`${logPrefix}: Force reconnect requested...`);
    console.log(`[${timestamp}] whatsapp-logic: >>>>>> FORCE RECONNECT CALLED <<<<<<`);
    console.log(`[${timestamp}] whatsapp-logic: adapter exists: ${!!adapter}`);

    if (!adapter) {
        logger?.info(`${logPrefix}: No adapter available, cannot reconnect`);
        console.log(`[${timestamp}] whatsapp-logic: No adapter available, cannot reconnect`);
        return;
    }

    try {
        console.log(`[${timestamp}] whatsapp-logic: Calling adapter.forceReconnect()...`);
        // Check if adapter has forceReconnect method
        if (typeof adapter.forceReconnect === 'function') {
            await adapter.forceReconnect();
            logger?.info(`${logPrefix}: Force reconnect initiated`);
            console.log(`[${timestamp}] whatsapp-logic: Force reconnect initiated successfully`);
        } else {
            // Fallback: destroy and let main.js reinitialize
            logger?.warn(`${logPrefix}: Adapter does not support forceReconnect, destroying client`);
            console.log(`[${timestamp}] whatsapp-logic: Adapter does not support forceReconnect, destroying client`);
            await destroyClientInstance();
        }
    } catch (error) {
        logger?.error(`${logPrefix}: Error during force reconnect: ${error.message}`);
        console.error(`[${timestamp}] whatsapp-logic: Error during force reconnect: ${error.message}`);
    }
}

/**
 * Get the current logger instance for external modules (like baileys-adapter)
 * @returns {object|null} - Winston logger instance or null if not initialized
 */
function getLogger() {
    return logger;
}

/**
 * Test-only: replaces the WhatsApp adapter so the real send loop can run against a fake.
 */
function setAdapterForTesting(fakeAdapter) {
    adapter = fakeAdapter;
    isClientInitializing = false;
    initializationStartTime = null;
    clientReadyPromise = null;
    resolveClientReady = null;
    rejectClientReady = null;
}

/**
 * Validate client closure
 */
async function validateClientClosure() {
    return adapter === null;
}

/**
 * Perform emergency cleanup
 */
async function performEmergencyCleanup(reason = 'emergency') {
    const logPrefix = 'Emergency Cleanup';
    logger?.info(`${logPrefix}: Starting emergency cleanup due to: ${reason}`);

    try {
        // Stop any ongoing campaigns
        if (campaignState.status === 'running' || campaignState.status === 'pausing') {
            revokeActiveRun();
            campaignState.status = 'stopped';
        }

        // Destroy client
        await destroyClientInstance();

        logger?.info(`${logPrefix}: Emergency cleanup completed`);
        return true;

    } catch (error) {
        logger?.error(`${logPrefix}: Error during emergency cleanup: ${error.message}`);
        return false;
    }
}

// ============================================================================
// EXCEL FUNCTIONS
// ============================================================================

/**
 * Get Excel headers with validation
 */
async function getExcelHeaders(excelPath) {
    try {
        const datos = await safeReadExcelFile(excelPath, 3);

        if (datos.length > 0) {
            const workbook = XLSX.readFile(excelPath);
            const sheetName = workbook.SheetNames[0];
            const sheet = workbook.Sheets[sheetName];
            const datosArray = XLSX.utils.sheet_to_json(sheet, { header: 1 });

            if (datosArray.length > 0) {
                const rawHeaders = datosArray[0];

                const hasItem = rawHeaders.some(header => header && header.toLowerCase() === 'item');
                const hasNumero = rawHeaders.some(header => header && header.toLowerCase() === 'numero');

                const missingFields = [];
                if (!hasItem) missingFields.push('item');
                if (!hasNumero) missingFields.push('numero');

                const headers = rawHeaders.filter(header =>
                    header && header.toLowerCase() !== 'item' && header.toLowerCase() !== 'numero'
                );

                return {
                    headers,
                    hasRequiredFields: missingFields.length === 0,
                    missingFields
                };
            }
        }

        return { headers: [], hasRequiredFields: false, missingFields: ['item', 'numero'] };

    } catch (error) {
        console.error("whatsapp-logic: Error reading Excel headers:", error);
        throw error;
    }
}

/**
 * Get first Excel row
 */
async function getFirstExcelRow(excelPath) {
    try {
        const datos = await safeReadExcelFile(excelPath, 3);

        if (datos.length > 0) {
            return datos[0];
        }
        return null;

    } catch (error) {
        console.error("whatsapp-logic: Error reading first Excel row:", error);
        throw error;
    }
}

// ============================================================================
// LEGACY COMPATIBILITY STUBS (Puppeteer-related, now no-ops)
// ============================================================================

// These functions are no longer needed with Baileys but are kept for API compatibility

function registerBotProcess(pid) {
    // No-op: Baileys doesn't use browser processes
}

function unregisterBotProcess(pid) {
    // No-op: Baileys doesn't use browser processes
}

function clearBotProcesses() {
    // No-op: Baileys doesn't use browser processes
}

function monitorBotProcesses() {
    // No-op: Baileys doesn't use browser processes
}

function startProcessMonitoring() {
    // No-op: Baileys doesn't use browser processes
}

function stopProcessMonitoring() {
    // No-op: Baileys doesn't use browser processes
}

async function safeLogoutWithEBUSYHandling(clientInstance, maxRetries = 3) {
    // Simplified: Just logout through adapter
    if (adapter) {
        try {
            await adapter.logout();
            return true;
        } catch (error) {
            logger?.error(`Safe Logout: Error: ${error.message}`);
            return false;
        }
    }
    return true;
}

async function forceReleaseChromeProcesses() {
    // No-op: Baileys doesn't use Chrome
    return true;
}

async function aggressiveSessionCleanup(sessionPath, maxRetries = 3) {
    // Simplified: Just delete the session folder
    return safeDeletePath(sessionPath, maxRetries);
}

// ============================================================================
// MODULE EXPORTS
// ============================================================================

module.exports = {
    initializeClient,
    startSending,
    pauseSending,
    resumeSending,
    stopSending,
    clearCampaign,
    restartSendingFromState,
    getCampaignStatus,
    updateActiveCampaignConfig,
    logoutAndClearSession,
    destroyClientInstance,
    performEmergencyCleanup,
    validateClientClosure,
    getExcelHeaders,
    getFirstExcelRow,
    getClientStatus,
    softLogoutAndReinitialize,
    setCountdownState,
    notifyCountdown,
    processMessageVariables,
    sendCampaignStartNotification,
    // Connection health check and reconnection
    checkAndReconnectIfNeeded,
    forceReconnect,
    // Logger access for external modules
    getLogger,
    initializeLogger,
    setLogger,
    // Tests only
    setAdapterForTesting,
    enableTestMode,
    getTestMode,
    // Legacy compatibility (Puppeteer-related, now no-ops)
    safeLogoutWithEBUSYHandling,
    forceReleaseChromeProcesses,
    aggressiveSessionCleanup,
    registerBotProcess,
    unregisterBotProcess,
    clearBotProcesses,
    monitorBotProcesses,
    startProcessMonitoring,
    stopProcessMonitoring
};
