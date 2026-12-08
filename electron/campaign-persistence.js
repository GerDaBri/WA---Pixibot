/**
 * Guardado del estado de la campaña en disco.
 *
 * El estado liviano (configuración y contadores) se guarda en cada aviso de
 * progreso, porque de él depende retomar la campaña tras un corte. La lista de no
 * entregados (hasta 20.000 entradas, ~1,5 MB) vive en otro archivo y se escribe
 * solo cuando la campaña queda quieta (pausada, detenida o terminada) y al cerrar
 * la app: electron-store reescribe el archivo entero en cada cambio.
 *
 * No depende de Electron: los almacenes se inyectan (get/set/delete).
 */

const CAMPAIGN_KEY = 'campaign';
const FAILED_LIST_KEY = 'list';
const SETTLED_STATUSES = new Set(['paused', 'stopped', 'finished']);

/** La campaña sin la lista de no entregados: lo que viaja en cada aviso y se guarda siempre. */
function withoutFailedList(campaign) {
    if (!campaign || typeof campaign !== 'object') return campaign;
    const { failedContacts, ...rest } = campaign;
    return rest;
}

function createCampaignPersistence({ campaignStore, failedStore }) {
    let lastSavedListKey = null;

    function listKey(campaignId, items) {
        return `${campaignId}:${items.length}`;
    }

    function saveFailedList(campaign) {
        const items = Array.isArray(campaign.failedContacts) ? campaign.failedContacts : [];
        // La lista solo crece dentro de una campaña: id y largo alcanzan para saber si cambió.
        const key = listKey(campaign.id, items);
        if (key === lastSavedListKey) return false;
        failedStore.set(FAILED_LIST_KEY, { campaignId: campaign.id, items });
        lastSavedListKey = key;
        return true;
    }

    /** En cada aviso de progreso. */
    function onProgress(campaign) {
        if (!campaign || !campaign.id) return;
        campaignStore.set(CAMPAIGN_KEY, withoutFailedList(campaign));
        if (SETTLED_STATUSES.has(campaign.status)) saveFailedList(campaign);
    }

    /** Al cerrar la app, al perder la sesión: guarda todo, también la lista. */
    function saveFull(campaign) {
        if (!campaign || !campaign.id || campaign.status === 'inactive') return false;
        campaignStore.set(CAMPAIGN_KEY, withoutFailedList(campaign));
        saveFailedList(campaign);
        return true;
    }

    /** La campaña guardada con su lista, lista para retomarla. */
    function loadStored() {
        const stored = campaignStore.get(CAMPAIGN_KEY);
        if (!stored || typeof stored !== 'object') return stored ?? null;
        const saved = failedStore.get(FAILED_LIST_KEY);
        if (saved && saved.campaignId === stored.id && Array.isArray(saved.items)) {
            lastSavedListKey = listKey(stored.id, saved.items);
            return { ...stored, failedContacts: saved.items };
        }
        // Estado guardado por una versión anterior: la lista venía dentro de la campaña.
        return stored;
    }

    function clearFailedList() {
        failedStore.delete(FAILED_LIST_KEY);
        lastSavedListKey = null;
    }

    function clear() {
        campaignStore.set(CAMPAIGN_KEY, null);
        clearFailedList();
    }

    return { onProgress, saveFull, loadStored, clear, clearFailedList, saveCampaign: (campaign) => campaignStore.set(CAMPAIGN_KEY, withoutFailedList(campaign)) };
}

module.exports = {
    SETTLED_STATUSES,
    withoutFailedList,
    createCampaignPersistence
};
