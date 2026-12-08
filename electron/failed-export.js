/**
 * Excel de «no entregados»: las filas originales del Excel de la campaña (todas sus
 * columnas) de los contactos que no recibieron el mensaje, más la columna «Motivo».
 */

const XLSX = require('xlsx');

const REASON_HEADER = 'Motivo';
const REASON_HEADER_FALLBACK = 'Motivo del no envío';
const NUMBER_HEADER = 'numero';

/**
 * Lee el Excel igual que el lazo de envío (primera hoja, sheet_to_json sin opciones),
 * para que el índice de cada no entregado apunte a la misma fila.
 * @returns {{ rows: object[], headers: string[] } | null}
 */
function readOriginalRows(excelPath) {
    if (typeof excelPath !== 'string' || excelPath.length === 0) return null;
    let workbook;
    try {
        workbook = XLSX.readFile(excelPath);
    } catch (error) {
        return null;
    }
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) return null;
    const rows = XLSX.utils.sheet_to_json(sheet);
    const headerRow = XLSX.utils.sheet_to_json(sheet, { header: 1 })[0] || [];
    const headers = headerRow.filter(value => value !== undefined && value !== null && String(value).length > 0).map(String);
    for (const row of rows) {
        for (const key of Object.keys(row)) {
            if (!headers.includes(key)) headers.push(key);
        }
    }
    return { rows, headers };
}

/** Un contacto por índice; si falló dos veces (campaña retomada desde antes), queda el último motivo. */
function uniqueByIndex(failedContacts) {
    const byIndex = new Map();
    for (const entry of Array.isArray(failedContacts) ? failedContacts : []) {
        if (entry && Number.isInteger(entry.index) && typeof entry.motivo === 'string') {
            byIndex.set(entry.index, entry);
        }
    }
    return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function countReasons(entries) {
    const counts = new Map();
    for (const entry of entries) counts.set(entry.motivo, (counts.get(entry.motivo) || 0) + 1);
    return [...counts.entries()]
        .map(([motivo, count]) => ({ motivo, count }))
        .sort((a, b) => b.count - a.count);
}

/**
 * @param {object} options
 * @param {{rows: object[], headers: string[]}|null} options.original - de readOriginalRows
 * @param {Array<{index:number, numero:string, motivo:string}>} options.failedContacts
 * @param {number} options.total - contactos de la campaña
 * @returns {{ workbook: object, count: number, reasons: Array<{motivo:string,count:number}>, fullColumns: boolean }}
 */
function buildFailedWorkbook({ original, failedContacts, total }) {
    const entries = uniqueByIndex(failedContacts);
    // Si el Excel ya no tiene las mismas filas que la campaña, el índice no es confiable.
    const fullColumns = !!original && original.rows.length > 0 && original.rows.length === total;

    let headers;
    let rows;
    if (fullColumns) {
        const taken = new Set(original.headers.map(h => h.toLowerCase()));
        const reasonHeader = taken.has(REASON_HEADER.toLowerCase()) ? REASON_HEADER_FALLBACK : REASON_HEADER;
        headers = [...original.headers, reasonHeader];
        rows = entries.map(entry => {
            const source = original.rows[entry.index] || { [NUMBER_HEADER]: entry.numero };
            return { ...source, [reasonHeader]: entry.motivo };
        });
    } else {
        headers = [NUMBER_HEADER, REASON_HEADER];
        rows = entries.map(entry => ({ [NUMBER_HEADER]: entry.numero, [REASON_HEADER]: entry.motivo }));
    }

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows, { header: headers }), 'No entregados');
    return { workbook, count: rows.length, reasons: countReasons(entries), fullColumns };
}

function workbookToBuffer(workbook) {
    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

/** «Promo Diciembre» → «no-entregados-promo-diciembre.xlsx». */
function defaultExportFileName(campaignName) {
    const slug = String(campaignName || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
    return `no-entregados-${slug || 'campana'}.xlsx`;
}

module.exports = {
    REASON_HEADER,
    REASON_HEADER_FALLBACK,
    readOriginalRows,
    buildFailedWorkbook,
    workbookToBuffer,
    defaultExportFileName
};
