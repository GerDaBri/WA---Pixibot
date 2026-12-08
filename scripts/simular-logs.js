#!/usr/bin/env node
/**
 * Repite logs reales de la app contra la regla de bloqueo (bot/utils/send-errors.js)
 * y dice qué habría hecho: cuántas pausas y cuántos intentos se habrían evitado.
 *
 * Uso: node scripts/simular-logs.js <archivo.log> [<archivo.log> ...]
 *
 * Solo imprime conteos: nunca números de teléfono ni contenido de los mensajes.
 */

const fs = require('fs');
const readline = require('readline');
const {
    ERROR_CLASSES,
    ERROR_CLASS_LIST,
    classifySendError,
    createRestrictionState,
    decideAfterSendError,
    decideAfterSendSuccess
} = require('../bot/utils/send-errors');

const SUCCESS_MARK = 'Message Send: Successfully sent message to ';
const FAILURE_MARK = 'Message Send: Failed to send message to ';
const RESUME_MARK = 'Campaign Start:';
const TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/;

function emptyCounts() {
    const counts = {};
    for (const errorClass of ERROR_CLASS_LIST) counts[errorClass] = 0;
    return counts;
}

function failureReason(line) {
    const rest = line.slice(line.indexOf(FAILURE_MARK) + FAILURE_MARK.length);
    const separator = rest.indexOf(': ');
    return separator === -1 ? '' : rest.slice(separator + 2);
}

/**
 * Recorre las líneas de un log y aplica la regla. Mientras la campaña simulada
 * está pausada, cada intento real cuenta como evitado hasta la siguiente
 * reanudación del cliente (línea «Campaign Start:»).
 */
function simulateLines(lines) {
    const result = {
        sent: 0,
        failed: 0,
        failedByClass: emptyCounts(),
        pauses: 0,
        firstPauseAt: null,
        avoided: 0,
        avoidedSent: 0,
        avoidedByClass: emptyCounts(),
        resumes: 0
    };

    let state = createRestrictionState();
    let paused = false;

    for (const line of lines) {
        if (line.includes(RESUME_MARK)) {
            result.resumes++;
            paused = false;
            continue;
        }

        const isSuccess = line.includes(SUCCESS_MARK);
        const isFailure = !isSuccess && line.includes(FAILURE_MARK);
        if (!isSuccess && !isFailure) continue;

        const errorClass = isFailure ? classifySendError(new Error(failureReason(line))) : null;
        if (isSuccess) {
            result.sent++;
        } else {
            result.failed++;
            result.failedByClass[errorClass]++;
        }

        if (paused) {
            result.avoided++;
            if (isSuccess) result.avoidedSent++;
            else result.avoidedByClass[errorClass]++;
            continue;
        }

        if (isSuccess) {
            state = decideAfterSendSuccess(state).state;
            continue;
        }

        const timestamp = (line.match(TIMESTAMP_RE) || [])[1];
        const decision = decideAfterSendError(state, errorClass, timestamp || new Date(0).toISOString());
        state = decision.state;
        if (decision.pause) {
            result.pauses++;
            if (!result.firstPauseAt) result.firstPauseAt = timestamp || null;
            paused = true;
        }
    }

    result.restrictionActiveAtEnd = state.restriction !== null;
    return result;
}

async function simulateFile(filePath) {
    const lines = [];
    const input = fs.createReadStream(filePath, { encoding: 'utf8' });
    const reader = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of reader) {
        if (line.includes(SUCCESS_MARK) || line.includes(FAILURE_MARK) || line.includes(RESUME_MARK)) {
            lines.push(line);
        }
    }
    return simulateLines(lines);
}

function formatCounts(counts) {
    return ERROR_CLASS_LIST
        .filter(errorClass => counts[errorClass] > 0)
        .map(errorClass => `${errorClass} ${counts[errorClass]}`)
        .join(', ') || 'ninguno';
}

function printResult(name, r) {
    console.log(`== ${name}`);
    console.log(`  enviados: ${r.sent}`);
    console.log(`  fallidos: ${r.failed} (${formatCounts(r.failedByClass)})`);
    console.log(`  reanudaciones en el log: ${r.resumes}`);
    console.log(`  pausas que habría hecho: ${r.pauses}${r.firstPauseAt ? ` (primera: ${r.firstPauseAt})` : ''}`);
    console.log(`  intentos evitados: ${r.avoided} (rechazos ${r.avoidedByClass[ERROR_CLASSES.RESTRICTION]} de ${r.failedByClass[ERROR_CLASSES.RESTRICTION]}, otros fallos ${r.avoided - r.avoidedSent - r.avoidedByClass[ERROR_CLASSES.RESTRICTION]}, exitosos ${r.avoidedSent})`);
    console.log(`  aviso de restricción activo al final: ${r.restrictionActiveAtEnd ? 'sí' : 'no'}`);
}

async function main(files) {
    if (files.length === 0) {
        console.error('Uso: node scripts/simular-logs.js <archivo.log> [<archivo.log> ...]');
        process.exitCode = 2;
        return;
    }
    for (const file of files) {
        if (!fs.existsSync(file)) {
            console.error(`No existe: ${file}`);
            process.exitCode = 1;
            continue;
        }
        printResult(file, await simulateFile(file));
    }
}

if (require.main === module) {
    main(process.argv.slice(2));
}

module.exports = { simulateLines, simulateFile };
