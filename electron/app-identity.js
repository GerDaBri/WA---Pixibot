/**
 * Marca y versión con las que la app se presenta ante el servidor de licencias.
 *
 * La marca sale del campo `name` de package.json: los tres caminos de compilación
 * (scripts/build-brand.js, scripts/build-brand-local.js y el flujo de GitHub
 * Actions) lo reemplazan por el `name` de brands/<marca>/brand.config.json.
 */

const KNOWN_BRANDS = Object.freeze(['pixibot', 'elevatehub']);
const DEFAULT_BRAND = 'pixibot';
const VERSION_PATTERN = /^\d+\.\d+\.\d+/;

function brandFromPackageName(name) {
    return KNOWN_BRANDS.includes(name) ? name : DEFAULT_BRAND;
}

/** «1.2.0-beta.1» → «1.2.0»; lo que no tenga forma de versión → «0.0.0». */
function normalizeAppVersion(version) {
    const match = typeof version === 'string' ? version.match(VERSION_PATTERN) : null;
    return match ? match[0] : '0.0.0';
}

module.exports = {
    KNOWN_BRANDS,
    DEFAULT_BRAND,
    brandFromPackageName,
    normalizeAppVersion
};
