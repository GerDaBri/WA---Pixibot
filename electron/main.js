console.log('Node.js version:', process.versions.node);
const { app, BrowserWindow, ipcMain, dialog, protocol, net, powerSaveBlocker } = require('electron');
const { autoUpdater } = require('electron-updater');
const { pathToFileURL } = require('url');
const url = require('url');
const fs = require('fs').promises;
const path = require('path');
const qrcode = require('qrcode');
const Store = require('electron-store').default;
const winston = require('winston');
const config = require('./config');
const packageInfo = require('../package.json');
const whatsappLogic = require('../bot/whatsapp-logic');
const { createCampaignPersistence, createFileJournal, withoutFailedList } = require('./campaign-persistence');
const { createReportSender } = require('./send-reports');
const { brandFromPackageName, normalizeAppVersion } = require('./app-identity');
const { authHeaders, requestLicenseServer, isRenewedToken } = require('./license-server');
const { sendDiagnostic } = require('./diagnostics');
const { readOriginalRows, buildFailedWorkbook, workbookToBuffer, defaultExportFileName } = require('./failed-export');
const { redactTokens, TOKEN_PLACEHOLDER } = require('../bot/utils/redact');

// FASE 8: Importar nuevo sistema de logging
const { initializeLogging, createLogger, createAppLogFileTransport } = require('../bot/utils/logger');
const { formatUserMessage, classifyError } = require('../bot/utils/error-handler');
const SessionManager = require('../bot/managers/session-manager');

let mainWindow;

// --- Power Save Blocker Variables ---
let powerSaveBlockerId = null;
let isCampaignRunning = false;

// --- Power Save Blocker Functions ---
function preventSystemSleep(reason = 'WhatsApp campaign running') {
    if (powerSaveBlockerId === null) {
        // 'prevent-app-suspension' prevents system from sleeping
        powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
        isCampaignRunning = true;
        logApp('info', `✅ System sleep prevented: ${reason}`);
        logApp('info', `🔋 Power save blocker ID: ${powerSaveBlockerId}`);
        console.log(`Power save blocker started: ${powerSaveBlockerId}`);
    } else {
        logApp('info', `⚠️ Power save blocker already active (ID: ${powerSaveBlockerId})`);
    }
}

function allowSystemSleep(reason = 'Campaign ended') {
    if (powerSaveBlockerId !== null) {
        powerSaveBlocker.stop(powerSaveBlockerId);
        logApp('info', `✅ System sleep allowed again: ${reason}`);
        logApp('info', `🔋 Power save blocker stopped (ID: ${powerSaveBlockerId})`);
        console.log(`Power save blocker stopped: ${powerSaveBlockerId}`);
        powerSaveBlockerId = null;
        isCampaignRunning = false;
    }
}

// Verificar estado del power save blocker
function isPowerSaveBlockerActive() {
    if (powerSaveBlockerId !== null) {
        const isStarted = powerSaveBlocker.isStarted(powerSaveBlockerId);
        logApp('info', `🔋 Power save blocker status - ID: ${powerSaveBlockerId}, Active: ${isStarted}`);
        return isStarted;
    }
    return false;
}

// --- License Validation Helper Functions ---

// Función mejorada para validar y convertir fecha del servidor (maneja YYYY-MM-DD y YYYY-MM-DD HH:mm:ss)
function parseServerDate(dateString) {
    if (!dateString || typeof dateString !== 'string') {
        throw new Error('Fecha inválida del servidor');
    }
    
    // El servidor puede enviar fechas en formato "YYYY-MM-DD" o "YYYY-MM-DD HH:mm:ss"
    // Intentar ambos formatos
    let date;
    
    if (dateString.includes(' ')) {
        // Formato completo: "YYYY-MM-DD HH:mm:ss"
        date = new Date(dateString);
    } else {
        // Formato corto: "YYYY-MM-DD" - agregar tiempo por defecto
        date = new Date(dateString + 'T00:00:00.000Z');
    }
    
    if (isNaN(date.getTime())) {
        throw new Error('Formato de fecha inválido del servidor');
    }
    
    return date;
}

// Función mejorada para validar server_time (maneja timestamp Unix y string ISO 8601)
function validateServerTime(serverTimeValue) {
    if (serverTimeValue === null || serverTimeValue === undefined) {
        throw new Error('Server time inválido');
    }
    
    let serverDate;
    if (typeof serverTimeValue === 'number') {
        // Manejar timestamp Unix (segundos desde epoch)
        serverDate = new Date(serverTimeValue * 1000);
    } else if (typeof serverTimeValue === 'string') {
        // Manejar string ISO 8601
        serverDate = new Date(serverTimeValue);
    } else {
        throw new Error('Server time debe ser número (timestamp) o string ISO 8601');
    }
    
    if (isNaN(serverDate.getTime())) {
        throw new Error('Formato de server time inválido');
    }
    
    return serverDate.toISOString();
}

// Función para calcular días restantes de manera segura
function calculateDaysRemaining(endDate, currentDate = new Date()) {
    if (!(endDate instanceof Date) || isNaN(endDate.getTime())) {
        return null;
    }
    if (!(currentDate instanceof Date) || isNaN(currentDate.getTime())) {
        return null;
    }
    const timeDiff = endDate.getTime() - currentDate.getTime();
    return Math.max(0, Math.floor(timeDiff / (24 * 60 * 60 * 1000)));
}

// --- Número de prueba ---
// Con «--modo-prueba» (o PIXIBOT_MODO_PRUEBA=1 en desarrollo) la app usa un WhatsApp falso
// y su propia carpeta de datos, así nunca toca la sesión ni la campaña reales. Va antes
// del bloqueo de instancia única, que depende de la carpeta de datos.
const TEST_MODE = !app.isPackaged && (
    process.argv.includes('--modo-prueba') || process.env.PIXIBOT_MODO_PRUEBA === '1'
);
if (TEST_MODE) {
    const realUserData = app.getPath('userData');
    app.setPath('userData', `${realUserData}-prueba`);
    // Reusa la licencia de este equipo: iniciar sesión de nuevo ocuparía otro dispositivo de la licencia.
    const fsSync = require('fs');
    const testLicense = path.join(app.getPath('userData'), 'license-data.json');
    const realLicense = path.join(realUserData, 'license-data.json');
    if (!fsSync.existsSync(testLicense) && fsSync.existsSync(realLicense)) {
        fsSync.mkdirSync(app.getPath('userData'), { recursive: true });
        fsSync.copyFileSync(realLicense, testLicense);
    }
    const scenarioArg = process.argv.find(arg => arg.startsWith('--escenario='));
    whatsappLogic.enableTestMode({
        scenario: scenarioArg ? scenarioArg.slice('--escenario='.length) : 'completo',
        timeScale: 1 / 60
    });
}

// --- Single Instance Lock ---
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', (event, commandLine, workingDirectory) => {
        // Someone tried to run a second instance, we should focus our window.
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });

    // --- Centralized Logging ---
    // Lo técnico va solo a app.log; el panel «Registro de Actividad» recibe únicamente
    // las líneas de la campaña escritas para el cliente (logToPanel).
    function logApp(...args) {
        const validLevels = ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'];
        let level = 'info';
        let messageArgs = args;

        if (args.length > 0 && typeof args[0] === 'string' && validLevels.includes(args[0])) {
            level = args.shift();
            messageArgs = args;
        }

        const message = messageArgs.map(arg => typeof arg === 'object' ? JSON.stringify(arg, null, 2) : arg).join(' ');
        console.log(...messageArgs);
        logger.log(level, message);
    }

    function logToPanel(message) {
        const text = String(message);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('log-message', text);
        }
        logger.info(`panel: ${text}`);
    }

    // --- Electron Store Setup ---
    const store = new Store({
        name: 'campaign-data',
        defaults: {
            campaign: null // The entire campaign state object will be stored here
        }
    });

    const IMAGE_DIR = path.join(app.getPath('userData'), 'temp_images');
    const SESSION_PATH = path.join(app.getPath('userData'), 'session');
    const LOGS_DIR = path.join(app.getPath('userData'), 'logs');

    // --- Winston Logger Setup ---
    const logger = winston.createLogger({
        level: 'info',
        format: winston.format.combine(
            winston.format.timestamp(),
            winston.format.printf(({ timestamp, level, message }) => {
                return `${timestamp} [${level.toUpperCase()}]: ${message}`;
            })
        ),
        transports: [
            createAppLogFileTransport(LOGS_DIR),
            new winston.transports.Console()
        ]
    });
    whatsappLogic.setLogger(logger);

    // La lista de no entregados vive en su propio archivo: electron-store reescribe el
    // archivo entero en cada cambio y el estado de la campaña se guarda por contacto.
    const failedListStore = new Store({ name: 'campaign-failed-contacts' });
    const campaignPersistence = createCampaignPersistence({
        campaignStore: store,
        failedStore: failedListStore,
        journal: createFileJournal(path.join(app.getPath('userData'), 'campaign-failed-contacts.journal')),
        onError: (error) => logger.warn(`main.js: no se pudo guardar la lista de no entregados: ${error.message}`)
    });

    const APP_BRAND = brandFromPackageName(packageInfo.name);
    const APP_VERSION = normalizeAppVersion(app.getVersion());

    function readServerAuth() {
        const licenseStore = new Store({ name: 'license-data' });
        return {
            token: licenseStore.get('auth_token') || null,
            deviceId: licenseStore.get('device_unique_id') || null
        };
    }

    const reportSender = createReportSender({
        store: new Store({ name: 'send-reports' }),
        brand: APP_BRAND,
        appVersion: APP_VERSION,
        log: {
            info: (message) => logger.info(message),
            warn: (message) => logger.warn(message)
        },
        send: async (payload) => {
            const { token, deviceId } = readServerAuth();
            if (!token) return { status: 0, body: null };
            return requestLicenseServer({
                serverUrl: config.serverUrl,
                path: '/report',
                headers: { ...authHeaders({ token, deviceId }), 'Content-Type': 'application/json' },
                body: Buffer.from(JSON.stringify(payload), 'utf8'),
                timeoutMs: 15000
            });
        }
    });

    function handleCampaignProgress(progress) {
        if (progress && progress.id) campaignPersistence.onProgress(progress);
        // Las campañas del número de prueba no van a las estadísticas del servidor.
        if (!TEST_MODE) reportSender.onCampaignUpdate(progress);
        if (mainWindow) {
            mainWindow.webContents.send('campaign-update', withoutFailedList(progress));
        }
        if (progress && (progress.status === 'finished' || progress.status === 'stopped')) {
            allowSystemSleep(`Campaign ${progress.status}`);
        }
    }

    function redactTokenField(response) {
        if (!response || typeof response !== 'object' || !('token' in response)) return response;
        return { ...response, token: TOKEN_PLACEHOLDER };
    }

    // The persisted campaign carries the list of undelivered contacts (up to 20.000);
    // logging it whole would flood app.log and the activity panel.
    function summarizeCampaignForLog(campaign) {
        if (!campaign || typeof campaign !== 'object') return campaign;
        return {
            id: campaign.id,
            status: campaign.status,
            sent: campaign.sent,
            total: campaign.total,
            currentIndex: campaign.currentIndex ?? campaign.config?.currentIndex,
            failedCount: campaign.failedCount,
            skippedCount: campaign.skippedCount,
            restriction: campaign.restriction ?? null,
            lastEvent: campaign.lastEvent ?? null
        };
    }

    // app.log viaja en el diagnóstico, y la ventana le promete al cliente que el texto de sus mensajes no va.
    function summarizeConfigForLog(config) {
        if (!config || typeof config !== 'object') return config;
        return {
            campaignName: config.campaignName,
            messageType: config.messageType,
            messageLength: typeof config.message === 'string' ? config.message.length : 0,
            hasMedia: Boolean(config.mediaPath),
            pausaCada: config.pausaCada,
            pausaMinima: config.pausaMinima,
            pausaMaxima: config.pausaMaxima,
            sendDelay: config.sendDelay,
            maxRetries: config.maxRetries,
            timeout: config.timeout,
            supervisorCount: Array.isArray(config.supervisorNumbers) ? config.supervisorNumbers.length : 0,
            currentIndex: config.currentIndex,
            countryCode: config.countryCode
        };
    }

    // --- Main Window Creation ---
    function createWindow() {
        mainWindow = new BrowserWindow({
            width: 1200,
            height: 800,
            minWidth: 1000,
            minHeight: 700,
            center: true,
            autoHideMenuBar: true,
            icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
            backgroundColor: '#f8f9fa',
            webPreferences: {
                preload: path.join(__dirname, 'preload.js'),
                nodeIntegration: false,
                contextIsolation: true,
                webSecurity: true, // Ensure web security is enabled
                // Allow loading images from data URLs for QR codes
                contentSecurityPolicy: "default-src 'self' file:; script-src 'self' 'unsafe-inline' file:; style-src 'self' 'unsafe-inline' file: https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: app:; media-src 'self' file: app:; frame-src 'self' file: app:; connect-src 'self' https://web.whatsapp.com https://raw.githubusercontent.com;",
            },
        });

        if (app.isPackaged) {
            mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
        } else {
            mainWindow.loadURL('http://localhost:3000');
        }

        mainWindow.on('close', async (event) => {
            if (app.isQuitting) return;
            event.preventDefault();

            const { response } = await dialog.showMessageBox(mainWindow, {
                type: 'question',
                buttons: ['Salir', 'Cancelar'],
                cancelId: 1,
                title: 'Salir',
                message: '¿Querés cerrar la aplicación?',
            });

            if (response === 0) {
                // NUEVO: Mostrar overlay de cierre inmediatamente
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('show-closing-overlay');
                }

                const campaign = whatsappLogic.getCampaignStatus();
                if (campaignPersistence.saveFull(campaign)) {
                    logApp('info', 'main.js: Persisted campaign state on exit.', summarizeCampaignForLog(campaign));
                }
                //await whatsappLogic.destroyClientInstance();
                app.isQuitting = true;
                app.quit();
            }
        });
    }

    // --- App Lifecycle Events ---
    app.whenReady().then(async () => {
        await fs.mkdir(IMAGE_DIR, { recursive: true });
        await fs.mkdir(LOGS_DIR, { recursive: true });
        createWindow();

        // --- Auto Updater Setup ---
        // Configure auto-updater with migration support
        autoUpdater.autoDownload = true;
        autoUpdater.autoInstallOnAppQuit = true;

        // Migration logic for Pixibot
        if (app.isPackaged && app.getName() === 'Pixibot') {
            const currentVersion = app.getVersion();
            const migrationVersion = '1.0.4';

            // Check if we need to migrate from old repository
            if (currentVersion <= migrationVersion) {
                logApp('info', '🔄 Migration: Updating repository configuration for Pixibot');

                // Set feed URL to new repository for migration
                autoUpdater.setFeedURL({
                    provider: 'github',
                    owner: 'GerDaBri',
                    repo: 'Pixibot-Releases',
                    releaseType: 'release'
                });

                logApp('info', '✅ Migration: Now using Pixibot-Releases repository');
            } else {
                // Use standard configuration for new installations
                logApp('info', '✅ Using standard Pixibot-Releases repository');
            }
        }
        
        autoUpdater.on('checking-for-update', () => {
            logApp('info', '🔍 Checking for updates...');
        });

        autoUpdater.on('update-available', (info) => {
            logApp('info', '✅ Update available:', info.version);
            if (mainWindow) {
                mainWindow.webContents.send('update-available', info);
            }
        });

        autoUpdater.on('update-not-available', (info) => {
            logApp('info', 'ℹ️ Update not available. Current version:', info.version);
        });

        autoUpdater.on('error', (err) => {
            logApp('error', '❌ Error in auto-updater:', err.message);
            if (mainWindow) {
                mainWindow.webContents.send('update-error', err.message);
            }
        });

        autoUpdater.on('download-progress', (progressObj) => {
            const percent = Math.round(progressObj.percent);
            const speed = Math.round(progressObj.bytesPerSecond / 1024);
            let log_message = `📥 Downloading update: ${percent}% (${speed} KB/s)`;
            log_message += ` - ${Math.round(progressObj.transferred / 1024 / 1024)}MB / ${Math.round(progressObj.total / 1024 / 1024)}MB`;
            logApp('info', log_message);
            
            if (mainWindow) {
                mainWindow.webContents.send('download-progress', {
                    percent,
                    speed,
                    transferred: progressObj.transferred,
                    total: progressObj.total
                });
            }
        });

        autoUpdater.on('update-downloaded', (info) => {
            logApp('info', '✅ Update downloaded successfully:', info.version);
            if (mainWindow) {
                mainWindow.webContents.send('update-downloaded', info);
            }
            // Removed native dialog - React component handles the UI now
        });

        // Check for updates only in production
        if (app.isPackaged) {
            logApp('info', '🚀 Checking for updates in production mode...');
            autoUpdater.checkForUpdatesAndNotify();
        } else {
            logApp('info', '🔧 Development mode - skipping update check');
        }

        // Always initialize the client on startup, regardless of campaign state.
        // This ensures the client instance is created and listeners are set up.
        whatsappLogic.initializeClient(
            SESSION_PATH,
            (qr) => {
                logApp('info', 'main.js: QR code data received from whatsapp-logic (app.whenReady).');
                // Solo procesar QR si es válido (no 'SESSION_INVALID')
                if (qr && qr !== 'SESSION_INVALID') {
                    qrcode.toDataURL(qr, (err, url) => {
                        if (err) {
                            logApp('error', 'main.js: Error generating QR code data URL (initialize-client):', err);
                            if (mainWindow) mainWindow.webContents.send('qrcode', ''); // Send empty string on error
                            return;
                        }
                        logApp('info', 'main.js: QR code data URL generated (app.whenReady). Sending to renderer.');
                        if (mainWindow) mainWindow.webContents.send('qrcode', url);
                    });
                } else {
                    logApp('info', 'main.js: Ignoring invalid QR code (SESSION_INVALID) from whatsapp-logic.');
                }
            },
            () => {
                logApp('info', 'main.js: Client ready event - sending ready to renderer (app startup)');
                if (mainWindow) {
                    console.log("main.js: Sending 'ready' event to renderer (app startup)");
                    mainWindow.webContents.send('ready');
                } else {
                    console.log("main.js: WARNING - mainWindow not available for ready event (app startup)");
                }
            },
            (reason) => {
                const campaign = whatsappLogic.getCampaignStatus();
                if (campaignPersistence.saveFull(campaign)) {
                    logApp('info', 'main.js: Persisted campaign state on disconnect.', summarizeCampaignForLog(campaign));
                }
                if (mainWindow) mainWindow.webContents.send('disconnected', reason);
            },
            (msg) => { if (mainWindow) mainWindow.webContents.send('auth-failure', msg); },
            LOGS_DIR // Pass logs directory for logger initialization
        );

        // --- Robust Campaign Resumption on Startup ---
        const storedCampaign = campaignPersistence.loadStored();
        if (storedCampaign && (storedCampaign.status === 'running' || storedCampaign.status === 'paused')) {
            const cfg = storedCampaign.config;
            if (cfg && typeof cfg.pausaCada !== 'undefined' && typeof cfg.excelPath === 'string' && cfg.excelPath.length > 0) {
                logApp('info', 'main.js: Detected a valid persisted campaign on startup.', summarizeCampaignForLog(storedCampaign));
                whatsappLogic.restartSendingFromState(storedCampaign, handleCampaignProgress, logToPanel, (countdownData) => {
                    // Send countdown updates to renderer
                    // console.log('main.js: Received countdown update from whatsapp-logic:', countdownData);
                    if (mainWindow) {
                        //console.log('main.js: Sending countdown-update event to renderer');
                        mainWindow.webContents.send('countdown-update', countdownData);
                    } else {
                        console.log('main.js: mainWindow not available for countdown update');
                    }
                });
            } else {
                logApp('info', 'main.js: Detected corrupt or incomplete campaign state. Clearing state.');
                campaignPersistence.clear();
            }
        } else if (storedCampaign && (storedCampaign.status === 'stopped' || storedCampaign.status === 'finished')) {
            // A campaign the user explicitly stopped (or that already finished) must NOT be
            // auto-resumed — that would re-send messages. Clear the persisted state instead.
            logApp('info', `main.js: Persisted campaign was '${storedCampaign.status}'; not resuming, clearing state.`);
            campaignPersistence.clear();
        }

        // Resúmenes de envío: el «periodic» de cada 30 minutos se mira una vez por minuto,
        // y lo que quedó en cola de la sesión anterior sale al rato de abrir la app.
        const reportTick = setInterval(() => { if (!TEST_MODE) reportSender.onTick(whatsappLogic.getCampaignStatus()); }, 60 * 1000);
        reportTick.unref();
        setTimeout(() => { void reportSender.flush(); }, 30 * 1000).unref();

        protocol.handle('app', (request) => {
            const urlPath = request.url.slice('app://'.length);
            const filePath = path.join(IMAGE_DIR, decodeURIComponent(urlPath));
            // Contain to IMAGE_DIR: reject path traversal (e.g. %2e%2e%2f) that escapes the dir.
            const relative = path.relative(IMAGE_DIR, filePath);
            if (relative.startsWith('..') || path.isAbsolute(relative)) {
                console.error('main.js: Blocked app:// path traversal attempt:', urlPath);
                return new Response('Not found', { status: 404 });
            }
            return net.fetch(pathToFileURL(filePath).toString());
        });
    });

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') {
            app.quit();
        }
    });

    // FASE 8: Cleanup mejorado de procesos Puppeteer antes de quit
    app.on('before-quit', async (event) => {
        logApp('info', 'main.js: App is quitting, cleaning up browser processes...');

        try {
            // Prevenir quit inmediato para dar tiempo al cleanup
            event.preventDefault();

            // FASE 8: Sistema de cleanup con pasos ordenados y timeouts
            const cleanupSteps = [
                {
                    name: 'Cerrando...',
                    fn: () => allowSystemSleep('App closing'),
                    timeout: 2000
                },
                {
                    name: 'Liberando recursos...',
                    fn: () => whatsappLogic.forceReleaseChromeProcesses(),
                    timeout: 15000
                },
                {
                    name: 'Desconectando WhatsApp...',
                    fn: () => whatsappLogic.destroyClientInstance(),
                    timeout: 30000
                }
            ];

            for (const step of cleanupSteps) {
                // Enviar estado de cierre al renderer
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('update-closing-status', step.name);
                }

                try {
                    // Ejecutar con timeout para evitar bloqueos
                    await Promise.race([
                        Promise.resolve(step.fn()),
                        new Promise((_, reject) =>
                            setTimeout(() => reject(new Error(`Timeout: ${step.name}`)), step.timeout)
                        )
                    ]);
                    logApp('info', `main.js: Cleanup step completed: ${step.name}`);
                } catch (stepError) {
                    logApp('warn', `main.js: Cleanup step failed/timeout: ${step.name}`, stepError.message);
                    // Continuar con el siguiente paso aunque este falle
                }
            }

            // Enviar estado final
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update-closing-status', 'Cerrando la aplicación...');
            }

            logApp('info', 'main.js: Browser cleanup completed, quitting app...');

            // Dar un pequeño delay para que se muestre el último mensaje
            await new Promise(resolve => setTimeout(resolve, 300));

            // Permitir quit después del cleanup
            app.exit(0);
        } catch (error) {
            logApp('error', 'main.js: Error during browser cleanup:', error);
            // Quit anyway even if cleanup fails
            app.exit(1);
        }
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });

    // --- Process Message Listener for Bot Events ---
    process.on('message', (message) => {
        if (message.type === 'browser-closed') {
            logApp('info', 'main.js: Browser closed event received from whatsapp-logic:', message);
            if (mainWindow) {
                mainWindow.webContents.send('browser-closed', message);
            }
        }
    });

    // --- IPC Handlers ---

    ipcMain.handle('get-test-mode', () => TEST_MODE);

    // Query the true status from whatsapp-logic
    ipcMain.handle('get-campaign-status', () => {
        return withoutFailedList(whatsappLogic.getCampaignStatus());
    });

    // Save campaign configuration before starting
    ipcMain.handle('save-campaign-config', (event, config) => {
        logApp('info', 'main.js: Saving campaign config.', summarizeConfigForLog(config));
        const campaignToStore = {
            id: `campaign-${Date.now()}`,
            status: 'inactive',
            config: config,
            sent: 0,
            total: 0
        };
        campaignPersistence.saveCampaign(campaignToStore);
        campaignPersistence.clearFailedList();
        return campaignToStore;
    });

    // Update a paused campaign's configuration
    ipcMain.handle('update-campaign-config', (event, newConfig) => {
        logApp(`main.js: update-campaign-config called with new config:`, summarizeConfigForLog(newConfig));
        try {
            const updatedCampaign = whatsappLogic.updateActiveCampaignConfig(newConfig);
            if (updatedCampaign) {
                campaignPersistence.onProgress(updatedCampaign);
                return { success: true, campaign: withoutFailedList(updatedCampaign) };
            } else {
                return { success: false, error: 'La campaña tiene que estar en pausa para cambiar la configuración.' };
            }
        } catch (error) {
            logApp(`main.js: Error updating campaign config:`, error.message);
            return { success: false, error: error.message };
        }
    });

    // IPC handler to re-initialize the client when requested from the renderer process
    ipcMain.handle('initialize-client', () => {
        logApp('info', 'main.js: initialize-client IPC called. Re-initializing WhatsApp client...');
        whatsappLogic.initializeClient(
            SESSION_PATH,
            (qr) => {
                logApp('info', 'main.js: QR code data received from whatsapp-logic (initialize-client IPC).');
                // Solo procesar QR si es válido (no 'SESSION_INVALID')
                if (qr && qr !== 'SESSION_INVALID') {
                    qrcode.toDataURL(qr, (err, url) => {
                        if (err) {
                            logApp('error', 'main.js: Error generating QR code data URL (initialize-client IPC):', err);
                            if (mainWindow) mainWindow.webContents.send('qrcode', ''); // Send empty string on error
                            return;
                        }
                        logApp('info', 'main.js: QR code data URL generated (initialize-client IPC). Sending to renderer.');
                        if (mainWindow) mainWindow.webContents.send('qrcode', url);
                    });
                } else {
                    logApp('info', 'main.js: Ignoring invalid QR code (SESSION_INVALID) from whatsapp-logic (initialize-client IPC).');
                }
            },
            () => {
                logApp('info', 'main.js: Client ready event - sending ready to renderer (initialize-client IPC)');
                if (mainWindow) {
                    console.log("main.js: Sending 'ready' event to renderer (initialize-client IPC)");
                    mainWindow.webContents.send('ready');
                } else {
                    console.log("main.js: WARNING - mainWindow not available for ready event (initialize-client IPC)");
                }
            },
            (reason) => {
                const campaign = whatsappLogic.getCampaignStatus();
                if (campaignPersistence.saveFull(campaign)) {
                    logApp('info', 'main.js: Persisted campaign state on disconnect.', summarizeCampaignForLog(campaign));
                }
                if (mainWindow) mainWindow.webContents.send('disconnected', reason);
            },
            (msg) => { if (mainWindow) mainWindow.webContents.send('auth-failure', msg); },
            LOGS_DIR // Pass logs directory for logger initialization
        );
    });

    // Start a new campaign
    ipcMain.handle('start-sending', (event, config) => {
        logApp('info', 'main.js: start-sending IPC called with config:', summarizeConfigForLog(config));
        try {
            // NUEVO: Prevenir sleep del sistema durante campaña
            preventSystemSleep('Campaign started');

            whatsappLogic.startSending(config, handleCampaignProgress, logToPanel, 0, null, (countdownData) => {
                // Send countdown updates to renderer
                if (mainWindow) {
                    mainWindow.webContents.send('countdown-update', countdownData);
                }
            });
            logApp('info', 'main.js: start-sending completed successfully');
        } catch (error) {
            logApp('error', 'main.js: Error in start-sending:', error);
            // NUEVO: Permitir sleep si hay error
            allowSystemSleep('Campaign error');
            throw error;
        }
    });

    // Pause the currently running campaign
    ipcMain.handle('pause-sending', (event, campaignId) => {
        logApp(`main.js: pause-sending called for campaign ${campaignId}`);
        whatsappLogic.pauseSending(campaignId);
        // NUEVO: Permitir sleep cuando campaña está pausada
        allowSystemSleep('Campaign paused');
    });

    // Resume the currently paused campaign
    ipcMain.handle('resume-sending', (event, campaignId) => {
        logApp(`main.js: resume-sending called for campaign ${campaignId}`);
        whatsappLogic.resumeSending(campaignId);
        // NUEVO: Prevenir sleep cuando campaña se reanuda
        preventSystemSleep('Campaign resumed');
    });

    // Stop the currently active campaign
    ipcMain.handle('stop-sending', (event, campaignId) => {
        logApp(`main.js: stop-sending called for campaign ${campaignId}`);
        whatsappLogic.stopSending(campaignId, 'user_request');
        // NUEVO: Permitir sleep cuando campaña se detiene
        allowSystemSleep('Campaign stopped');
    });

    // Clear all campaign data
    ipcMain.handle('clear-campaign-state', () => {
        logApp('info', 'main.js: clear-campaign-state called.');
        // First stop any active campaign to prevent the sending loop from continuing
        const currentCampaign = whatsappLogic.getCampaignStatus();
        if (currentCampaign.id && (currentCampaign.status === 'running' || currentCampaign.status === 'paused')) {
            logApp('info', `main.js: Stopping active campaign ${currentCampaign.id} before clearing.`);
            whatsappLogic.stopSending(currentCampaign.id, 'new_campaign');
        }
        whatsappLogic.clearCampaign();
        campaignPersistence.clear();
        logApp('info', 'main.js: Persisted campaign store cleared.');
        // NUEVO: Permitir sleep cuando campaña se limpia
        allowSystemSleep('Campaign cleared');
        return withoutFailedList(whatsappLogic.getCampaignStatus());
    });

    // Logout and clear session
    ipcMain.handle('logout', async () => {
        try {
            const campaign = whatsappLogic.getCampaignStatus();
            if (campaign.id) {
                whatsappLogic.stopSending(campaign.id, 'logout');
            }
            await whatsappLogic.softLogoutAndReinitialize(
                SESSION_PATH,
                (qr) => {
                    // Solo procesar QR si es válido (no 'SESSION_INVALID')
                    if (qr && qr !== 'SESSION_INVALID') {
                        qrcode.toDataURL(qr, (err, url) => {
                            if (err) {
                                logApp('Error generating QR code data URL on logout:', err);
                                if (mainWindow) mainWindow.webContents.send('qrcode', '');
                                return;
                            }
                            if (mainWindow) mainWindow.webContents.send('qrcode', url);
                        });
                    } else {
                        logApp('info', 'main.js: Ignoring invalid QR code (SESSION_INVALID) from whatsapp-logic (logout).');
                    }
                },
                () => {
                    logApp('info', 'main.js: Client ready event - sending ready to renderer (logout)');
                    if (mainWindow) {
                        console.log("main.js: Sending 'ready' event to renderer (logout)");
                        mainWindow.webContents.send('ready');
                    } else {
                        console.log("main.js: WARNING - mainWindow not available for ready event (logout)");
                    }
                },
                (reason) => {
                    const campaign = whatsappLogic.getCampaignStatus();
                    if (campaignPersistence.saveFull(campaign)) {
                        logApp('info', 'main.js: Persisted campaign state on disconnect.', summarizeCampaignForLog(campaign));
                    }
                    if (mainWindow) mainWindow.webContents.send('disconnected', reason);
                },
                (msg) => {
                    if (mainWindow) mainWindow.webContents.send('auth-failure', msg);
                },
                LOGS_DIR // Pass logs directory for logger initialization
            );
            return { success: true };
        } catch (error) {
            logApp('error', 'Failed to logout and clear session:', error);
            return { success: false, error: error.message };
        }
    });

    // --- Connection Health Check Handlers ---

    // Check connection health and reconnect if needed (useful after system resume)
    ipcMain.handle('check-and-reconnect', async () => {
        const timestamp = new Date().toISOString();
        try {
            console.log(`[${timestamp}] main.js: >>>>>> CHECK-AND-RECONNECT IPC HANDLER <<<<<<`);
            logApp('info', 'main.js: check-and-reconnect IPC called');
            const isHealthy = await whatsappLogic.checkAndReconnectIfNeeded();
            console.log(`[${timestamp}] main.js: Health check result: ${isHealthy ? 'HEALTHY' : 'RECONNECTING'}`);
            logApp('info', `main.js: Connection health check result: ${isHealthy ? 'healthy' : 'reconnecting'}`);
            return { success: true, isHealthy };
        } catch (error) {
            console.error(`[${timestamp}] main.js: Error in check-and-reconnect: ${error.message}`);
            logApp('error', 'main.js: Error in check-and-reconnect:', error.message);
            return { success: false, error: error.message };
        }
    });

    // Force reconnection to WhatsApp (useful after system resume from sleep)
    ipcMain.handle('force-reconnect', async () => {
        const timestamp = new Date().toISOString();
        try {
            console.log(`[${timestamp}] main.js: >>>>>> FORCE-RECONNECT IPC HANDLER <<<<<<`);
            logApp('info', 'main.js: force-reconnect IPC called');
            await whatsappLogic.forceReconnect();
            console.log(`[${timestamp}] main.js: Force reconnect initiated successfully`);
            logApp('info', 'main.js: Force reconnect initiated');
            return { success: true };
        } catch (error) {
            console.error(`[${timestamp}] main.js: Error in force-reconnect: ${error.message}`);
            logApp('error', 'main.js: Error in force-reconnect:', error.message);
            return { success: false, error: error.message };
        }
    });

    // --- License Management Handlers ---

    // Login user with server
    ipcMain.handle('login-user', async (event, email, password) => {
        if (TEST_MODE) {
            return { success: true, plan_name: 'Prueba', days_remaining: 999, status: 'active' };
        }
        try {
            // Validate inputs before building the request (defense-in-depth against a
            // compromised renderer and oversized payloads).
            if (typeof email !== 'string' || typeof password !== 'string' ||
                email.length === 0 || email.length > 320 ||
                password.length === 0 || password.length > 1024) {
                return { success: false, error: 'Credenciales inválidas' };
            }
            const http = require('http');
            const https = require('https');
            const serverUrl = config.serverUrl;

            // Log which server we're connecting to
            logApp('info', 'main.js: Login attempt using server:', serverUrl, 'Mode:', config.isPackaged ? 'production (packaged)' : 'development (unpacked)');

            // NUEVO: Verificar si existe device_id en licencia almacenada
            let storedDeviceId = null;
            try {
                const licenseStore = new Store({ name: 'license-data' });
                storedDeviceId = licenseStore.get('device_unique_id');
                if (storedDeviceId) {
                    logApp('info', 'main.js: Found stored device_id, will include in login request');
                } else {
                    logApp('info', 'main.js: No device_id found in stored license');
                }
            } catch (error) {
                logApp('warn', 'main.js: Error checking for stored device_id:', error.message);
            }

            // NUEVO: Incluir device_id en el POST data si existe
            const loginPayload = { email, password };
            if (storedDeviceId) {
                loginPayload.device_id = storedDeviceId;
            }
            const postData = JSON.stringify(loginPayload);

            return new Promise((resolve, reject) => {
                // Choose HTTP or HTTPS based on server URL
                const client = serverUrl.startsWith('https://') ? https : http;

                const req = client.request(`${serverUrl}/login`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(postData)
                    }
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => data += chunk);
                    res.on('end', () => {
                        logApp('info', 'main.js: Login response received - Status:', res.statusCode, 'Content-Type:', res.headers['content-type'], 'Data length:', data.length);
                        try {
                            const response = JSON.parse(data);
                            if (res.statusCode === 200) {
                                // Validate that we have required data
                                if (!response.token) {
                                    logApp('info', 'main.js: Login failed - no token in response');
                                    resolve({ success: false, error: 'El servidor no respondió como se esperaba. Probá de nuevo en unos minutos.' });
                                    return;
                                }

                                if (!response.license) {
                                    logApp('info', 'main.js: Login failed - no license data in response');
                                    logApp('info', 'main.js: Full response object:', redactTokenField(response));
                                    resolve({
                                        success: false,
                                        error: 'Esta cuenta no tiene una licencia. Contactá al administrador.',
                                        reason: 'no_license_data'
                                    });
                                    return;
                                }

                                // Validate license status
                                const licenseStatus = response.license.status;
                                logApp('info', 'main.js: Login license status:', licenseStatus);
                                logApp('info', 'main.js: Full license object:', response.license);

                                if (licenseStatus === 'suspended') {
                                    logApp('info', 'main.js: Login blocked - license suspended');
                                    resolve({
                                        success: false,
                                        error: 'Tu licencia está suspendida. Contactá al administrador.',
                                        reason: 'suspended'
                                    });
                                    return;
                                }

                                if (licenseStatus === 'expired') {
                                    logApp('info', 'main.js: Login blocked - license expired');
                                    resolve({
                                        success: false,
                                        error: 'Tu licencia está vencida. Contactá al administrador.',
                                        reason: 'expired'
                                    });
                                    return;
                                }

                                if (licenseStatus !== 'active') {
                                    logApp('info', 'main.js: Login blocked - invalid license status:', licenseStatus);
                                    resolve({
                                        success: false,
                                        error: 'Tu licencia no está activa. Contactá al administrador.',
                                        reason: 'invalid_status'
                                    });
                                    return;
                                }

                                // Calculate days remaining for login response
                                let loginDaysRemaining = response.license.days_remaining;

                                // Si no viene del servidor, calcularlo
                                if (loginDaysRemaining === undefined || loginDaysRemaining === null) {
                                    try {
                                        const endDate = parseServerDate(response.license?.end_date);
                                        const serverTime = new Date(validateServerTime(response.server_time));
                                        loginDaysRemaining = calculateDaysRemaining(endDate, serverTime);
                                        logApp('info', 'main.js: Login - calculated days remaining:', loginDaysRemaining);
                                    } catch (error) {
                                        console.warn('Error calculando días restantes en login:', error.message);
                                        loginDaysRemaining = null;
                                    }
                                } else {
                                    logApp('info', 'main.js: Login - server provided days remaining:', loginDaysRemaining);
                                }

                                // Store token, license and user data locally with fresh days_remaining
                                const licenseStore = new Store({ name: 'license-data' });

                                // Reemplazar almacenamiento actual con manejo completo de campos
                                const licenseToStore = {
                                    ...response.license,
                                    type: response.license?.type || null,
                                    start_date: response.license?.start_date || null,
                                    end_date: response.license?.end_date || null,
                                    status: response.license?.status || 'unknown',
                                    days_remaining: loginDaysRemaining,
                                    is_expired: response.license?.is_expired || false
                                };

                                logApp('info', 'main.js: Storing login data - token:', !!response.token, 'license status:', response.license.status, 'days remaining:', loginDaysRemaining);
                                licenseStore.set('auth_token', response.token);
                                licenseStore.set('license', licenseToStore);
                                licenseStore.set('user', response.user);

                                // Almacenar indicadores raíz adicionales
                                licenseStore.set('license_suspended', response.suspended || false);
                                licenseStore.set('license_expired', response.expired || false);
                                licenseStore.set('server_time', validateServerTime(response.server_time));
                                licenseStore.set('last_validation', Date.now());
                                licenseStore.set('last_check', Date.now()); // Agregar timestamp de última verificación
                                licenseStore.set('device_unique_id', response.device_unique_id || null); // Agregar almacenamiento del device_unique_id
                                logApp('info', 'main.js: Login data stored successfully with fresh days_remaining');

                                // Return response with calculated days_remaining
                                const loginResponse = {
                                    ...response,
                                    license: { ...response.license, days_remaining: loginDaysRemaining }
                                };
                                resolve({ success: true, ...loginResponse });
                            } else {
                                logApp('info', 'main.js: Login failed with response:', response);
                                resolve({ success: false, error: typeof response.error === 'string' && response.error ? response.error : 'No se pudo iniciar sesión. Probá de nuevo.' });
                            }
                        } catch (e) {
                            logApp('info', 'main.js: Login failed - invalid JSON response:', e.message);
                            logApp('info', 'main.js: Raw response data that failed to parse (first 300 chars):', data.substring(0, 300));
                            resolve({ success: false, error: 'El servidor no respondió como se esperaba. Probá de nuevo en unos minutos.' });
                        }
                    });
                });

                req.on('error', (err) => {
                    logApp('info', 'main.js: Login request failed with error:', err.message, 'Code:', err.code);
                    resolve({ success: false, error: 'No se pudo conectar con el servidor. Revisá tu conexión a internet.' });
                });

                req.write(postData);
                req.end();
            });
        } catch (error) {
            return { success: false, error: 'No se pudo iniciar sesión. Probá de nuevo.' };
        }
    });

    // Check license status
    ipcMain.handle('check-license-status', async () => {
        if (TEST_MODE) {
            return { valid: true, plan_name: 'Prueba', days_remaining: 999, status: 'active' };
        }
        try {
            const licenseStore = new Store({ name: 'license-data' });
            const token = licenseStore.get('auth_token');
            const cachedLicense = licenseStore.get('license');
            const serverTime = licenseStore.get('server_time');
            const lastCheck = licenseStore.get('last_check') || licenseStore.get('last_validation');

            // No token or no license data stored
            if (!token) {
                return {
                    valid: false,
                    reason: 'no_license',
                    message: 'Iniciá sesión para continuar'
                };
            }

            if (!cachedLicense) {
                return {
                    valid: false,
                    reason: 'no_license_data',
                    message: 'Contactá al administrador para activar tu licencia'
                };
            }

            // Check if we need to refresh from server (every 7 days)
            const needsRefresh = !lastCheck || (Date.now() - lastCheck) > config.licenseCheckInterval;
            logApp('info', 'main.js: License check - needsRefresh:', needsRefresh, 'lastCheck:', lastCheck, 'interval:', config.licenseCheckInterval);

            if (needsRefresh) {
                // Refresh from server
                logApp('info', 'main.js: License check needs refresh, making server request');
                const http = require('http');
                const https = require('https');
                const serverUrl = config.serverUrl;
                const serverRequestStart = Date.now();

                // NUEVO: Obtener device_id de licencia almacenada
                const storedDeviceId = licenseStore.get('device_unique_id');

                return new Promise((resolve, reject) => {
                    // Choose HTTP or HTTPS based on server URL
                    const client = serverUrl.startsWith('https://') ? https : http;

                    // NUEVO: Incluir device_id en headers si existe
                    const requestHeaders = {
                        'Authorization': `Bearer ${token}`
                    };
                    if (storedDeviceId) {
                        requestHeaders['X-Device-ID'] = storedDeviceId;
                        logApp('info', 'main.js: Including device_id in check_license request');
                    } else {
                        logApp('info', 'main.js: No device_id found for check_license request');
                    }

                    const req = client.request(`${serverUrl}/check_license`, {
                        method: 'GET',
                        headers: requestHeaders
                    }, (res) => {
                        const serverResponseStart = Date.now();
                        logApp('info', `main.js: Server request initiated, waiting for response (request time: ${serverResponseStart - serverRequestStart}ms)`);
                        let data = '';
                        res.on('data', (chunk) => data += chunk);
                        res.on('end', () => {
                            const serverResponseEnd = Date.now();
                            logApp('info', `main.js: Server response received, total time: ${serverResponseEnd - serverRequestStart}ms`);

                            // ENHANCED DIAGNOSTIC LOGGING - Validate response before parsing
                            const responseTimestamp = new Date().toISOString();
                            logApp('info', `main.js: DIAGNOSTIC - Response received at: ${responseTimestamp}`);
                            logApp('info', `main.js: DIAGNOSTIC - Response status code: ${res.statusCode}`);
                            logApp('info', `main.js: DIAGNOSTIC - Content-Type: ${res.headers['content-type']}`);
                            logApp('info', `main.js: DIAGNOSTIC - Response data length: ${data.length} bytes`);
                            logApp('info', `main.js: DIAGNOSTIC - Response headers:`, res.headers);
                            logApp('info', `main.js: DIAGNOSTIC - Response data preview (first 200 chars): ${redactTokens(data).substring(0, 200)}`);

                            // Check if response looks like HTML error page
                            const isHtmlResponse = data.trim().startsWith('<') && data.includes('</html>');
                            if (isHtmlResponse) {
                                logApp('error', `main.js: DIAGNOSTIC - Server returned HTML instead of JSON! This indicates a server error.`);
                                logApp('error', `main.js: DIAGNOSTIC - HTML Response (first 500 chars): ${data.substring(0, 500)}`);
                                logApp('error', `main.js: DIAGNOSTIC - Full response length: ${data.length}, suggesting server error page`);
                            }

                            // Additional diagnostic checks for common issues
                            if (data.length === 0) {
                                logApp('error', `main.js: DIAGNOSTIC - Empty response body received - possible network issue`);
                            }

                            if (res.statusCode >= 500) {
                                logApp('error', `main.js: DIAGNOSTIC - Server error (5xx) - backend service issue`);
                            }

                            if (res.statusCode === 404) {
                                logApp('error', `main.js: DIAGNOSTIC - Endpoint not found (404) - check server URL and endpoint path`);
                            }

                            if (res.statusCode === 401 || res.statusCode === 403) {
                                logApp('error', `main.js: DIAGNOSTIC - Authentication/Authorization error (${res.statusCode}) - check token validity`);
                            }

                            try {
                                const response = JSON.parse(data);

                                // Rotación de la clave del servidor: si trae un token nuevo, reemplaza al guardado.
                                if (res.statusCode === 200 && isRenewedToken(token, response)) {
                                    licenseStore.set('auth_token', response.token);
                                    logApp('info', 'main.js: License server issued a renewed token; stored it in place of the previous one');
                                }

                                // DIAGNOSTIC LOGGING - Validate parsed response structure
                                logApp('info', `main.js: DIAGNOSTIC - Parsed response keys: ${Object.keys(response || {}).join(', ')}`);
                                logApp('info', `main.js: DIAGNOSTIC - Response.valid: ${response?.valid} (type: ${typeof response?.valid})`);
                                logApp('info', `main.js: DIAGNOSTIC - Response.license exists: ${!!response?.license}`);
                                logApp('info', `main.js: DIAGNOSTIC - Response.license keys: ${response?.license ? Object.keys(response.license).join(', ') : 'N/A'}`);

                                if (res.statusCode === 200 && response.valid && response.license) {
                                    // Handle new response format with detailed license info
                                    const isExpired = response.license?.is_expired || false;

                                    // También mejorar el manejo de days_remaining considerando que puede no venir
                                    let daysRemaining = response.license?.days_remaining;

                                    // Si no viene del servidor, calcularlo
                                    if (daysRemaining === undefined || daysRemaining === null) {
                                        try {
                                            const endDate = parseServerDate(response.license?.end_date);
                                            const serverTime = new Date(validateServerTime(response.server_time));
                                            daysRemaining = calculateDaysRemaining(endDate, serverTime);
                                        } catch (error) {
                                            console.warn('Error calculando días restantes:', error.message);
                                            daysRemaining = null;
                                        }
                                    }
    
                                    // Manejar campos faltantes con valores por defecto seguros
                                    const isGloballySuspended = response.suspended || false;
                                    const isGloballyExpired = response.expired || false;
                                    const licenseStatus = response.license?.status || 'unknown';
                                    const isLicenseExpired = response.license?.is_expired || false;

                                    // Si no viene 'valid' del servidor, determinarlo basado en status
                                    const isValid = response.valid !== false && // Si no viene, asumir válido
                                                    !isGloballySuspended &&
                                                    !isGloballyExpired &&
                                                    licenseStatus === 'active' &&
                                                    !isLicenseExpired;

                                    if (isValid && response.license) {
                                        // Update cache with fresh calculated days_remaining
                                        const licenseToStore = { ...response.license, days_remaining: daysRemaining };
                                        licenseStore.set('license', licenseToStore);
                                        licenseStore.set('user', response.user);
                                        licenseStore.set('server_time', validateServerTime(response.server_time));
                                        licenseStore.set('last_check', Date.now());
                                        logApp('info', 'main.js: License check - stored fresh days_remaining:', daysRemaining);
                                        resolve({
                                            valid: true,
                                            license: response.license,
                                            user: response.user,
                                            reason: 'active',
                                            message: `Licencia válida - ${daysRemaining} días restantes`
                                        });
                                    } else if (isGloballySuspended || licenseStatus === 'suspended') {
                                        resolve({
                                            valid: false,
                                            reason: 'suspended',
                                            message: response.message || 'Tu licencia está suspendida',
                                            license: { ...response.license, days_remaining: daysRemaining },
                                            user: response.user
                                        });
                                    } else if (isGloballyExpired || licenseStatus === 'expired' || isLicenseExpired) {
                                        resolve({
                                            valid: false,
                                            reason: 'expired',
                                            message: response.message || 'Tu licencia está vencida',
                                            license: { ...response.license, days_remaining: daysRemaining },
                                            user: response.user
                                        });
                                    } else {
                                        resolve({
                                            valid: false,
                                            reason: 'invalid_status',
                                            message: response.message || 'Tu licencia no está activa',
                                            license: { ...response.license, days_remaining: daysRemaining },
                                            user: response.user
                                        });
                                    }
                                } else {
                                    // DIAGNOSTIC LOGGING - Detailed analysis of why response is considered invalid
                                    logApp('error', `main.js: DIAGNOSTIC - Response considered invalid. Debugging details:`);
                                    logApp('error', `main.js: DIAGNOSTIC - Status code: ${res.statusCode} (expected: 200)`);
                                    logApp('error', `main.js: DIAGNOSTIC - Response.valid: ${response?.valid} (expected: true)`);
                                    logApp('error', `main.js: DIAGNOSTIC - Response.license exists: ${!!response?.license} (expected: true)`);
                                    logApp('error', `main.js: DIAGNOSTIC - Full response object:`, redactTokenField(response));

                                    // Additional diagnostics for common issues
                                    if (res.statusCode !== 200) {
                                        logApp('error', `main.js: DIAGNOSTIC - HTTP error code ${res.statusCode} indicates server-side issue`);
                                    }
                                    if (response?.valid === false) {
                                        logApp('error', `main.js: DIAGNOSTIC - Server explicitly returned valid: false`);
                                        logApp('error', `main.js: DIAGNOSTIC - Server message: ${response?.message || 'No message provided'}`);
                                    }
                                    if (!response?.license && response?.valid !== false) {
                                        logApp('error', `main.js: DIAGNOSTIC - Missing license object in response`);
                                    }

                                    // Check if server returned 403 with valid: false - treat as no_license to allow login
                                    const is403WithValidFalse = res.statusCode === 403 && response?.valid === false;

                                    resolve({
                                        valid: false,
                                        reason: is403WithValidFalse ? 'no_license' : 'server_invalid',
                                        message: is403WithValidFalse ? 'Iniciá sesión para continuar' : 'No se pudo verificar la licencia. Probá de nuevo más tarde.',
                                        diagnostic: {
                                            statusCode: res.statusCode,
                                            hasValidField: 'valid' in response,
                                            validValue: response?.valid,
                                            hasLicense: !!response?.license,
                                            responseKeys: Object.keys(response || {}),
                                            is403WithValidFalse: is403WithValidFalse
                                        }
                                    });
                                }
                            } catch (e) {
                                // DIAGNOSTIC LOGGING - JSON parsing errors
                                logApp('error', `main.js: DIAGNOSTIC - JSON parsing failed. This is likely the root cause of server_invalid!`);
                                logApp('error', `main.js: DIAGNOSTIC - Parse error: ${e.message}`);
                                logApp('error', `main.js: DIAGNOSTIC - Raw data that failed to parse (first 500 chars): ${redactTokens(data).substring(0, 500)}`);
                                logApp('error', `main.js: DIAGNOSTIC - Data length: ${data.length}, Content-Type: ${res.headers['content-type']}`);

                                // Check if it's HTML error response
                                if (data.trim().startsWith('<')) {
                                    logApp('error', `main.js: DIAGNOSTIC - Server returned HTML error page instead of JSON`);
                                    logApp('error', `main.js: DIAGNOSTIC - This usually means: 500 Internal Server Error, 404 Not Found, or authentication failure`);
                                }

                                // If server check fails, use cached license validation
                                const validation = validateCachedLicense(cachedLicense, licenseStore);
                                logApp('info', `main.js: DIAGNOSTIC - Falling back to cached license validation:`, validation);
                                resolve(validation);
                            }
                        });
                    });

                    req.on('error', (err) => {
                        // If connection fails, use cached license validation
                        const validation = validateCachedLicense(cachedLicense, licenseStore);
                        resolve(validation);
                    });

                    req.end();
                });
            } else {
                // Use cached license validation but always recalculate days remaining
                logApp('info', 'main.js: Using cached license validation (no refresh needed)');
                const validation = validateCachedLicense(cachedLicense, licenseStore);

                // Always recalculate days remaining to ensure it's current
                if (validation.valid && validation.license) {
                    const currentTime = Math.floor(Date.now() / 1000);
                    const endDateStr = cachedLicense.end_date.replace(' ', 'T');
                    const endTime = new Date(endDateStr).getTime() / 1000;
                    const timeDiff = endTime - currentTime;
                    const freshDaysRemaining = Math.max(0, Math.floor(timeDiff / (24 * 60 * 60)));

                    validation.license.days_remaining = freshDaysRemaining;
                    logApp('info', 'main.js: Refreshed cached days remaining:', freshDaysRemaining);
                }

                return validation;
            }
        } catch (error) {
            logApp('error', 'License check error:', error);
            return {
                valid: false,
                reason: 'error',
                message: 'No se pudo verificar la licencia'
            };
        }
    });

    // Helper function to validate cached license
    function validateCachedLicense(cachedLicense, licenseStore) {
        if (!cachedLicense) {
            return {
                valid: false,
                reason: 'no_license_data',
                message: 'Contactá al administrador para activar tu licencia'
            };
        }

        // Corregir manejo de fechas en validación de caché
        try {
            const endDate = parseServerDate(cachedLicense.end_date);
            const currentTime = new Date();
            const isExpired = cachedLicense.is_expired ||
                             calculateDaysRemaining(endDate, currentTime) === 0;

            // Usar indicadores de caché también
            const isSuspended = cachedLicense.status === 'suspended' ||
                               licenseStore.get('license_suspended', false);

            if (isSuspended) {
                return {
                    valid: false,
                    reason: 'suspended',
                    message: 'Tu licencia está suspendida',
                    license: cachedLicense,
                    user: licenseStore.get('user')
                };
            }

            if (isExpired) {
                return {
                    valid: false,
                    reason: 'expired',
                    message: 'Tu licencia está vencida',
                    license: cachedLicense,
                    user: licenseStore.get('user')
                };
            }

            if (cachedLicense.status === 'active') {
                const daysRemaining = calculateDaysRemaining(endDate, currentTime);
                return {
                    valid: true,
                    license: { ...cachedLicense, days_remaining: daysRemaining },
                    user: licenseStore.get('user'),
                    reason: 'active',
                    message: `Licencia válida - ${daysRemaining} días restantes`
                };
            }

            return {
                valid: false,
                reason: 'invalid_status',
                message: 'Tu licencia no está activa',
                license: cachedLicense,
                user: licenseStore.get('user')
            };
        } catch (error) {
            console.warn('Error validando licencia en caché:', error.message);
            return {
                valid: false,
                reason: 'validation_error',
                message: 'No se pudo verificar la licencia',
                license: cachedLicense,
                user: licenseStore.get('user')
            };
        }
    }

    // --- File System Handlers ---

    ipcMain.handle('open-file-dialog', async () => {
        const { canceled, filePaths } = await dialog.showOpenDialog({
            properties: ['openFile'],
            filters: [{ name: 'Excel Files', extensions: ['xlsx', 'xls'] }]
        });
        return canceled ? null : filePaths[0];
    });

    ipcMain.handle('save-file-dialog', async () => {
        const { canceled, filePath } = await dialog.showSaveDialog({
            filters: [{ name: 'Excel Files', extensions: ['xlsx'] }],
            defaultPath: 'plantilla-wm.xlsx'
        });
        return canceled ? null : filePath;
    });

    ipcMain.handle('generate-excel-template', async () => {
        try {
            const XLSX = require('xlsx');

            // Datos de ejemplo con códigos de país
            const templateData = [
                {
                    item: '1',
                    numero: '50205551234',
                    nombre: 'Juan',
                    apellido: 'Pérez'
                },
                {
                    item: '2',
                    numero: '50377771234',
                    nombre: 'María',
                    apellido: 'González'
                },
                {
                    item: '3',
                    numero: '50488881234',
                    nombre: 'Carlos',
                    apellido: 'López'
                }
            ];

            // Crear workbook y worksheet
            const wb = XLSX.utils.book_new();
            const ws = XLSX.utils.json_to_sheet(templateData);

            // Agregar worksheet al workbook
            XLSX.utils.book_append_sheet(wb, ws, 'Datos Limpios');

            // Generar buffer
            const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

            logApp('info', 'main.js: Excel template generated successfully');
            return { success: true, buffer: buffer };
        } catch (error) {
            logApp('error', 'main.js: Failed to generate Excel template:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('save-excel-template', async (event, filePath, buffer) => {
        try {
            await fs.writeFile(filePath, Buffer.from(buffer));
            logApp('info', 'main.js: Excel template saved successfully to:', filePath);
            return { success: true };
        } catch (error) {
            logApp('error', 'main.js: Failed to save Excel template:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('open-media-dialog', async () => {
        const { canceled, filePaths } = await dialog.showOpenDialog({
            properties: ['openFile'],
            filters: [{ name: 'Media Files', extensions: ['jpg', 'jpeg', 'png', 'mp4', 'pdf'] }]
        });
        if (canceled) return null;

        try {
            const originalPath = filePaths[0];
            const fileName = path.basename(originalPath);
            const destinationPath = path.join(IMAGE_DIR, fileName);
            await fs.copyFile(originalPath, destinationPath);
            return destinationPath;
        } catch (error) {
            logApp('error', 'Failed to copy media:', error);
            return null;
        }
    });

    ipcMain.handle('read-file-content', async (event, filePath) => {
        try {
            // Defense-in-depth: this handler is only used to read user-selected Excel files.
            // Validate the input and restrict to spreadsheet extensions so a compromised
            // renderer cannot use it to read arbitrary files off disk.
            if (typeof filePath !== 'string' || filePath.length === 0) {
                throw new Error('Invalid file path');
            }
            const ext = path.extname(filePath).toLowerCase();
            if (ext !== '.xlsx' && ext !== '.xls') {
                throw new Error(`Disallowed file type: ${ext}`);
            }
            const fileContent = await fs.readFile(filePath);
            logApp(`main.js: Read file ${filePath}, size: ${fileContent.length} bytes.`);
            return fileContent.buffer;
        } catch (error) {
            logApp('error', 'Failed to read file content:', error);
            return null;
        }
    });

    ipcMain.handle('write-excel-file', async (event, fileContentBuffer) => {
        try {
            logApp(`main.js: Writing to template, received buffer size: ${fileContentBuffer.byteLength} bytes.`);
            const excelDataDir = path.join(app.getPath('userData'), 'excel_data');
            await fs.mkdir(excelDataDir, { recursive: true });
            const targetPath = path.join(excelDataDir, 'plantilla-wm.xlsx');
            const buffer = Buffer.from(fileContentBuffer);
            await fs.writeFile(targetPath, buffer);
            logApp(`main.js: Successfully wrote ${buffer.length} bytes to ${targetPath}.`);
            return { success: true };
        } catch (error) {
            logApp('error', 'Failed to write Excel file:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-excel-headers', async (event) => {
        try {
            const userExcelPath = path.join(app.getPath('userData'), 'excel_data', 'plantilla-wm.xlsx');
            const defaultExcelPath = path.join(__dirname, '..', 'excel', 'plantilla-wm.xlsx');

            let excelPathToUse;
            try {
                await fs.access(userExcelPath);
                excelPathToUse = userExcelPath;
            } catch (error) {
                excelPathToUse = defaultExcelPath;
            }
            const result = await whatsappLogic.getExcelHeaders(excelPathToUse);
            return { success: true, ...result, path: excelPathToUse };
        } catch (error) {
            logApp('error', 'Failed to get Excel headers:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-first-excel-row', async (event) => {
        try {
            const userExcelPath = path.join(app.getPath('userData'), 'excel_data', 'plantilla-wm.xlsx');
            const defaultExcelPath = path.join(__dirname, '..', 'excel', 'plantilla-wm.xlsx');

            let excelPathToUse;
            try {
                await fs.access(userExcelPath);
                excelPathToUse = userExcelPath;
            } catch (error) {
                excelPathToUse = defaultExcelPath;
            }
            const firstRow = await whatsappLogic.getFirstExcelRow(excelPathToUse);
            return { success: true, firstRow };
        } catch (error) {
            logApp('error', 'Failed to get first Excel row:', error);
            return { success: false, error: error.message };
        }
    });

    // New IPC handler to get client status
    ipcMain.handle('get-client-status', () => {
        return whatsappLogic.getClientStatus();
    });

    // Excel de no entregados: la lista se pide solo acá, no viaja en los avisos de progreso.
    ipcMain.handle('export-failed-contacts', async () => {
        try {
            const campaign = whatsappLogic.getCampaignStatus();
            const failedContacts = Array.isArray(campaign.failedContacts) ? campaign.failedContacts : [];
            if (!campaign.id || failedContacts.length === 0) {
                return { success: false, reason: 'empty' };
            }

            const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
                title: 'Guardar no entregados',
                defaultPath: path.join(app.getPath('downloads'), defaultExportFileName(campaign.config?.campaignName)),
                filters: [{ name: 'Excel', extensions: ['xlsx'] }]
            });
            if (canceled || !filePath) return { success: false, reason: 'canceled' };

            const original = readOriginalRows(campaign.config?.excelPath);
            const { workbook, count, reasons, fullColumns } = buildFailedWorkbook({
                original,
                failedContacts,
                total: campaign.total
            });
            await fs.writeFile(filePath, workbookToBuffer(workbook));
            logApp('info', `main.js: Exported ${count} undelivered contacts (all original columns: ${fullColumns})`);
            return {
                success: true,
                count,
                reasons,
                fullColumns,
                fileName: path.basename(filePath),
                folder: path.basename(path.dirname(filePath))
            };
        } catch (error) {
            logApp('error', 'main.js: Failed to export undelivered contacts:', error.message);
            return { success: false, reason: 'error' };
        }
    });

    // Diagnóstico para soporte: el final del registro con los datos personales tapados.
    let diagnosticInFlight = false;
    ipcMain.handle('send-diagnostic', async (event, note) => {
        if (diagnosticInFlight) return { success: false, kind: 'busy' };
        if (note !== undefined && note !== null && typeof note !== 'string') {
            return { success: false, kind: 'server' };
        }
        if (TEST_MODE) {
            // Con el número de prueba no sale nada hacia el servidor: se simula la respuesta.
            logger.info('main.js: Diagnostic simulated in test mode');
            return { success: true, code: 'PX-PRUEBA' };
        }
        diagnosticInFlight = true;
        try {
            const { token, deviceId } = readServerAuth();
            const result = await sendDiagnostic({
                serverUrl: config.serverUrl,
                token,
                deviceId,
                brand: APP_BRAND,
                appVersion: APP_VERSION,
                logsDir: LOGS_DIR,
                note: typeof note === 'string' ? note.slice(0, 2000) : ''
            });
            if (result.success) {
                logger.info(`main.js: Diagnostic sent, reference ${result.code}`);
            } else {
                logger.warn(`main.js: Diagnostic not sent (${result.kind}${result.status ? `, status ${result.status}` : ''})`);
            }
            return result;
        } catch (error) {
            logger.warn(`main.js: Diagnostic could not be prepared: ${error.message}`);
            return { success: false, kind: 'server' };
        } finally {
            diagnosticInFlight = false;
        }
    });

    // Handler for log messages from renderer
    ipcMain.on('log-message', (event, message) => {
        logApp('info', String(message));
    });

    // Handler for forcing the app to quit without confirmation
    ipcMain.handle('forceQuitApp', () => {
        const campaign = whatsappLogic.getCampaignStatus();
        if (campaignPersistence.saveFull(campaign)) {
            logApp('info', 'main.js: Persisted campaign state on force quit.', summarizeCampaignForLog(campaign));
        }
        app.isQuitting = true;
        app.quit();
    });

    // Handler for resetting license data
    ipcMain.handle('reset-license-data', () => {
        logApp('info', 'main.js: Starting license data reset');
        try {
            const licenseStore = new Store({ name: 'license-data' });
            const clearStart = Date.now();
            licenseStore.clear();
            const clearEnd = Date.now();
            logApp('info', `main.js: License store cleared in ${clearEnd - clearStart}ms`);
            logApp('info', 'main.js: License data reset successfully');
            return { success: true, message: 'License data reset successfully' };
        } catch (error) {
            logApp('error', 'main.js: Error during license data reset:', error);
            logApp('error', 'main.js: Error resetting license data:', error);
            return { success: false, error: error.message };
        }
    });

    // Handler for recalculating days remaining in cached license
    ipcMain.handle('recalculate-days-remaining', () => {
        logApp('info', 'main.js: Starting days remaining recalculation');
        try {
            const licenseStore = new Store({ name: 'license-data' });
            const cachedLicense = licenseStore.get('license');

            if (!cachedLicense) {
                return { success: false, error: 'No cached license data found' };
            }

            const currentTime = Math.floor(Date.now() / 1000);
            // Parse date string properly - handle format "2025-09-18 13:54:02"
            const endDateStr = cachedLicense.end_date.replace(' ', 'T'); // Convert to ISO format
            const endTime = new Date(endDateStr).getTime() / 1000;

            // Calculate days remaining more accurately
            // Use floor instead of ceil to avoid off-by-one errors
            const timeDiff = endTime - currentTime;
            const daysRemaining = Math.max(0, Math.floor(timeDiff / (24 * 60 * 60)));

            logApp('info', 'main.js: Recalculation details:', {
                currentTime,
                endTime,
                timeDiff,
                daysRemaining,
                endDateStr
            });

            // Update cached license with calculated days_remaining
            const updatedLicense = { ...cachedLicense, days_remaining: daysRemaining };
            licenseStore.set('license', updatedLicense);

            logApp('info', `main.js: Recalculated days remaining: ${daysRemaining}`);
            logApp('info', 'main.js: Days remaining recalculated successfully:', daysRemaining);
            return { success: true, days_remaining: daysRemaining };
        } catch (error) {
            logApp('error', 'main.js: Error recalculating days remaining:', error);
            logApp('error', 'main.js: Error recalculating days remaining:', error);
            return { success: false, error: error.message };
        }
    });

    // --- Update Control Handlers ---

    // Handler to manually check for updates
    ipcMain.handle('check-for-updates', () => {
        if (app.isPackaged) {
            logApp('info', 'Manual update check requested');
            autoUpdater.checkForUpdatesAndNotify();
        } else {
            logApp('info', 'Update check skipped - development mode');
        }
    });

    // Handler to manually download update
    ipcMain.handle('download-update', () => {
        if (app.isPackaged) {
            logApp('info', 'Manual update download requested');
            autoUpdater.downloadUpdate();
        } else {
            logApp('info', 'Update download skipped - development mode');
        }
    });

    // Handler to manually install update
    ipcMain.handle('install-update', () => {
        if (app.isPackaged) {
            logApp('info', 'Manual update install requested');
            app.isQuitting = true;
            autoUpdater.quitAndInstall(true, true); // (isSilent, isForceRunAfter)
        } else {
            logApp('info', 'Update install skipped - development mode');
        }
    });
}
