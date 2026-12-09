/**
 * WhatsApp Adapter Factory
 *
 * 'baileys' es el WhatsApp real; 'prueba' es el número de prueba, que no se conecta a nada.
 */

const BaileysAdapter = require('./baileys-adapter');
const { TestAdapter } = require('./test-adapter');

const ADAPTER_TYPES = {
    BAILEYS: 'baileys',
    PRUEBA: 'prueba'
};

const DEFAULT_ADAPTER = ADAPTER_TYPES.BAILEYS;

/**
 * @param {string} type - 'baileys' o 'prueba'
 * @param {object} [options] - para 'prueba': { scenario, timeScale }
 */
function createAdapter(type = DEFAULT_ADAPTER, options = {}) {
    switch (String(type).toLowerCase()) {
        case ADAPTER_TYPES.BAILEYS:
            return new BaileysAdapter();

        case ADAPTER_TYPES.PRUEBA:
            return new TestAdapter(options);

        default:
            console.warn(`Unknown adapter type: ${type}, falling back to default (${DEFAULT_ADAPTER})`);
            return new BaileysAdapter();
    }
}

function getDefaultAdapterType() {
    return DEFAULT_ADAPTER;
}

function getAdapterTypes() {
    return { ...ADAPTER_TYPES };
}

module.exports = {
    createAdapter,
    getDefaultAdapterType,
    getAdapterTypes,
    ADAPTER_TYPES,
    BaileysAdapter,
    TestAdapter
};
