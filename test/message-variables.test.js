const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { processMessageVariables } = require('../bot/whatsapp-logic');

describe('processMessageVariables', () => {
    it('reemplaza variables con valores del contacto', () => {
        const msg = 'Hola {{nombre}}, tu código es {{codigo}}';
        const data = { nombre: 'María', codigo: '1234' };
        assert.equal(processMessageVariables(msg, data), 'Hola María, tu código es 1234');
    });

    it('reemplaza case-insensitive', () => {
        const msg = 'Hola {{NOMBRE}}';
        const data = { nombre: 'Pedro' };
        assert.equal(processMessageVariables(msg, data), 'Hola Pedro');
    });

    it('elimina variables sin columna correspondiente en el Excel', () => {
        const msg = 'Hola {{nombre}}, tu empresa es {{empresa}}';
        const data = { nombre: 'Ana' };
        assert.equal(processMessageVariables(msg, data), 'Hola Ana, tu empresa es ');
    });

    it('elimina variables cuando la celda está vacía (clave ausente en el objeto)', () => {
        const msg = 'Hola {{nombre}}';
        const data = {};
        assert.equal(processMessageVariables(msg, data), 'Hola ');
    });

    it('reemplaza con vacío cuando el valor es null o undefined', () => {
        const msg = '{{a}} y {{b}}';
        const data = { a: null, b: undefined };
        assert.equal(processMessageVariables(msg, data), ' y ');
    });

    it('convierte números a string', () => {
        const msg = 'Total: {{monto}}';
        const data = { monto: 5000 };
        assert.equal(processMessageVariables(msg, data), 'Total: 5000');
    });

    it('devuelve el mensaje intacto sin contactData', () => {
        assert.equal(processMessageVariables('Hola {{nombre}}', null), 'Hola {{nombre}}');
        assert.equal(processMessageVariables('Hola {{nombre}}', undefined), 'Hola {{nombre}}');
    });

    it('devuelve el mensaje intacto sin message', () => {
        assert.equal(processMessageVariables(null, { nombre: 'X' }), null);
        assert.equal(processMessageVariables('', { nombre: 'X' }), '');
    });
});
