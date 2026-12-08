const test = require('node:test');
const assert = require('node:assert/strict');

const { simulateLines } = require('../scripts/simular-logs');

let second = 0;
function ts() {
    second++;
    return new Date(Date.UTC(2026, 11, 7, 19, 0, second)).toISOString();
}
const ok = () => `${ts()} [INFO]: Message Send: Successfully sent message to 50400000001 in 900ms`;
const fail = (reason) => `${ts()} [ERROR]: Message Send: Failed to send message to 50400000001: ${reason}`;
const bad = () => fail('Failed to send message after 1 attempts: bad-request');
const timeout = () => fail('Failed to send message after 1 attempts: Message send timeout after 30000ms');
const resume = () => `${ts()} [INFO]: Campaign Start: Skipping notifications for resumed campaign campaign-1`;
const noise = () => `${ts()} [INFO]: Baileys Adapter: Credentials saved, disk verified: true`;

test('simulador: sin rechazos no pausa', () => {
    const r = simulateLines([ok(), timeout(), ok(), noise(), fail('SESSION_CLOSED: Connection Closed'), ok()]);
    assert.equal(r.sent, 3);
    assert.equal(r.failed, 2);
    assert.equal(r.pauses, 0);
    assert.equal(r.avoided, 0);
});

test('simulador: 3 rechazos pausan y lo que sigue hasta la reanudación queda evitado', () => {
    const lines = [
        ok(), bad(), timeout(), bad(), bad(), // pausa en el 3.er rechazo
        bad(), bad(), ok(), timeout(), // evitados: 4
        resume(),
        bad(), // aviso activo: pausa con 1
        bad(), bad(), // evitados: 2
        resume(),
        ok(), bad(), bad() // el éxito borra el aviso; 2 rechazos no pausan
    ];
    const r = simulateLines(lines);
    assert.equal(r.sent, 3);
    assert.equal(r.failed, 12);
    assert.equal(r.failedByClass.restriction, 10);
    assert.equal(r.pauses, 2);
    assert.equal(r.avoided, 6);
    assert.equal(r.avoidedSent, 1);
    assert.equal(r.avoidedByClass.restriction, 4);
    assert.equal(r.avoidedByClass.timeout, 1);
    assert.equal(r.resumes, 2);
    assert.equal(r.restrictionActiveAtEnd, false);
    assert.match(r.firstPauseAt, /^2026-12-07T19:00:/);
});

test('simulador: sin reanudación, todo lo que sigue a la pausa queda evitado', () => {
    const r = simulateLines([bad(), bad(), bad(), bad(), ok(), bad()]);
    assert.equal(r.pauses, 1);
    assert.equal(r.avoided, 3);
    assert.equal(r.restrictionActiveAtEnd, true);
});
