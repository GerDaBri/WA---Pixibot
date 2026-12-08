const test = require('node:test');
const assert = require('node:assert/strict');

const { campaignFigures } = require('../src/campaignFigures');
const { restoreCampaignCounters, createCampaignCounters } = require('../bot/utils/send-errors');

test('clase: las cifras no inventan ni ocultan, en ninguna combinación de enviados, fallidos, omitidos y sin detalle', () => {
    const values = [0, 1, 7, 200, 800];
    for (const status of ['running', 'paused', 'finished']) {
        for (const sent of values) {
            for (const failedCount of values) {
                for (const skippedCount of [0, 3]) {
                    for (const untrackedCount of values) {
                        const processed = sent + failedCount + skippedCount + untrackedCount;
                        const total = processed + 100;
                        const f = campaignFigures({ status, sent, failedCount, skippedCount, untrackedCount, total, config: { currentIndex: processed } });
                        const label = JSON.stringify({ status, sent, failedCount, skippedCount, untrackedCount });
                        assert.equal(f.sent, sent, label);
                        assert.equal(f.failed, failedCount + skippedCount, label);
                        assert.equal(f.untracked, untrackedCount, label);
                        assert.equal(f.sent + f.failed + f.untracked, processed, `${label}: cada procesado cae en un solo grupo`);
                        assert.ok(Math.abs(f.sentWidth + f.failedWidth + f.untrackedWidth - (processed / total) * 100) < 1e-9, `${label}: la barra suma lo procesado`);
                        const withData = sent + failedCount + skippedCount;
                        if (withData === 0) {
                            assert.equal(f.successRate, null, label);
                        } else if (failedCount + skippedCount === 0) {
                            assert.equal(f.successRate, 100, label);
                        } else {
                            assert.ok(f.successRate < 100, `${label}: con fallos la tasa no es 100`);
                            assert.ok(Math.abs(f.successRate - (sent / withData) * 100) <= 0.1, `${label}: la tasa es sobre lo que tiene dato`);
                        }
                        if (status !== 'finished') {
                            assert.equal(f.banner, null, label);
                        } else if (failedCount + skippedCount === 0 && untrackedCount === 0) {
                            assert.equal(f.banner, 'success', label);
                        } else {
                            assert.equal(f.banner, 'mixed', `${label}: sin detalle o con fallos no es «con éxito»`);
                        }
                    }
                }
            }
        }
    }
});

test('restaurar: un estado de la versión anterior deja la diferencia como sin detalle', () => {
    const legacy = { id: 'campaign-1700000000000', status: 'paused', sent: 800, total: 3000, config: { currentIndex: 1000 } };
    const counters = restoreCampaignCounters(legacy);
    assert.equal(counters.untrackedCount, 200);
    assert.equal(counters.failedCount, 0);
    const f = campaignFigures({ ...legacy, ...counters, status: 'finished' });
    assert.equal(f.failed, 0);
    assert.equal(f.untracked, 200);
    assert.equal(f.banner, 'mixed', 'no dice «con éxito»');
});

test('restaurar: todas las formas del estado guardado', () => {
    const cases = [
        ['versión anterior, índice en config', { sent: 800, config: { currentIndex: 1000 } }, 200],
        ['versión anterior, índice suelto', { sent: 800, currentIndex: 1000 }, 200],
        ['versión anterior, al día', { sent: 1000, config: { currentIndex: 1000 } }, 0],
        ['versión anterior, más enviados que índice', { sent: 1200, config: { currentIndex: 1000 } }, 0],
        ['versión nueva, con contadores', { sent: 800, failedCount: 150, skippedCount: 50, config: { currentIndex: 1000 } }, 0],
        ['versión nueva, sin detalle guardado', { sent: 800, failedCount: 0, untrackedCount: 200, config: { currentIndex: 1000 } }, 200],
        ['valor guardado inválido', { sent: 800, untrackedCount: -5, failedCount: 0, config: { currentIndex: 1000 } }, 0],
        ['vacío', {}, 0],
        ['no es objeto', null, 0]
    ];
    for (const [name, persisted, expected] of cases) {
        assert.equal(restoreCampaignCounters(persisted).untrackedCount, expected, name);
    }
    assert.equal(createCampaignCounters().untrackedCount, 0, 'una campaña nueva arranca sin «sin detalle»');
});
