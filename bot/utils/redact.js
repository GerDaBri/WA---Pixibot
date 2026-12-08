/**
 * Tapado de datos personales en el texto de un registro. Módulo puro: no toca
 * disco ni estado. Se usa dos veces: al escribir app.log y, como red, al armar
 * el diagnóstico que sale del equipo del cliente.
 *
 * La regla de teléfonos no busca formatos: toda corrida de dígitos que, contando
 * separadores, suma 8 dígitos o más se tapa. Así no depende de cómo se escribió.
 *
 * Todo recorre el texto en tiempo lineal: una línea enorme no puede trabar el
 * proceso principal.
 */

const TOKEN_PLACEHOLDER = '[token]';
const USER_PLACEHOLDER = '<usuario>';
const MIN_PHONE_DIGITS = 8;

// %XX imprimible («juan%40gmail.com», «%2B504...») se decodifica antes de buscar.
const PERCENT_ESCAPE = /%([0-9A-Fa-f]{2})/g;

// Carpeta de usuario en una ruta: «C:\Users\juan», «C:\\Users\\juan» (JSON),
// «C:/Users/juan», «/home/juan». Un nombre con espacios solo cuenta si sigue la ruta.
const USER_FOLDER = /((?:[A-Za-z]:)?[\\/]{1,4}(?:Users|Documents and Settings|home)[\\/]{1,4})([^\\/\s"'<>|:*?]+(?: [^\\/\s"'<>|:*?]+)*(?=[\\/])|[^\\/\s"'<>|:*?]+)/gi;

// Palabras que pueden contener un token: el token empieza en «eyJ» y tiene dos puntos.
const TOKEN_WORD = /[A-Za-z0-9_.-]+/g;

const EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const EMAIL_DOMAIN_CHAR = /[A-Za-z0-9.-]/;
const EMAIL_DOMAIN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
// Los dominios de WhatsApp no son emails: «504...@s.whatsapp.net» es un JID y su
// número lo tapa la regla de dígitos.
const WHATSAPP_DOMAINS = new Set(['s.whatsapp.net', 'c.us', 'g.us', 'lid', 'broadcast', 'newsletter']);

// Corrida de dígitos con separadores entre medio: espacio (cualquiera), tab, . , _ ( ) / +,
// cualquier guion y los caracteres de formato invisibles. Empieza y termina en dígito.
const DIGIT_RUN = /\p{Nd}(?:[\p{Nd}\p{Zs}\p{Pd}\p{Cf}\t.,_()/+]*\p{Nd})?/gu;
const DIGIT = /\p{Nd}/gu;

// Lo que tiene muchos dígitos y no es dato personal: fechas ISO con su hora y los
// ids de campaña (son la hora de creación). Quedan legibles para soporte.
const PROTECTED = /(?<!\p{Nd})(?:(?:19|20)\d\d-[01]\d-[0-3]\d(?:[T ][0-2]\d:[0-5]\d(?::[0-5]\d(?:[.,]\d{1,9})?)?(?:Z|[+-][0-2]\d:?[0-5]\d)?)?|campaign-\d{10,14})(?!\p{Nd})/gu;

function maskDigits(digits) {
    const hidden = Math.max(1, digits.length - 5);
    return digits.slice(0, 3) + '*'.repeat(hidden) + digits.slice(3 + hidden);
}

function normalizeText(text) {
    return text.normalize('NFKC').replace(PERCENT_ESCAPE, (match, hex) => {
        const code = parseInt(hex, 16);
        return code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : match;
    });
}

function redactUserFolders(text) {
    return text.replace(USER_FOLDER, (match, prefix) => prefix + USER_PLACEHOLDER);
}

function redactTokens(text) {
    return text.replace(TOKEN_WORD, (word) => {
        const start = word.indexOf('eyJ');
        if (start === -1) return word;
        const parts = word.slice(start).split('.');
        if (parts.length < 3 || parts[0].length < 4 || parts[1].length === 0) return word;
        return word.slice(0, start) + TOKEN_PLACEHOLDER;
    });
}

function redactEmails(text) {
    let out = '';
    let copied = 0;
    let searchFrom = 0;
    while (true) {
        const at = text.indexOf('@', searchFrom);
        if (at === -1) break;
        let localStart = at;
        while (localStart > copied && EMAIL_LOCAL_CHAR.test(text[localStart - 1])) localStart--;
        let domainEnd = at + 1;
        while (domainEnd < text.length && EMAIL_DOMAIN_CHAR.test(text[domainEnd])) domainEnd++;
        let domain = text.slice(at + 1, domainEnd);
        while (domain.endsWith('.')) domain = domain.slice(0, -1);
        const isEmail = localStart < at
            && !WHATSAPP_DOMAINS.has(domain.toLowerCase())
            && EMAIL_DOMAIN.test(domain);
        if (isEmail) {
            out += text.slice(copied, localStart) + text[localStart] + '***@' + domain;
            copied = at + 1 + domain.length;
        }
        searchFrom = Math.max(domainEnd, at + 1);
    }
    return out + text.slice(copied);
}

function maskDigitRuns(segment) {
    return segment.replace(DIGIT_RUN, (run) => {
        const digits = run.match(DIGIT) || [];
        if (digits.length < MIN_PHONE_DIGITS) return run;
        return maskDigits(digits.join(''));
    });
}

function redactPhones(text) {
    let out = '';
    let last = 0;
    for (const match of text.matchAll(PROTECTED)) {
        out += maskDigitRuns(text.slice(last, match.index)) + match[0];
        last = match.index + match[0].length;
    }
    return out + maskDigitRuns(text.slice(last));
}

/**
 * Devuelve el texto con teléfonos, JIDs, emails, tokens y la carpeta de usuario
 * tapados. Decodifica un solo nivel de escapes %XX: lo doblemente escapado se
 * termina de tapar al volver a aplicarlo, como hace el diagnóstico sobre el log.
 * @param {string} text
 * @returns {string}
 */
function redactSensitive(text) {
    if (typeof text !== 'string' || text.length === 0) return '';
    return redactPhones(redactEmails(redactTokens(redactUserFolders(normalizeText(text)))));
}

module.exports = {
    TOKEN_PLACEHOLDER,
    USER_PLACEHOLDER,
    MIN_PHONE_DIGITS,
    redactSensitive,
    redactTokens,
    redactEmails,
    redactPhones,
    redactUserFolders,
    normalizeText,
    maskDigits
};
