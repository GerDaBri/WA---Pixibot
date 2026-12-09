// Los textos que ve el cliente no llevan emojis ni símbolos usados como ícono:
// donde hace falta, va un ícono de @fluentui/react-icons.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FORBIDDEN = /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{23E9}-\u{23FF}\u{2190}-\u{21FF}\u{2139}\u{00D7}]/u;

function withoutComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function offending(lines, label) {
    return lines
        .map((line, index) => ({ line, number: index + 1 }))
        .filter(({ line }) => FORBIDDEN.test(line))
        .map(({ line, number }) => `${label}:${number}: ${line.trim()}`);
}

function listJs(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return listJs(full);
        return entry.name.endsWith('.js') ? [full] : [];
    });
}

test('src: ningún texto fuera de comentarios y console lleva emojis ni símbolos de ícono', () => {
    const found = [];
    for (const file of listJs(path.join(ROOT, 'src'))) {
        const lines = withoutComments(fs.readFileSync(file, 'utf8'))
            .split(/\r?\n/)
            .map(line => (/\bconsole\.\w+\(/.test(line) ? '' : line));
        found.push(...offending(lines, path.relative(ROOT, file)));
    }
    assert.deepEqual(found, []);
});

test('bot: las líneas del Registro de Actividad y los avisos a supervisores no llevan emojis', () => {
    const file = path.join(ROOT, 'bot', 'whatsapp-logic.js');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
        .map(line => (/logCallback\(|startMessage =|finalMessage =/.test(line) ? line : ''));
    assert.ok(lines.some(Boolean));
    assert.deepEqual(offending(lines, 'bot/whatsapp-logic.js'), []);
});

test('main: los textos que main.js muestra o devuelve a la pantalla no llevan emojis', () => {
    const file = path.join(ROOT, 'electron', 'main.js');
    const visible = /\b(message|error|title|name|buttons):\s|update-closing-status|logToPanel\(/;
    const lines = withoutComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/)
        .map(line => (visible.test(line) && !/\b(logApp|logger\.\w+|console\.\w+)\(/.test(line) ? line : ''));
    assert.ok(lines.some(Boolean));
    assert.deepEqual(offending(lines, 'electron/main.js'), []);
});

test('main: el panel recibe solo lo que pasa por logToPanel', () => {
    const source = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
    const sends = source.split(/\r?\n/).filter(line => line.includes("send('log-message'"));
    assert.equal(sends.length, 1, 'un solo lugar manda al panel');
    const panelFn = source.slice(source.indexOf('function logToPanel('));
    assert.ok(panelFn.slice(0, panelFn.indexOf('\n    }')).includes("send('log-message'"));
    assert.ok(!/startSending\([^)]*logApp/.test(source) && !/restartSendingFromState\([^)]*logApp/.test(source));
});
