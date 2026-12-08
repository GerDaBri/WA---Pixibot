const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');

const {
    REASON_HEADER,
    REASON_HEADER_FALLBACK,
    readOriginalRows,
    buildFailedWorkbook,
    workbookToBuffer,
    defaultExportFileName
} = require('../electron/failed-export');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixibot-export-'));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function writeExcel(rows, name = `c-${Math.random().toString(36).slice(2)}.xlsx`) {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Datos Limpios');
    const excelPath = path.join(tmpDir, name);
    XLSX.writeFile(workbook, excelPath);
    return excelPath;
}

function readBack(workbook) {
    const parsed = XLSX.read(workbookToBuffer(workbook), { type: 'buffer' });
    const sheet = parsed.Sheets[parsed.SheetNames[0]];
    return {
        header: XLSX.utils.sheet_to_json(sheet, { header: 1 })[0],
        rows: XLSX.utils.sheet_to_json(sheet, { defval: '' })
    };
}

const ORIGINAL = [
    { item: 1, numero: 50411110001, nombre: 'Ana', apellido: 'Pérez', ciudad: 'Tegucigalpa' },
    { item: 2, numero: 50411110002, nombre: 'Luis', apellido: 'Gómez', ciudad: 'San Pedro Sula' },
    { item: 3, numero: 50411110003, nombre: 'María', apellido: 'López', ciudad: 'La Ceiba' },
    { item: 4, numero: 50411110004, nombre: 'José', apellido: 'Díaz', ciudad: 'Choluteca' }
];

test('exportar: filas originales con todas sus columnas más «Motivo», una por no entregado', () => {
    const excelPath = writeExcel(ORIGINAL);
    const failedContacts = [
        { index: 1, numero: '50411110002', motivo: 'WhatsApp rechazó el mensaje' },
        { index: 3, numero: '50411110004', motivo: 'Tiempo de espera agotado' },
        { index: 2, numero: '50411110003', motivo: 'WhatsApp rechazó el mensaje' }
    ];
    const result = buildFailedWorkbook({ original: readOriginalRows(excelPath), failedContacts, total: ORIGINAL.length });
    assert.equal(result.fullColumns, true);
    assert.equal(result.count, 3);
    assert.deepEqual(result.reasons, [
        { motivo: 'WhatsApp rechazó el mensaje', count: 2 },
        { motivo: 'Tiempo de espera agotado', count: 1 }
    ]);

    const { header, rows } = readBack(result.workbook);
    assert.deepEqual(header, ['item', 'numero', 'nombre', 'apellido', 'ciudad', REASON_HEADER]);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(r => r.nombre), ['Luis', 'María', 'José'], 'en el orden del Excel');
    assert.deepEqual(rows[0], { ...ORIGINAL[1], [REASON_HEADER]: 'WhatsApp rechazó el mensaje' });
    assert.equal(typeof rows[0].numero, 'number', 'el número conserva su tipo');
});

test('exportar: una fila con celdas vacías conserva su lugar y sus columnas', () => {
    const rows = [
        { numero: 50411110001, nombre: 'Ana', empresa: 'Teknopro' },
        { numero: 50411110002, nombre: 'Luis' },
        { numero: 50411110003, nombre: 'María', empresa: 'Farmacia Sol' }
    ];
    const excelPath = writeExcel(rows);
    const result = buildFailedWorkbook({
        original: readOriginalRows(excelPath),
        failedContacts: [{ index: 2, numero: '50411110003', motivo: 'Otro error' }],
        total: 3
    });
    const back = readBack(result.workbook);
    assert.deepEqual(back.header, ['numero', 'nombre', 'empresa', REASON_HEADER]);
    assert.equal(back.rows[0].empresa, 'Farmacia Sol');
});

test('exportar: si el Excel ya tenía «Motivo», la columna nueva no lo pisa', () => {
    const excelPath = writeExcel([{ numero: 1, Motivo: 'cliente pidió info' }, { numero: 2, Motivo: '' }]);
    const result = buildFailedWorkbook({
        original: readOriginalRows(excelPath),
        failedContacts: [{ index: 0, numero: '1', motivo: 'Número inválido o vacío' }],
        total: 2
    });
    const back = readBack(result.workbook);
    assert.deepEqual(back.header, ['numero', 'Motivo', REASON_HEADER_FALLBACK]);
    assert.equal(back.rows[0].Motivo, 'cliente pidió info');
    assert.equal(back.rows[0][REASON_HEADER_FALLBACK], 'Número inválido o vacío');
});

test('exportar: un contacto que falló dos veces sale una sola vez, con el último motivo', () => {
    const result = buildFailedWorkbook({
        original: readOriginalRows(writeExcel(ORIGINAL)),
        failedContacts: [
            { index: 0, numero: '50411110001', motivo: 'Tiempo de espera agotado' },
            { index: 0, numero: '50411110001', motivo: 'WhatsApp rechazó el mensaje' }
        ],
        total: 4
    });
    assert.equal(result.count, 1);
    assert.equal(readBack(result.workbook).rows[0][REASON_HEADER], 'WhatsApp rechazó el mensaje');
});

test('caso contrario: sin el Excel original o con otras filas, sale número y motivo', () => {
    const failedContacts = [{ index: 0, numero: '50411110001', motivo: 'Otro error' }];
    for (const original of [null, readOriginalRows(path.join(tmpDir, 'no-existe.xlsx')), readOriginalRows(writeExcel(ORIGINAL.slice(0, 2)))]) {
        const result = buildFailedWorkbook({ original, failedContacts, total: 4 });
        assert.equal(result.fullColumns, false);
        const back = readBack(result.workbook);
        assert.deepEqual(back.header, ['numero', REASON_HEADER]);
        assert.deepEqual(back.rows, [{ numero: '50411110001', [REASON_HEADER]: 'Otro error' }]);
    }
});

test('nombre del archivo a partir del nombre de la campaña', () => {
    assert.equal(defaultExportFileName('Promo Diciembre'), 'no-entregados-promo-diciembre.xlsx');
    assert.equal(defaultExportFileName('Campaña Ñandú / 2026'), 'no-entregados-campana-nandu-2026.xlsx');
    assert.equal(defaultExportFileName(''), 'no-entregados-campana.xlsx');
    assert.equal(defaultExportFileName(undefined), 'no-entregados-campana.xlsx');
});
