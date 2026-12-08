/**
 * Tapado de datos personales en el texto de un registro antes de que salga del
 * equipo del cliente (diagnóstico). Módulo puro: no toca disco ni estado.
 *
 * Orden: primero los tokens (su contenido trae corridas de dígitos), después los
 * emails (para que «50499998888@gmail.com» quede como email y no como número) y
 * al final los teléfonos.
 */

const TOKEN_PLACEHOLDER = '[token]';

const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;

// Los dominios de WhatsApp no son emails: «504...@s.whatsapp.net» es un JID y su
// número se tapa con la regla de teléfonos.
const EMAIL_PATTERN = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@(?!(?:s\.whatsapp\.net|c\.us|g\.us|lid|broadcast|newsletter)(?![A-Za-z0-9.-]))([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;

// Una corrida de 8 a 15 dígitos, con «+» opcional, que no forma parte de una corrida más larga.
const PHONE_RUN_PATTERN = /(?<!\d)(\+?)(\d{8,15})(?!\d)/g;

// Números escritos en grupos («9999-8888», «+504 9999 8888», «(504) 9999-8888»). Los
// grupos tienen 3 dígitos o más, así una fecha («2026-12-08») o una hora no coinciden.
const PHONE_GROUPED_PATTERN = /(?<![\d+])(\+\d{1,3}[ -]|\(\d{1,4}\)[ -]?)?\d{3,5}(?:[ -]\d{3,5}){1,3}(?!\d)/g;

const MIN_PHONE_DIGITS = 8;

function maskDigits(digits) {
    const hidden = Math.max(1, digits.length - 5);
    return digits.slice(0, 3) + '*'.repeat(hidden) + digits.slice(3 + hidden);
}

function redactTokens(text) {
    return text.replace(JWT_PATTERN, TOKEN_PLACEHOLDER);
}

function redactEmails(text) {
    return text.replace(EMAIL_PATTERN, (match, first, domain) => `${first}***@${domain}`);
}

function redactPhones(text) {
    const withRuns = text.replace(PHONE_RUN_PATTERN, (match, plus, digits) => plus + maskDigits(digits));
    return withRuns.replace(PHONE_GROUPED_PATTERN, (match) => {
        const digits = match.replace(/\D/g, '');
        if (digits.length < MIN_PHONE_DIGITS) return match;
        return (match.startsWith('+') ? '+' : '') + maskDigits(digits);
    });
}

/**
 * Devuelve el texto con teléfonos, JIDs, emails y tokens tapados. Un texto sin
 * esos datos vuelve igual.
 * @param {string} text
 * @returns {string}
 */
function redactSensitive(text) {
    if (typeof text !== 'string' || text.length === 0) return '';
    return redactPhones(redactEmails(redactTokens(text)));
}

module.exports = {
    TOKEN_PLACEHOLDER,
    redactSensitive,
    redactTokens,
    redactEmails,
    redactPhones,
    maskDigits
};
