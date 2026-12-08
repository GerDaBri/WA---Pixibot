/**
 * Guardado del estado de la campaña en disco.
 *
 * El estado liviano (configuración y contadores) se guarda en cada aviso de
 * progreso, porque de él depende retomar la campaña tras un corte.
 *
 * La lista de no entregados (hasta 20.000 entradas, ~1,5 MB) no puede reescribirse
 * en cada aviso: electron-store reescribe el archivo entero en cada cambio.
 * - Mientras la campaña envía, cada contacto nuevo se agrega al final de un anexo
 *   (una línea por contacto): lo escrito crece con la lista, no con su cuadrado.
 * - Cuando la campaña queda quieta (pausada, detenida o terminada) y al cerrar la
 *   app, la lista completa va a su almacén y el anexo se vacía.
 * - Al leer, se juntan las dos partes. Un cierre forzado pierde a lo sumo el
 *   contacto que se estaba escribiendo.
 *
 * Los almacenes y el anexo se inyectan; createFileJournal da el anexo en disco.
 */

const fs = require('fs');

const CAMPAIGN_KEY = 'campaign';
const FAILED_LIST_KEY = 'list';
const SETTLED_STATUSES = new Set(['paused', 'stopped', 'finished']);

/** La campaña sin la lista de no entregados: lo que viaja en cada aviso y se guarda siempre. */
function withoutFailedList(campaign) {
    if (!campaign || typeof campaign !== 'object') return campaign;
    const { failedContacts, ...rest } = campaign;
    return rest;
}

/** Anexo en un archivo de texto, una entrada JSON por línea. */
function createFileJournal(filePath) {
    return {
        append: (text) => fs.appendFileSync(filePath, text, 'utf8'),
        read: () => {
            try {
                return fs.readFileSync(filePath, 'utf8');
            } catch (error) {
                if (error.code === 'ENOENT') return '';
                throw error;
            }
        },
        clear: () => {
            try {
                fs.unlinkSync(filePath);
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }
    };
}

function parseJournal(text, campaignId) {
    const items = [];
    for (const line of String(text || '').split('\n')) {
        if (!line.trim()) continue;
        let entry;
        try {
            entry = JSON.parse(line);
        } catch (error) {
            // La última línea puede quedar a medias si la app se cortó mientras la escribía.
            continue;
        }
        if (entry && entry.c === campaignId && Number.isInteger(entry.i) && typeof entry.m === 'string') {
            items.push({ index: entry.i, numero: String(entry.n ?? ''), motivo: entry.m });
        }
    }
    return items;
}

function mergeByIndex(base, extra) {
    if (extra.length === 0) return base;
    const seen = new Set(base.map(item => item.index));
    return [...base, ...extra.filter(item => !seen.has(item.index))];
}

function createCampaignPersistence({ campaignStore, failedStore, journal = null, onError = () => {} }) {
    let lastSavedListKey = null;
    // Cuántas entradas de la lista de esta campaña ya están en disco (almacén + anexo).
    let persistedCampaignId = null;
    let persistedCount = 0;

    function listKey(campaignId, items) {
        return `${campaignId}:${items.length}`;
    }

    function clearJournal() {
        if (!journal) return;
        try {
            journal.clear();
        } catch (error) {
            onError(error);
        }
    }

    function saveFailedList(campaign) {
        const items = Array.isArray(campaign.failedContacts) ? campaign.failedContacts : [];
        // La lista solo crece dentro de una campaña: id y largo alcanzan para saber si cambió.
        const key = listKey(campaign.id, items);
        if (key === lastSavedListKey) return false;
        try {
            failedStore.set(FAILED_LIST_KEY, { campaignId: campaign.id, items });
        } catch (error) {
            // Un disco lleno no puede cortar el envío: el anexo sigue como respaldo.
            onError(error);
            return false;
        }
        lastSavedListKey = key;
        persistedCampaignId = campaign.id;
        persistedCount = items.length;
        clearJournal();
        return true;
    }

    function appendNewEntries(campaign) {
        if (!journal) return;
        const items = Array.isArray(campaign.failedContacts) ? campaign.failedContacts : [];
        if (persistedCampaignId !== campaign.id) {
            clearJournal();
            persistedCampaignId = campaign.id;
            persistedCount = 0;
        }
        if (items.length <= persistedCount) return;
        // El salto inicial separa lo nuevo de una línea que quedó a medias en un corte anterior.
        const lines = '\n' + items.slice(persistedCount)
            .map(item => JSON.stringify({ c: campaign.id, i: item.index, n: item.numero, m: item.motivo }))
            .join('\n') + '\n';
        try {
            journal.append(lines);
            persistedCount = items.length;
        } catch (error) {
            onError(error);
        }
    }

    /** En cada aviso de progreso. */
    function onProgress(campaign) {
        if (!campaign || !campaign.id) return;
        campaignStore.set(CAMPAIGN_KEY, withoutFailedList(campaign));
        if (SETTLED_STATUSES.has(campaign.status)) {
            saveFailedList(campaign);
        } else {
            appendNewEntries(campaign);
        }
    }

    /** Al cerrar la app, al perder la sesión: guarda todo, también la lista. */
    function saveFull(campaign) {
        if (!campaign || !campaign.id || campaign.status === 'inactive') return false;
        campaignStore.set(CAMPAIGN_KEY, withoutFailedList(campaign));
        saveFailedList(campaign);
        return true;
    }

    /** La campaña guardada con su lista (almacén más anexo), lista para retomarla. */
    function loadStored() {
        const stored = campaignStore.get(CAMPAIGN_KEY);
        if (!stored || typeof stored !== 'object') return stored ?? null;
        const saved = failedStore.get(FAILED_LIST_KEY);
        const savedItems = saved && saved.campaignId === stored.id && Array.isArray(saved.items) ? saved.items : null;
        let journalItems = [];
        if (journal) {
            try {
                journalItems = parseJournal(journal.read(), stored.id);
            } catch (error) {
                onError(error);
            }
        }
        if (!savedItems && journalItems.length === 0) {
            // Estado guardado por una versión anterior: la lista venía dentro de la campaña.
            return stored;
        }
        const items = mergeByIndex(savedItems || (Array.isArray(stored.failedContacts) ? stored.failedContacts : []), journalItems);
        lastSavedListKey = savedItems ? listKey(stored.id, savedItems) : null;
        persistedCampaignId = stored.id;
        persistedCount = items.length;
        return { ...stored, failedContacts: items };
    }

    function clearFailedList() {
        failedStore.delete(FAILED_LIST_KEY);
        lastSavedListKey = null;
        persistedCampaignId = null;
        persistedCount = 0;
        clearJournal();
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
    createFileJournal,
    createCampaignPersistence
};
