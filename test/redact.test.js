const test = require('node:test');
const assert = require('node:assert/strict');

const { redactSensitive, maskDigits, TOKEN_PLACEHOLDER, USER_PLACEHOLDER } = require('../bot/utils/redact');

// ----------------------------------------------------------------------------
// Verificador propio (no usa el módulo): corridas de dígitos de cualquier sistema
// de numeración, contando como parte de la corrida espacios, guiones, . ( ) / +.
// Las fechas ISO y los ids de campaña no cuentan: se dejan a la vista a propósito.
// ----------------------------------------------------------------------------

const SEPARATOR = /[\s\p{Pd}.()/+]/u;
const DIGIT = /\p{Nd}/u;
const ALLOWED_LONG = /(?:19|20)\d\d-[01]\d-[0-3]\d(?:[T ][0-2]\d:[0-5]\d(?::[0-5]\d(?:[.,]\d{1,9})?)?(?:Z|[+-][0-2]\d:?[0-5]\d)?)?|campaign-\d{10,14}/gu;

function longDigitRuns(text, min = 8) {
    const clean = text.normalize('NFKC').replace(ALLOWED_LONG, ' ');
    const runs = [];
    let digits = '';
    let pending = '';
    for (const ch of clean) {
        if (DIGIT.test(ch)) {
            digits += ch;
            pending = '';
        } else if (SEPARATOR.test(ch) && digits) {
            pending += ch;
        } else {
            if (digits.length >= min) runs.push(digits);
            digits = '';
            pending = '';
        }
    }
    if (digits.length >= min) runs.push(digits);
    return runs;
}

function asciiDigits(text) {
    return Array.from(text.normalize('NFKC')).map(ch => {
        const code = ch.codePointAt(0);
        if (code >= 0x30 && code <= 0x39) return ch;
        if (code >= 0x660 && code <= 0x669) return String(code - 0x660);
        if (code >= 0x6f0 && code <= 0x6f9) return String(code - 0x6f0);
        if (code >= 0x966 && code <= 0x96f) return String(code - 0x966);
        return '';
    }).join('');
}

function assertNoPhone(out, phone, label) {
    const runs = longDigitRuns(out);
    assert.deepEqual(runs, [], `${label}: quedó una corrida de ${runs[0] && runs[0].length} dígitos en «${out}»`);
    assert.ok(!asciiDigits(out).includes(phone), `${label}: quedan todos los dígitos en «${out}»`);
}

// ----------------------------------------------------------------------------
// Teléfonos: cada número en todas sus formas
// ----------------------------------------------------------------------------

const PHONES = ['99998888', '5049999888', '50499998888', '1305555012', '13055550123', '5215512345678', '123456789012345', '1234567890123456'];

function groupings(digits) {
    const n = digits.length;
    const plans = [[n], [Math.ceil(n / 2), Math.floor(n / 2)], [3, ...splitEven(n - 3, 4)], [...splitEven(n - 4, 2), 4], [2, 2, ...splitEven(n - 4, 4)], splitEven(n, 2), splitEven(n, 3), splitEven(n, 1)];
    return plans.map(plan => {
        const parts = [];
        let at = 0;
        for (const size of plan) {
            if (size <= 0 || at >= n) continue;
            parts.push(digits.slice(at, at + size));
            at += size;
        }
        if (at < n) parts.push(digits.slice(at));
        return parts;
    });
}

function splitEven(total, size) {
    const out = [];
    for (let left = total; left > 0; left -= size) out.push(Math.min(size, left));
    return out;
}

const SEPARATORS = [' ', '-', '.', '/', '  ', ' - ', '\u00a0', '\u2009', '\u2013', '\u2011', '%20', ',', '_', String.fromCodePoint(0x200b)];

const DIGIT_SETS = {
    ascii: (d) => d,
    anchoCompleto: (d) => Array.from(d).map(c => String.fromCharCode(0xff10 + Number(c))).join(''),
    arabigo: (d) => Array.from(d).map(c => String.fromCharCode(0x660 + Number(c))).join(''),
    devanagari: (d) => Array.from(d).map(c => String.fromCharCode(0x966 + Number(c))).join('')
};

const WRAPPERS = [
    ['suelto', (p) => `Mensaje a contacto ${p} enviado`],
    ['con +', (p) => `Enviando a +${p}`],
    ['con + y paréntesis', (p) => `tel +(${p})`],
    ['al principio', (p) => `${p} rechazado`],
    ['al final', (p) => `rechazado ${p}`],
    ['pegado a texto', (p) => `numero=${p};`],
    ['JID', (p) => `jid ${p}@s.whatsapp.net`],
    ['JID c.us', (p) => `jid ${p}@c.us`],
    ['JID lid', (p) => `jid ${p}@lid`],
    ['JID con dispositivo', (p) => `jid ${p}:12@s.whatsapp.net`],
    ['JSON texto', (p) => `{"numero":"${p}","nombre":"Ana"}`],
    ['JSON escapado', (p) => `{\\"numero\\":\\"${p}\\"}`],
    ['con fecha delante', (p) => `2026-12-08 10:00:00 ${p}`],
    ['con fecha ISO delante', (p) => `2026-12-08T10:00:00.000Z ${p}`],
    ['entre corchetes', (p) => `[${p}]`]
];

test('clase: ningún teléfono queda completo, en ningún formato, separador, sistema de dígitos ni contexto', () => {
    let checked = 0;
    for (const phone of PHONES) {
        for (const parts of groupings(phone)) {
            for (const separator of SEPARATORS) {
                for (const [setName, toSet] of Object.entries(DIGIT_SETS)) {
                    const written = parts.map(toSet).join(separator);
                    const forms = [written, `(${toSet(parts[0])}) ${parts.slice(1).map(toSet).join(separator)}`];
                    for (const form of forms) {
                        for (const [wrapName, wrap] of WRAPPERS) {
                            const text = wrap(form);
                            assert.ok(asciiDigits(text.replace(/%20/g, ' ')).includes(phone), `la entrada no trae el número: ${text}`);
                            assertNoPhone(redactSensitive(text), phone, `${phone} ${setName} «${separator}» ${wrapName}`);
                            checked++;
                        }
                    }
                }
            }
        }
    }
    assert.ok(checked > 20000, `se revisaron ${checked} formas`);
});

test('clase: los casos que se escapaban antes quedan tapados', () => {
    const cases = [
        '99-88-7766', '50 499 99 88 88', '504 99 99 88 88', '(504) 9999.8888', '504.9999.8888',
        '+1 (305) 555 01 23', '1234567890123456@lid', '5 0 4 9 9 9 9 8 8 8 8',
        '\uff15\uff10\uff14\uff19\uff19\uff19\uff19\uff18\uff18\uff18\uff18', '504%209999%208888', '%2B50499998888'
    ];
    for (const text of cases) {
        assert.notDeepEqual(longDigitRuns(decodeURIComponent(`a ${text} b`)), [], `el verificador no ve ${text}`);
        assert.deepEqual(longDigitRuns(redactSensitive(`a ${text} b`)), [], text);
    }
});

test('teléfono: deja los 3 primeros y los 2 últimos dígitos', () => {
    assert.equal(redactSensitive('a 5049999886 b'), 'a 504*****86 b');
    assert.equal(redactSensitive('+50499998886'), '+504******86');
    assert.equal(redactSensitive('50499998886@s.whatsapp.net'), '504******86@s.whatsapp.net');
    assert.equal(redactSensitive('504 9999-8886'), '504******86');
    assert.equal(maskDigits('99998888'), '999***88');
    assert.equal(maskDigits('123456789012345'), '123**********45');
});

test('teléfono: menos de 8 dígitos no se toca', () => {
    for (const text of ['índice 1234567', '9999-888', 'sent 2962, failed 38', '4:32 | Enviados: 2298']) {
        assert.equal(redactSensitive(text), text);
    }
});

// ----------------------------------------------------------------------------
// Emails: todas las formas
// ----------------------------------------------------------------------------

const LOCALS = ['ventas', 'ap.alvarez', 'gerardo+pruebas', '50499998888', 'juan_perez-1'];
const DOMAINS = ['teknopro.hn', 'gmail.com', 'empresa.com.hn', 'local.test', 'sub-dominio.ejemplo.org'];
const AT_FORMS = [['@', '@'], ['%40', '%40'], ['ancho completo', '\uff20']];
const EMAIL_CONTEXTS = [(e) => `usuario ${e} ingresó`, (e) => `{"email":"${e}"}`, (e) => `<${e}>`, (e) => `${e}.`, (e) => `login:${e},ok`];

test('clase: ningún email queda completo, se escriba como se escriba', () => {
    for (const local of LOCALS) {
        for (const domain of DOMAINS) {
            for (const [atName, at] of AT_FORMS) {
                for (const context of EMAIL_CONTEXTS) {
                    const out = redactSensitive(context(`${local}${at}${domain}`));
                    assert.ok(!out.includes(local), `${atName}: quedó «${local}» en «${out}»`);
                    assert.ok(out.includes(`${local[0]}***@${domain}`), `${atName}: esperaba ${local[0]}***@${domain} en «${out}»`);
                    assert.deepEqual(longDigitRuns(out), []);
                }
            }
        }
    }
});

test('email: un JID de WhatsApp no se trata como email', () => {
    assert.equal(redactSensitive('50499998888@s.whatsapp.net'), '504******88@s.whatsapp.net');
});

// ----------------------------------------------------------------------------
// Carpeta de usuario de Windows
// ----------------------------------------------------------------------------

test('clase: la carpeta de usuario no queda a la vista en ninguna forma de ruta', () => {
    const names = ['gbfe', 'Juan Perez', 'maría.lópez'];
    const forms = [
        (n) => `C:\\Users\\${n}\\AppData\\Roaming\\pixibot\\logs`,
        (n) => `C:\\\\Users\\\\${n}\\\\AppData`,
        (n) => `C:/Users/${n}/AppData/Roaming`,
        (n) => `c:\\users\\${n}`,
        (n) => `"C:\\Users\\${n}"`,
        (n) => `D:\\Documents and Settings\\${n}\\Desktop`,
        (n) => `/home/${n}/.config`
    ];
    for (const name of names) {
        for (const form of forms) {
            const out = redactSensitive(`ruta ${form(name)} fin`);
            assert.ok(!out.includes(name.normalize('NFKC')), `quedó «${name}» en «${out}»`);
            assert.ok(out.includes(USER_PLACEHOLDER), out);
        }
    }
});

// ----------------------------------------------------------------------------
// Tokens
// ----------------------------------------------------------------------------

function fakeJwt(payload, signature = 'firma-de-prueba') {
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(payload)}.${Buffer.from(signature).toString('base64url')}`;
}

const SAMPLE_JWT = fakeJwt({ user_id: 1, device_unique_id: 'a1b2' });
const UNSIGNED_JWT = `${fakeJwt({ user: 1 }).split('.').slice(0, 2).join('.')}.`;

test('clase: ningún token queda a la vista', () => {
    const contexts = [
        `token ${SAMPLE_JWT} fin`, `Authorization: Bearer ${SAMPLE_JWT}`, `{"token":"${SAMPLE_JWT}","valid":true}`,
        UNSIGNED_JWT, `token=${SAMPLE_JWT}&x=1`, `token%3D${SAMPLE_JWT}`
    ];
    for (const text of contexts) {
        const out = redactSensitive(text);
        assert.ok(!out.includes('eyJ'), `quedó el token: ${out}`);
        assert.ok(out.includes(TOKEN_PLACEHOLDER));
    }
});

// ----------------------------------------------------------------------------
// Lo que no es dato personal no se toca
// ----------------------------------------------------------------------------

test('un texto sin datos personales vuelve igual', () => {
    const lines = [
        '2026-12-08T21:18:00.123Z [INFO]: Campaign Finished: sent 2962, failed 38, skipped 0',
        '2026-12-08 21:18:00 [WARN]: Throttle: Adding 1500ms extra delay (level 2)',
        '2026-12-08T21:18:00.123+02:00 resume campaign-1796770689826 (index 128)',
        '[2316] - PAUSA AUTOMÁTICA: 4:32 | Enviados: 2298',
        'Node.js version: 22.20.0 · Electron 37.10.3 · Baileys 6.7.24',
        'Conectando a 127.0.0.1 puerto 8790',
        '{"status":"paused","restriction":{"since":"2026-12-07T19:03:00.000Z","rejections":3}}',
        'Texto con tildes, ñ y comillas «así» — sin números de teléfono.'
    ];
    for (const line of lines) {
        assert.equal(redactSensitive(line), line);
    }
});

test('texto vacío o que no es texto devuelve vacío', () => {
    assert.equal(redactSensitive(''), '');
    assert.equal(redactSensitive(null), '');
    assert.equal(redactSensitive(undefined), '');
    assert.equal(redactSensitive(12345678), '');
});

test('tapar dos veces da lo mismo que una', () => {
    const samples = [
        `Login ok for ap.alvarez@gmail.com token ${SAMPLE_JWT} desde C:\\Users\\gbfe\\AppData`,
        'Enviando a +504 9999-8888 y 50411110000@s.whatsapp.net',
        '2026-12-08T19:03:00.000Z campaign-1796770689826 504.9999.8888'
    ];
    for (const sample of samples) {
        const once = redactSensitive(sample);
        assert.equal(redactSensitive(once), once);
    }
});

// ----------------------------------------------------------------------------
// Tiempo lineal: ninguna entrada puede trabar el proceso principal
// ----------------------------------------------------------------------------

const SIZE = 200 * 1024;
const PATHOLOGICAL = [
    ['local de email sin dominio', 'a'.repeat(SIZE) + '@'],
    ['solo arrobas', '@'.repeat(SIZE)],
    ['a@ repetido', 'a@'.repeat(SIZE / 2)],
    ['dominio largo sin TLD', 'x@' + 'a'.repeat(SIZE)],
    ['dígitos con espacios', '1 '.repeat(SIZE / 2)],
    ['un dígito y espacios', '1' + ' '.repeat(SIZE) + 'x'],
    ['guiones y dígitos sin final', '1-'.repeat(SIZE / 2) + 'x'],
    ['barras', '\\'.repeat(SIZE) + 'Users'],
    ['carpeta de usuario con nombre largo', 'C:\\Users\\' + 'a'.repeat(SIZE)],
    ['muchas carpetas de usuario', 'C:\\Users\\ab '.repeat(SIZE / 12)],
    ['eyJ repetido', 'eyJ'.repeat(SIZE / 3)],
    ['eyJ con puntos', 'eyJa.'.repeat(SIZE / 5)],
    ['porcentajes', '%'.repeat(SIZE)],
    ['%40 repetido', 'a%40'.repeat(SIZE / 4)],
    ['fechas pegadas', '2026-12-08'.repeat(SIZE / 10)],
    ['dígitos de ancho completo', '\uff11'.repeat(SIZE)]
];

test('clase: tiempo lineal con entradas patológicas de 200 KB (menos de 200 ms cada una)', () => {
    redactSensitive('calentamiento 50499998888 a@b.com');
    for (const [name, text] of PATHOLOGICAL) {
        const start = process.hrtime.bigint();
        redactSensitive(text);
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        assert.ok(ms < 200, `${name}: ${ms.toFixed(1)} ms`);
    }
});
