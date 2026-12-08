const test = require('node:test');
const assert = require('node:assert/strict');

const { redactSensitive, maskDigits, TOKEN_PLACEHOLDER } = require('../electron/redact');

// Cualquier corrida de 8 dígitos o más que quede a la vista es un número sin tapar.
const LONG_DIGIT_RUN = /\d{8,}/;

function digitsOf(text) {
    return text.replace(/\D/g, '');
}

// ----------------------------------------------------------------------------
// Teléfonos: todas las formas en que un número llega al registro
// ----------------------------------------------------------------------------

const PHONE_CASES = [
    // [descripción, texto, número completo que no puede quedar]
    ['8 dígitos locales', 'Mensaje a contacto 99998888 enviado', '99998888'],
    ['11 dígitos con código de país', 'Mensaje a contacto 50499998888 enviado', '50499998888'],
    ['15 dígitos', 'numero 123456789012345 fin', '123456789012345'],
    ['con +', 'Enviando a +50499998888', '50499998888'],
    ['JID s.whatsapp.net', 'jid 50499998888@s.whatsapp.net ok', '50499998888'],
    ['JID c.us', 'jid 50499998888@c.us ok', '50499998888'],
    ['JID con dispositivo', 'jid 50499998888:12@s.whatsapp.net', '50499998888'],
    ['en JSON como texto', '{"numero":"50499998888","nombre":"Ana"}', '50499998888'],
    ['en JSON como número', '{"numero":50499998888}', '50499998888'],
    ['lista de supervisores', '"supervisorNumbers":["5049999999","50488887777"]', '5049999999'],
    ['con guion', 'Mensaje a contacto 9999-8888 enviado', '99998888'],
    ['con espacios y código', 'contacto +504 9999 8888 enviado', '50499998888'],
    ['con paréntesis', 'tel (504) 9999-8888', '50499998888'],
    ['pegado a un texto', 'numero=50499998888;', '50499998888'],
    ['al principio de la línea', '50499998888 rechazado', '50499998888'],
    ['al final de la línea', 'rechazado 50499998888', '50499998888']
];

for (const [name, text, phone] of PHONE_CASES) {
    test(`teléfono tapado: ${name}`, () => {
        const out = redactSensitive(text);
        assert.ok(!out.includes(phone), `quedó el número completo: ${out}`);
        assert.ok(!digitsOf(out).includes(digitsOf(phone)), `quedan todos los dígitos: ${out}`);
        assert.doesNotMatch(out, LONG_DIGIT_RUN, `quedó una corrida larga de dígitos: ${out}`);
        assert.match(out, /\*/, `no se tapó nada: ${out}`);
    });
}

test('teléfono: deja los 3 primeros y los 2 últimos dígitos', () => {
    assert.equal(redactSensitive('a 5049999886 b'), 'a 504*****86 b');
    assert.equal(redactSensitive('+50499998886'), '+504******86');
    assert.equal(redactSensitive('50499998886@s.whatsapp.net'), '504******86@s.whatsapp.net');
    assert.equal(redactSensitive('50499998886@c.us'), '504******86@c.us');
    assert.equal(maskDigits('99998888'), '999***88');
    assert.equal(maskDigits('123456789012345'), '123**********45');
});

test('teléfono: el largo tapado coincide con el original', () => {
    for (let length = 8; length <= 15; length++) {
        const phone = '9'.repeat(length);
        const out = redactSensitive(`x ${phone} y`);
        assert.equal(out.length, `x ${phone} y`.length, `largo ${length}`);
    }
});

test('teléfono: varios números en la misma línea se tapan todos', () => {
    const out = redactSensitive('de 50411112222 a 50433334444 y 9999-8888 2026-12-08');
    assert.doesNotMatch(out, LONG_DIGIT_RUN);
    assert.ok(!out.includes('9999-8888'));
});

// ----------------------------------------------------------------------------
// Emails
// ----------------------------------------------------------------------------

const EMAIL_CASES = [
    ['simple', 'usuario ventas@teknopro.hn ingresó', 'v***@teknopro.hn'],
    ['con puntos', 'login ap.alvarez@gmail.com', 'a***@gmail.com'],
    ['con +', 'cuenta gerardo+pruebas@empresa.com.hn', 'g***@empresa.com.hn'],
    ['con dígitos', 'cuenta 50499998888@gmail.com', '5***@gmail.com'],
    ['en JSON', '{"email":"cliente@local.test"}', 'c***@local.test']
];

for (const [name, text, expected] of EMAIL_CASES) {
    test(`email tapado: ${name}`, () => {
        const out = redactSensitive(text);
        assert.ok(out.includes(expected), `esperaba ${expected} en: ${out}`);
        assert.doesNotMatch(out, LONG_DIGIT_RUN);
    });
}

test('email: un JID de WhatsApp no se trata como email', () => {
    const out = redactSensitive('50499998888@s.whatsapp.net');
    assert.equal(out, '504******88@s.whatsapp.net');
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

const TOKEN_CASES = [
    ['suelto', `token ${SAMPLE_JWT} fin`],
    ['en Authorization', `Authorization: Bearer ${SAMPLE_JWT}`],
    ['en JSON', `{"token":"${SAMPLE_JWT}","valid":true}`],
    ['sin firma', UNSIGNED_JWT]
];

for (const [name, text] of TOKEN_CASES) {
    test(`token tapado: ${name}`, () => {
        const out = redactSensitive(text);
        assert.ok(!out.includes('eyJ'), `quedó el token: ${out}`);
        assert.ok(out.includes(TOKEN_PLACEHOLDER));
    });
}

// ----------------------------------------------------------------------------
// Lo que no es dato personal no se toca
// ----------------------------------------------------------------------------

test('un texto sin datos personales vuelve igual', () => {
    const lines = [
        '2026-12-08T21:18:00.123Z [INFO]: Campaign Finished: sent 2962, failed 38, skipped 0',
        '2026-12-08 21:18:00 [WARN]: Throttle: Adding 1500ms extra delay (level 2)',
        '[2316] - PAUSA AUTOMÁTICA: 4:32 | Enviados: 2298',
        'Node.js version: 22.20.0 · Electron 37.10.3 · Baileys 6.7.24',
        'Conectando a 192.168.0.1 puerto 8790',
        'Fecha 08/12/2026 a las 19:03:45, índice 1234567',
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

test('un registro mezclado no conserva ningún número completo ni email', () => {
    const log = [
        `2026-12-08T19:03:00.000Z [INFO]: Login ok for ap.alvarez@gmail.com token ${SAMPLE_JWT}`,
        '2026-12-08T19:03:01.000Z [INFO]: Message Send: Attempting to send message to 50499998888 (index 12)',
        '2026-12-08T19:03:02.000Z [ERROR]: Message Send: Failed to send message to 50488887777@s.whatsapp.net: bad-request',
        '2026-12-08T19:03:03.000Z [INFO]: whatsapp-logic: DEBUG - Contacto actual (index 13): {"numero":"9999-8888","nombre":"Luis"}',
        '2026-12-08T19:03:04.000Z [INFO]: Supervisores: +504 3333 2222, 50411110000'
    ].join('\n');
    const out = redactSensitive(log);
    assert.doesNotMatch(out, LONG_DIGIT_RUN);
    assert.doesNotMatch(out, /[A-Za-z0-9._%+-]{2,}@(?!s\.whatsapp\.net)[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    assert.ok(!out.includes('eyJ'));
    for (const phone of ['50499998888', '50488887777', '9999-8888', '3333 2222', '50411110000']) {
        assert.ok(!out.includes(phone), phone);
    }
    // Las fechas de cada línea siguen legibles.
    assert.equal((out.match(/2026-12-08T19:03:0\d\.000Z/g) || []).length, 5);
});
