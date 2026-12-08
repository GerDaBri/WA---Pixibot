/**
 * Cifras que muestra la pantalla de envío, decididas en un solo lugar.
 *
 * Enviados y fallidos son lo que tiene dato. «Sin detalle» son contactos que una
 * versión anterior de la app procesó sin contar el resultado: no se muestran como
 * enviados ni como fallidos, y la tasa de éxito se calcula sin ellos.
 */

function nonNegative(value) {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function percentOf(part, total) {
    return total > 0 ? Math.min(100, (part / total) * 100) : 0;
}

/** Tasa de éxito sobre lo que tiene dato, con un decimal. Con fallos nunca llega a 100. */
function successRate(sent, failed) {
    const withData = sent + failed;
    if (withData <= 0) return null;
    if (failed === 0) return 100;
    return Math.min(99.9, Math.round((sent / withData) * 1000) / 10);
}

function campaignFigures(campaign) {
    const source = campaign && typeof campaign === 'object' ? campaign : {};
    const total = nonNegative(source.total);
    const processed = nonNegative(source.config?.currentIndex ?? source.currentIndex);
    const sent = nonNegative(source.sent);
    const failed = nonNegative(source.failedCount) + nonNegative(source.skippedCount);
    const untracked = nonNegative(source.untrackedCount);
    const sentWidth = percentOf(sent, total);
    const failedWidth = Math.min(100 - sentWidth, percentOf(failed, total));
    const untrackedWidth = Math.min(100 - sentWidth - failedWidth, percentOf(untracked, total));
    let banner = null;
    if (source.status === 'finished') {
        banner = failed === 0 && untracked === 0 ? 'success' : 'mixed';
    }
    return {
        total,
        processed,
        sent,
        failed,
        untracked,
        remaining: Math.max(0, total - processed),
        progressPercent: total > 0 ? Math.round((processed / total) * 100) : 0,
        sentWidth,
        failedWidth,
        untrackedWidth,
        successRate: successRate(sent, failed),
        banner
    };
}

module.exports = { campaignFigures, successRate };
