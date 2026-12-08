/**
 * Pedidos de la app al servidor de licencias para los resúmenes y el diagnóstico.
 * Autentica igual que check_license: token en `Authorization: Bearer` y el
 * dispositivo en `X-Device-ID`. Nunca rechaza: un fallo de red vuelve como
 * { networkError: true }.
 */

const http = require('http');
const https = require('https');

const MAX_RESPONSE_BYTES = 64 * 1024;

function joinServerUrl(serverUrl, path) {
    return String(serverUrl || '').replace(/\/+$/, '') + path;
}

function authHeaders({ token, deviceId }) {
    const headers = { Authorization: `Bearer ${token}` };
    if (deviceId) headers['X-Device-ID'] = deviceId;
    return headers;
}

const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Rotación de la clave del servidor: si la respuesta de check_license trae un token
 * distinto del guardado y con forma de JWT, es el que hay que guardar.
 */
function isRenewedToken(currentToken, response) {
    const next = response && typeof response === 'object' ? response.token : undefined;
    return typeof next === 'string' && JWT_SHAPE.test(next) && next !== currentToken;
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch (error) {
        return null;
    }
}

/**
 * @param {object} options
 * @param {string} options.serverUrl
 * @param {string} options.path - p. ej. '/report'
 * @param {string} [options.method]
 * @param {object} [options.headers]
 * @param {Buffer} [options.body]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{status:number, body:object|null, retryAfterHeader?:string}|{networkError:true, error:Error}>}
 */
function requestLicenseServer({ serverUrl, path, method = 'POST', headers = {}, body = null, timeoutMs = 15000 }) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
        };

        let target;
        try {
            target = new URL(joinServerUrl(serverUrl, path));
        } catch (error) {
            finish({ networkError: true, error });
            return;
        }

        const client = target.protocol === 'https:' ? https : http;
        const finalHeaders = { ...headers };
        if (body) finalHeaders['Content-Length'] = body.length;

        const req = client.request(target, { method, headers: finalHeaders, timeout: timeoutMs }, (res) => {
            const chunks = [];
            let received = 0;
            res.on('data', (chunk) => {
                received += chunk.length;
                if (received <= MAX_RESPONSE_BYTES) {
                    chunks.push(chunk);
                } else {
                    res.destroy(new Error('Respuesta demasiado grande'));
                }
            });
            res.on('end', () => {
                finish({
                    status: res.statusCode,
                    body: parseJson(Buffer.concat(chunks).toString('utf8')),
                    retryAfterHeader: res.headers['retry-after']
                });
            });
            res.on('error', (error) => finish({ networkError: true, error }));
        });
        req.on('timeout', () => req.destroy(new Error('Tiempo de espera agotado')));
        req.on('error', (error) => finish({ networkError: true, error }));
        if (body) req.write(body);
        req.end();
    });
}

module.exports = {
    MAX_RESPONSE_BYTES,
    joinServerUrl,
    authHeaders,
    isRenewedToken,
    requestLicenseServer
};
