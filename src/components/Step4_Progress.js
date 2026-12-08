import React, { useState, useEffect } from 'react';
import { campaignFigures } from '../campaignFigures';
import {
    Button,
    Textarea,
    Accordion,
    AccordionItem,
    AccordionHeader,
    AccordionPanel,
    Input,
    Label,
    Spinner,
    makeStyles,
    mergeClasses,
    shorthands,
    Text,
    Dialog,
    DialogSurface,
    DialogBody,
    DialogTitle,
    DialogContent,
    DialogActions,
} from '@fluentui/react-components';
import {
    HourglassHalf20Regular,
    Settings20Regular,
    ArrowTrendingLines20Regular,
    Send20Regular,
    ErrorCircle20Regular,
    PauseCircle20Regular,
    CheckmarkCircle48Filled,
    Warning48Filled,
    Prohibited24Filled,
    ArrowDownload20Regular,
    Save20Regular,
    Clipboard20Regular,
    PlayCircle20Regular,
    AddCircle20Regular,
    DismissCircle20Filled
} from '@fluentui/react-icons';

const ERROR_RED = '#dc3545';

const numberFormat = new Intl.NumberFormat('es', { useGrouping: 'always' });

function formatCount(value) {
    return numberFormat.format(Number.isFinite(value) ? value : 0);
}

function untrackedDetail(count) {
    const who = count === 1 ? '1 contacto se procesó' : `${formatCount(count)} contactos se procesaron`;
    return `${who} con una versión anterior de la app y no ${count === 1 ? 'tiene' : 'tienen'} detalle de envío: no se cuentan como enviados ni como fallidos.`;
}

function successRateText(rate) {
    if (rate === null) return '—';
    if (rate === 100) return '100%';
    return `${rate.toLocaleString('es', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
}

/** «7 de diciembre a las 19:03» a partir del ISO guardado en el aviso. */
function formatRestrictionSince(isoDate) {
    const date = new Date(isoDate);
    if (Number.isNaN(date.getTime())) return null;
    const day = date.toLocaleDateString('es', { day: 'numeric', month: 'long' });
    const time = date.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', hour12: false });
    return `${day} a las ${time}`;
}

const useStyles = makeStyles({
    container: {
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-xl)',
        animation: 'fadeIn 0.4s ease',
    },
    headerSection: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        ...shorthands.padding('var(--spacing-lg)'),
        backgroundColor: 'var(--surface-color)',
        ...shorthands.borderRadius('var(--radius-xl)'),
        boxShadow: 'var(--shadow-lg)',
    },
    campaignTitle: {
        fontSize: 'var(--font-size-xl)',
        fontWeight: '700',
        color: 'var(--text-color-primary)',
    },
    metricsGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
        gap: 'var(--spacing-lg)',
    },
    metricCard: {
        backgroundColor: 'var(--surface-color)',
        ...shorthands.borderRadius('var(--radius-lg)'),
        ...shorthands.padding('var(--spacing-xl)'),
        boxShadow: 'var(--shadow-md)',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-sm)',
        transition: 'all 0.3s ease',
        '&:hover': {
            transform: 'translateY(-4px)',
            boxShadow: 'var(--shadow-lg)',
        },
    },
    metricIcon: {
        fontSize: '32px',
        marginBottom: 'var(--spacing-xs)',
    },
    metricLabel: {
        fontSize: 'var(--font-size-xs)',
        color: 'var(--text-color-secondary)',
        textTransform: 'uppercase',
        fontWeight: '600',
        letterSpacing: '0.5px',
    },
    metricValue: {
        fontSize: 'var(--font-size-2xl)',
        fontWeight: '700',
        color: 'var(--text-color-primary)',
    },
    metricSubtext: {
        fontSize: 'var(--font-size-sm)',
        color: 'var(--text-color-secondary)',
        marginTop: 'var(--spacing-xs)',
    },
    progressSection: {
        backgroundColor: 'var(--surface-color)',
        ...shorthands.borderRadius('var(--radius-xl)'),
        ...shorthands.padding('var(--spacing-2xl)'),
        boxShadow: 'var(--shadow-lg)',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-lg)',
    },
    progressHeader: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    progressText: {
        fontSize: 'var(--font-size-lg)',
        fontWeight: '600',
        color: 'var(--text-color-primary)',
    },
    countdownBadge: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 'var(--spacing-xs)',
        ...shorthands.padding('var(--spacing-sm)', 'var(--spacing-md)'),
        ...shorthands.borderRadius('var(--radius-md)'),
        fontSize: 'var(--font-size-sm)',
        fontWeight: '600',
    },
    countdownPausing: {
        backgroundColor: '#fff3cd',
        color: '#856404',
        ...shorthands.border('1px', 'solid', '#ffeaa7'),
    },
    countdownSending: {
        backgroundColor: '#d4edda',
        color: '#155724',
        ...shorthands.border('1px', 'solid', '#c3e6cb'),
    },
    controlPanel: {
        backgroundColor: 'var(--surface-color)',
        ...shorthands.borderRadius('var(--radius-xl)'),
        ...shorthands.padding('var(--spacing-2xl)'),
        boxShadow: 'var(--shadow-lg)',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-lg)',
    },
    controlButtons: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
        gap: 'var(--spacing-md)',
    },
    controlButton: {
        height: '48px',
        fontSize: 'var(--font-size-base)',
        fontWeight: '600',
        ...shorthands.borderRadius('var(--radius-md)'),
        transition: 'all 0.3s ease',
        '&:hover:not(:disabled)': {
            transform: 'translateY(-2px)',
            boxShadow: 'var(--shadow-md)',
        },
    },
    finishedBanner: {
        backgroundColor: '#d4edda',
        ...shorthands.border('2px', 'solid', '#c3e6cb'),
        ...shorthands.borderRadius('var(--radius-xl)'),
        ...shorthands.padding('var(--spacing-2xl)'),
        textAlign: 'center',
        animation: 'slideUp 0.5s ease',
    },
    successIcon: {
        fontSize: '64px',
        marginBottom: 'var(--spacing-md)',
        animation: 'bounce 1s ease',
    },
    finishedTitle: {
        fontSize: 'var(--font-size-2xl)',
        fontWeight: '700',
        color: '#155724',
        marginBottom: 'var(--spacing-lg)',
    },
    statsTable: {
        display: 'grid',
        gridTemplateColumns: '1fr 1fr',
        gap: 'var(--spacing-md)',
        ...shorthands.padding('var(--spacing-lg)'),
        backgroundColor: 'white',
        ...shorthands.borderRadius('var(--radius-md)'),
        marginTop: 'var(--spacing-lg)',
    },
    statRow: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        ...shorthands.padding('var(--spacing-sm)'),
    },
    accordionSection: {
        backgroundColor: 'var(--surface-color)',
        ...shorthands.borderRadius('var(--radius-xl)'),
        boxShadow: 'var(--shadow-md)',
        ...shorthands.overflow('hidden'),
    },
    formGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))',
        gap: 'var(--spacing-lg)',
        ...shorthands.padding('var(--spacing-lg)', '0'),
    },
    formGroup: {
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-xs)',
    },
    logsTextarea: {
        fontFamily: 'monospace',
        fontSize: 'var(--font-size-sm)',
        minHeight: '300px',
        height: '300px',
        width: '100%',
        backgroundColor: '#000000 !important',
        color: '#ffffff !important',
        ...shorthands.borderRadius('var(--radius-md)'),
        ...shorthands.padding('var(--spacing-md)'),
        ...shorthands.border('1px', 'solid', '#333'),
        '& textarea': {
            backgroundColor: '#000000 !important',
            color: '#ffffff !important',
            width: '100%',
            height: '100%',
        },
    },
    saveButton: {
        marginTop: 'var(--spacing-lg)',
        height: '48px',
        fontSize: 'var(--font-size-base)',
        fontWeight: '600',
        background: 'var(--primary-gradient)',
        ...shorthands.borderRadius('var(--radius-md)'),
    },
    disabledMessage: {
        fontStyle: 'italic',
        color: 'var(--text-color-secondary)',
        textAlign: 'center',
        ...shorthands.padding('var(--spacing-lg)'),
    },
    qrReconnectCard: {
        backgroundColor: '#fff3cd',
        ...shorthands.border('2px', 'solid', '#ffc107'),
        ...shorthands.borderRadius('var(--radius-xl)'),
        ...shorthands.padding('var(--spacing-2xl)'),
        marginBottom: 'var(--spacing-xl)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 'var(--spacing-lg)',
        boxShadow: 'var(--shadow-lg)',
    },
    qrReconnectHeader: {
        display: 'flex',
        alignItems: 'center',
        gap: 'var(--spacing-sm)',
        fontSize: 'var(--font-size-xl)',
        fontWeight: '700',
        color: '#856404',
        marginBottom: 'var(--spacing-md)',
    },
    qrCodeContainer: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 'var(--spacing-lg)',
        ...shorthands.padding('var(--spacing-xl)'),
        backgroundColor: 'white',
        ...shorthands.borderRadius('var(--radius-lg)'),
        boxShadow: 'var(--shadow-md)',
    },
    qrCodeImage: {
        width: '280px',
        height: '280px',
        ...shorthands.borderRadius('var(--radius-lg)'),
        ...shorthands.padding('var(--spacing-md)'),
        backgroundColor: 'white',
        boxShadow: 'var(--shadow-md)',
        ...shorthands.border('3px', 'solid', '#ffc107'),
        animation: 'qrPulse 2s ease-in-out infinite',
    },
    qrInstructions: {
        listStylePosition: 'inside',
        ...shorthands.padding('0'),
        ...shorthands.margin('0'),
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-sm)',
        textAlign: 'left',
    },
    qrInstructionItem: {
        fontSize: 'var(--font-size-sm)',
        color: '#856404',
        lineHeight: '1.6',
    },
    restrictionCard: {
        backgroundColor: '#fdecea',
        ...shorthands.border('2px', 'solid', '#f5c2c0'),
        ...shorthands.borderRadius('var(--radius-xl)'),
        ...shorthands.padding('var(--spacing-xl)', 'var(--spacing-2xl)'),
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-sm)',
        animation: 'slideUp 0.4s ease',
    },
    restrictionTitle: {
        display: 'flex',
        alignItems: 'center',
        gap: 'var(--spacing-sm)',
        ...shorthands.margin('0'),
        fontSize: 'var(--font-size-lg)',
        fontWeight: '700',
        color: '#842029',
    },
    restrictionText: {
        ...shorthands.margin('0'),
        fontSize: 'var(--font-size-sm)',
        lineHeight: '1.5',
        color: '#58151c',
    },
    restrictionSteps: {
        ...shorthands.margin('0'),
        paddingLeft: '20px',
        fontSize: 'var(--font-size-sm)',
        lineHeight: '1.6',
        color: '#58151c',
    },
    restrictionFootnote: {
        ...shorthands.margin('var(--spacing-xs)', '0', '0'),
        fontSize: 'var(--font-size-xs)',
        color: '#842029',
    },
    failedValue: {
        color: ERROR_RED,
    },
    progressTrack: {
        display: 'flex',
        height: '12px',
        width: '100%',
        backgroundColor: '#e9ecef',
        ...shorthands.borderRadius('999px'),
        ...shorthands.overflow('hidden'),
    },
    progressSent: {
        height: '100%',
        backgroundColor: 'var(--primary-color)',
        transition: 'width 0.4s ease',
    },
    progressFailed: {
        height: '100%',
        backgroundColor: ERROR_RED,
        transition: 'width 0.4s ease',
    },
    progressUntracked: {
        height: '100%',
        backgroundColor: '#adb5bd',
        transition: 'width 0.4s ease',
    },
    restrictionBadge: {
        backgroundColor: '#fdecea',
        color: '#842029',
        ...shorthands.border('1px', 'solid', '#f5c2c0'),
    },
    finishedBannerMixed: {
        backgroundColor: '#fff8e1',
        ...shorthands.border('2px', 'solid', '#ffe08a'),
    },
    finishedTitleMixed: {
        color: '#856404',
    },
    statsTableStacked: {
        gridTemplateColumns: '1fr',
        maxWidth: '360px',
        marginLeft: 'auto',
        marginRight: 'auto',
    },
    exportArea: {
        marginTop: 'var(--spacing-lg)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 'var(--spacing-sm)',
    },
    exportHint: {
        fontSize: 'var(--font-size-xs)',
        color: 'var(--text-color-secondary)',
    },
    dangerButton: {
        backgroundColor: ERROR_RED,
        color: 'white',
        ...shorthands.borderColor(ERROR_RED),
        '&:hover': {
            backgroundColor: '#bb2d3b',
            color: 'white',
            ...shorthands.borderColor('#bb2d3b'),
        },
        '&:hover:active': {
            backgroundColor: '#a52834',
            color: 'white',
        },
    },
    dialogText: {
        ...shorthands.margin('0', '0', 'var(--spacing-sm)'),
        fontSize: 'var(--font-size-sm)',
        lineHeight: '1.5',
    },
    dialogNote: {
        ...shorthands.margin('0'),
        fontSize: 'var(--font-size-xs)',
        color: 'var(--text-color-secondary)',
    },
});

const Step4_Progress = ({ campaign, onPause, onResume, logs, onStartNew, sessionStatus, qrCodeData }) => {
    const styles = useStyles();
    const [openAdvancedSettings, setOpenAdvancedSettings] = useState('none');
    const [openLogs, setOpenLogs] = useState('none');
    const [advancedConfig, setAdvancedConfig] = useState(null);
    const [isSaving, setIsSaving] = useState(false);
    const [resumeConfirmOpen, setResumeConfirmOpen] = useState(false);
    const [exportState, setExportState] = useState({ status: 'idle', result: null });
    const [countdownState, setCountdownState] = useState({
        isActive: false,
        remainingTime: 0,
        totalTime: 0,
        type: 'idle'
    });

    // Function to format time in m:ss format
    const formatTime = (milliseconds) => {
        if (milliseconds <= 0) return '0:00';

        const totalSeconds = Math.ceil(milliseconds / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;

        return `${minutes}:${seconds.toString().padStart(2, '0')}`;
    };

    // Function to get countdown message based on state
    const getCountdownMessage = () => {
        if (!countdownState.isActive) {
            return null;
        }

        if (countdownState.type === 'pausing') {
            return (
                <>
                    <PauseCircle20Regular /> Pausa automática: {formatTime(countdownState.remainingTime)}
                </>
            );
        } else if (countdownState.type === 'sending') {
            return (
                <>
                    <Send20Regular /> Enviando mensajes
                </>
            );
        }

        return null;
    };

    useEffect(() => {
        // Sync local state when the main campaign prop changes
        if (campaign && campaign.config) {
            setAdvancedConfig(campaign.config);
        } else {
            setAdvancedConfig(null);
        }
    }, [campaign]);

    // Handle countdown updates from campaign
    useEffect(() => {
        if (campaign && campaign.countdown) {
            setCountdownState(campaign.countdown);
        } else {
            setCountdownState({
                isActive: false,
                remainingTime: 0,
                totalTime: 0,
                type: 'idle'
            });
        }
    }, [campaign?.countdown]);

    // Show test message when campaign is running but no countdown data yet
    useEffect(() => {
        if (campaign && campaign.status === 'running' && !campaign.countdown) {
            setCountdownState({
                isActive: true,
                remainingTime: 0,
                totalTime: 0,
                type: 'sending'
            });
        }
    }, [campaign?.status, campaign?.countdown]);

    // Guard clause: Render loading state if campaign or our local config state is not yet available
    if (!campaign || !campaign.config || !advancedConfig) {
        return (
            <div className={styles.container}>
                <div className={styles.progressSection}>
                    <Spinner size="huge" label="Cargando configuración de campaña..." />
                </div>
            </div>
        );
    }

    const handleConfigChange = (event) => {
        const { name, value, type } = event.target;
        let parsedValue = value;
        if (type === 'number') {
            parsedValue = value ? Number(value) : 0;
            if (name === 'pausaMaxima') {
                parsedValue = Math.max(2, parsedValue);
            }
        } else if (name === 'supervisorNumbers') {
            parsedValue = value.split(',').map(num => num.trim()).filter(num => num);
        }
        setAdvancedConfig(prev => ({ ...prev, [name]: parsedValue }));
    };

    const handleSaveAdvancedSettings = async () => {
        setIsSaving(true);
        let configToSave = { ...advancedConfig };
        if (configToSave.pausaMaxima < configToSave.pausaMinima) {
            configToSave.pausaMinima = configToSave.pausaMaxima - 1;
        }
        console.log("Saving advanced settings:", configToSave);
        try {
            const result = await window.electronAPI.updateCampaignConfig(configToSave);
            if (result && result.success) {
                alert("Configuración avanzada guardada y aplicada con éxito!");
            } else {
                alert(`Error al guardar: ${result ? result.error : 'Error desconocido'}`);
                // Revert local edits so the form doesn't show unsaved values as if they were saved
                setAdvancedConfig(prev => ({ ...prev, ...campaign.config }));
            }
        } catch (error) {
            console.error("Error calling updateCampaignConfig:", error);
            alert("Se produjo un error inesperado al guardar la configuración.");
            setAdvancedConfig(prev => ({ ...prev, ...campaign.config }));
        } finally {
            setIsSaving(false);
        }
    };

    const isPaused = campaign.status === 'paused';
    const isFinished = campaign.status === 'finished';
    const figures = campaignFigures(campaign);
    const {
        total,
        processed: currentIndex,
        sent: sentCount,
        failed: failedCount,
        untracked: untrackedCount,
        remaining,
        progressPercent,
        sentWidth,
        failedWidth,
        untrackedWidth
    } = figures;
    const rateText = successRateText(figures.successRate);

    const restriction = campaign.restriction && campaign.restriction.since ? campaign.restriction : null;
    const showRestrictionNotice = isPaused && !!restriction;
    const restrictionSince = restriction ? formatRestrictionSince(restriction.since) : null;
    const rejections = restriction && restriction.rejections > 0 ? restriction.rejections : 0;

    // Con el aviso de bloqueo a la vista, el de reconexión solo aparece si hay que escanear el QR.
    const showQrReconnect = (sessionStatus === 'qr_received' || sessionStatus === 'initializing') && qrCodeData && !isFinished &&
        !(showRestrictionNotice && sessionStatus !== 'qr_received');

    const handleResumeClick = () => {
        if (showRestrictionNotice) {
            setResumeConfirmOpen(true);
            return;
        }
        onResume(campaign.id);
    };

    const handleResumeAnyway = () => {
        setResumeConfirmOpen(false);
        onResume(campaign.id);
    };

    const handleExportFailed = async () => {
        setExportState({ status: 'working', result: null });
        try {
            const result = await window.electronAPI.exportFailedContacts();
            if (result && result.success) {
                setExportState({ status: 'done', result });
            } else if (result && result.reason === 'canceled') {
                setExportState({ status: 'idle', result: null });
            } else {
                setExportState({ status: 'error', result });
            }
        } catch (error) {
            console.error('Error exporting undelivered contacts:', error);
            setExportState({ status: 'error', result: null });
        }
    };

    const closeExportDialog = () => setExportState({ status: 'idle', result: null });

    return (
        <div className={styles.container}>
            {showRestrictionNotice && (
                <div className={styles.restrictionCard} role="alert">
                    <h3 className={styles.restrictionTitle}>
                        <Prohibited24Filled />
                        WhatsApp está rechazando tus mensajes
                    </h3>
                    <p className={styles.restrictionText}>
                        {restrictionSince ? `Desde el ${restrictionSince}, WhatsApp ` : 'WhatsApp '}
                        {rejections > 0 ? (
                            <>rechazó <b>{rejections === 1 ? '1 mensaje' : `${formatCount(rejections)} mensajes seguidos`}</b>.</>
                        ) : 'rechaza tus mensajes.'}
                        {' '}Suele pasar cuando WhatsApp restringe un número por envíos masivos. Pausamos la campaña para no gastar contactos.
                    </p>
                    <ol className={styles.restrictionSteps}>
                        <li>Esperá entre 24 y 48 horas antes de reanudar.</li>
                        <li>Desde tu teléfono, mandá un mensaje normal a un contacto conocido. Si no sale, el número sigue restringido.</li>
                        <li>Al reanudar, subí el retraso entre mensajes en «Configuración Avanzada».</li>
                    </ol>
                    <p className={styles.restrictionFootnote}>
                        Si reanudás y WhatsApp vuelve a rechazar el primer mensaje, la campaña se pausa de nuevo enseguida.
                    </p>
                </div>
            )}

            {/* QR Code Reconnection Card - Show when disconnected and QR is available */}
            {showQrReconnect && (
                <div className={styles.qrReconnectCard}>
                    <div className={styles.qrReconnectHeader}>
                        <DismissCircle20Filled style={{ fontSize: '32px' }} />
                        <span>Reconexión de WhatsApp Requerida</span>
                    </div>
                    <Text size={400} style={{ color: '#856404', textAlign: 'center', maxWidth: '600px' }}>
                        Tu sesión de WhatsApp se ha desconectado durante la campaña. Por favor, escanea el código QR para reconectar y continuar.
                    </Text>
                    {sessionStatus === 'qr_received' && qrCodeData && (
                        <div className={styles.qrCodeContainer}>
                            <Text weight="semibold" size={400} style={{ color: '#856404' }}>
                                Escanea el código QR con tu teléfono:
                            </Text>
                            <img src={qrCodeData} alt="QR Code" className={styles.qrCodeImage} />
                            <ol className={styles.qrInstructions}>
                                <li className={styles.qrInstructionItem}>Abre WhatsApp en tu teléfono</li>
                                <li className={styles.qrInstructionItem}>Ve a Configuración {'>'} Dispositivos vinculados</li>
                                <li className={styles.qrInstructionItem}>Toca "Vincular un dispositivo"</li>
                                <li className={styles.qrInstructionItem}>Apunta tu teléfono a esta pantalla para escanear el código</li>
                            </ol>
                        </div>
                    )}
                    {sessionStatus === 'initializing' && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
                            <Spinner size="small" />
                            <Text size={400} style={{ color: '#856404' }}>Inicializando conexión con WhatsApp...</Text>
                        </div>
                    )}
                    <Text size={300} style={{ color: '#856404', fontStyle: 'italic', textAlign: 'center' }}>
                        La campaña se reanudará automáticamente una vez que reconectes.
                    </Text>
                </div>
            )}

            {/* Finished Banner */}
            {figures.banner === 'success' && (
                <div className={styles.finishedBanner}>
                    <div className={styles.successIcon}>
                        <CheckmarkCircle48Filled style={{ color: '#155724', fontSize: '64px' }} />
                    </div>
                    <div className={styles.finishedTitle}>
                        ¡{campaign.config.campaignName || 'CAMPAÑA'} FINALIZADA CON ÉXITO!
                    </div>
                    <Text size={400}>Todos los mensajes han sido enviados exitosamente</Text>
                    <div className={styles.statsTable}>
                        <div className={styles.statRow}>
                            <Text weight="semibold">Mensajes Enviados:</Text>
                            <Text>{formatCount(sentCount)} / {formatCount(total)}</Text>
                        </div>
                        <div className={styles.statRow}>
                            <Text weight="semibold">Tasa de Éxito:</Text>
                            <Text style={{ color: '#155724', fontWeight: '600' }}>{rateText}</Text>
                        </div>
                    </div>
                </div>
            )}

            {figures.banner === 'mixed' && (
                <div className={mergeClasses(styles.finishedBanner, styles.finishedBannerMixed)}>
                    <div className={styles.successIcon}>
                        <Warning48Filled style={{ color: '#856404', fontSize: '64px' }} />
                    </div>
                    <div className={mergeClasses(styles.finishedTitle, styles.finishedTitleMixed)}>
                        {campaign.config.campaignName || 'CAMPAÑA'} FINALIZADA
                    </div>
                    <Text size={400}>
                        {failedCount > 0
                            ? 'La campaña terminó, pero algunos mensajes no se pudieron enviar.'
                            : 'La campaña terminó. Parte de los contactos no tiene detalle de envío.'}
                    </Text>
                    <div className={mergeClasses(styles.statsTable, styles.statsTableStacked)}>
                        <div className={styles.statRow}>
                            <Text weight="semibold">Enviados:</Text>
                            <Text>{formatCount(sentCount)}</Text>
                        </div>
                        <div className={styles.statRow}>
                            <Text weight="semibold">Fallidos:</Text>
                            <Text style={{ color: ERROR_RED, fontWeight: '600' }}>{formatCount(failedCount)}</Text>
                        </div>
                        {untrackedCount > 0 && (
                            <div className={styles.statRow}>
                                <Text weight="semibold">Sin detalle:</Text>
                                <Text>{formatCount(untrackedCount)}</Text>
                            </div>
                        )}
                        <div className={styles.statRow}>
                            <Text weight="semibold">Tasa de éxito:</Text>
                            <Text style={{ fontWeight: '600' }}>{rateText}</Text>
                        </div>
                    </div>
                    {untrackedCount > 0 && (
                        <Text className={styles.exportHint}>{untrackedDetail(untrackedCount)} La tasa de éxito se calcula sin ellos.</Text>
                    )}
                    {failedCount > 0 && (
                    <div className={styles.exportArea}>
                        <Button
                            appearance="primary"
                            icon={exportState.status === 'working' ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
                            disabled={exportState.status === 'working'}
                            onClick={handleExportFailed}
                            className={styles.controlButton}
                        >
                            Exportar no entregados ({formatCount(failedCount)})
                        </Button>
                        <Text className={styles.exportHint}>Un Excel con los contactos y el motivo, listo para una campaña nueva.</Text>
                    </div>
                    )}
                </div>
            )}

            {/* Metrics Grid */}
            {!isFinished && (
                <div className={styles.metricsGrid}>
                    <div className={styles.metricCard}>
                        <div className={styles.metricIcon}>
                            <Send20Regular style={{ fontSize: '24px' }} />
                        </div>
                        <div className={styles.metricLabel}>Enviados</div>
                        <div className={styles.metricValue}>{formatCount(sentCount)}</div>
                        <div className={styles.metricSubtext}>entregados a WhatsApp</div>
                    </div>

                    <div className={styles.metricCard}>
                        <div className={styles.metricIcon}>
                            <ErrorCircle20Regular style={{ fontSize: '24px', color: ERROR_RED }} />
                        </div>
                        <div className={styles.metricLabel}>Fallidos</div>
                        <div className={mergeClasses(styles.metricValue, styles.failedValue)}>{formatCount(failedCount)}</div>
                        <div className={styles.metricSubtext}>no se pudieron enviar</div>
                    </div>

                    <div className={styles.metricCard}>
                        <div className={styles.metricIcon}>
                            <HourglassHalf20Regular style={{ fontSize: '24px' }} />
                        </div>
                        <div className={styles.metricLabel}>Restantes</div>
                        <div className={styles.metricValue}>{formatCount(remaining)}</div>
                        <div className={styles.metricSubtext}>pendientes de envío</div>
                    </div>

                    <div className={styles.metricCard}>
                        <div className={styles.metricIcon}>
                            <ArrowTrendingLines20Regular style={{ fontSize: '24px' }} />
                        </div>
                        <div className={styles.metricLabel}>Progreso</div>
                        <div className={styles.metricValue}>{progressPercent}%</div>
                        <div className={styles.metricSubtext}>completado</div>
                    </div>
                </div>
            )}

            {/* Progress Section */}
            {!isFinished && (
                <div className={styles.progressSection}>
                    <div className={styles.progressHeader}>
                        <Text className={styles.progressText}>
                            {formatCount(currentIndex)} de {formatCount(total)} contactos procesados
                        </Text>
                        {showRestrictionNotice ? (
                            <div className={mergeClasses(styles.countdownBadge, styles.restrictionBadge)}>
                                <Prohibited24Filled style={{ fontSize: '16px' }} /> Pausada por bloqueo de WhatsApp
                            </div>
                        ) : getCountdownMessage() && (
                            <div className={mergeClasses(styles.countdownBadge, countdownState.type === 'pausing' ? styles.countdownPausing : styles.countdownSending)}>
                                {getCountdownMessage()}
                            </div>
                        )}
                    </div>
                    <div
                        className={styles.progressTrack}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={total}
                        aria-valuenow={currentIndex}
                        aria-label={`${currentIndex} de ${total} contactos procesados, ${failedCount} fallidos`}
                    >
                        <div className={styles.progressSent} style={{ width: `${sentWidth}%` }} />
                        <div className={styles.progressFailed} style={{ width: `${failedWidth}%` }} />
                        <div className={styles.progressUntracked} style={{ width: `${untrackedWidth}%` }} />
                    </div>
                    {untrackedCount > 0 && (
                        <Text className={styles.exportHint}>{untrackedDetail(untrackedCount)}</Text>
                    )}
                </div>
            )}

            {/* Control Panel */}
            <div className={styles.controlPanel}>
                <Text size={500} weight="semibold">Panel de Control</Text>
                <div className={styles.controlButtons}>
                    {!isFinished ? (
                        <>
                            <Button
                                appearance="primary"
                                onClick={() => onPause(campaign.id)}
                                disabled={isPaused || sessionStatus !== 'ready'}
                                className={styles.controlButton}
                                icon={<PauseCircle20Regular />}
                            >
                                Pausar
                            </Button>
                            <Button
                                appearance="primary"
                                onClick={handleResumeClick}
                                disabled={!isPaused || sessionStatus !== 'ready'}
                                className={styles.controlButton}
                                icon={<PlayCircle20Regular />}
                            >
                                Reanudar
                            </Button>
                        </>
                    ) : null}
                    <Button
                        appearance={isFinished ? "primary" : "secondary"}
                        onClick={onStartNew}
                        disabled={campaign.status === 'running'}
                        className={styles.controlButton}
                        icon={<AddCircle20Regular />}
                    >
                        Nueva Campaña
                    </Button>
                </div>
            </div>

            {/* Advanced Settings Accordion */}
            <div className={styles.accordionSection}>
                <Accordion
                    collapsible
                    openItems={openAdvancedSettings}
                    onToggle={(event, data) => setOpenAdvancedSettings(data.openItems)}
                >
                    <AccordionItem value="advanced-settings">
                        <AccordionHeader>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
                                <Settings20Regular />
                                <Text size={400} weight="semibold">Configuración Avanzada</Text>
                            </div>
                        </AccordionHeader>
                        <AccordionPanel>
                            <div className={styles.formGrid}>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="pausaCada-input">Pausa cada (mensajes):</Label>
                                    <Input
                                        name="pausaCada"
                                        id="pausaCada-input"
                                        type="number"
                                        value={advancedConfig.pausaCada}
                                        onChange={handleConfigChange}
                                        min={1}
                                        disabled={!isPaused}
                                    />
                                </div>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="pausaMinima-input">Pausa mínima (minutos):</Label>
                                    <Input
                                        name="pausaMinima"
                                        id="pausaMinima-input"
                                        type="number"
                                        value={advancedConfig.pausaMinima}
                                        onChange={handleConfigChange}
                                        min={1}
                                        disabled={!isPaused}
                                    />
                                </div>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="pausaMaxima-input">Pausa máxima (minutos):</Label>
                                    <Input
                                        name="pausaMaxima"
                                        id="pausaMaxima-input"
                                        type="number"
                                        value={advancedConfig.pausaMaxima}
                                        onChange={handleConfigChange}
                                        min={2}
                                        disabled={!isPaused}
                                    />
                                </div>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="sendDelay-input">Retraso de envío (segundos):</Label>
                                    <Input
                                        name="sendDelay"
                                        id="sendDelay-input"
                                        type="number"
                                        value={advancedConfig.sendDelay}
                                        onChange={handleConfigChange}
                                        min={5}
                                        disabled={!isPaused}
                                    />
                                </div>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="maxRetries-input">Máximo de reintentos:</Label>
                                    <Input
                                        name="maxRetries"
                                        id="maxRetries-input"
                                        type="number"
                                        value={advancedConfig.maxRetries}
                                        onChange={handleConfigChange}
                                        min={1}
                                        disabled={!isPaused}
                                    />
                                </div>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="timeout-input">Tiempo de espera (ms):</Label>
                                    <Input
                                        name="timeout"
                                        id="timeout-input"
                                        type="number"
                                        value={advancedConfig.timeout}
                                        onChange={handleConfigChange}
                                        min={60000}
                                        disabled={!isPaused}
                                    />
                                </div>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="currentIndex-input">Iniciar desde índice:</Label>
                                    <Input
                                        name="currentIndex"
                                        id="currentIndex-input"
                                        type="number"
                                        value={advancedConfig.currentIndex ?? 0}
                                        onChange={handleConfigChange}
                                        min={0}
                                        disabled={!isPaused}
                                    />
                                </div>
                                <div className={styles.formGroup}>
                                    <Label htmlFor="countryCode-input">Código de país:</Label>
                                    <Input
                                        name="countryCode"
                                        id="countryCode-input"
                                        type="text"
                                        value={advancedConfig.countryCode ?? ''}
                                        onChange={handleConfigChange}
                                        disabled={!isPaused}
                                        placeholder="Ej: 504"
                                    />
                                </div>
                            </div>
                            <div className={styles.formGroup} style={{ gridColumn: '1 / -1' }}>
                                <Label htmlFor="supervisorNumbers-input">Números de Supervisor (separados por coma):</Label>
                                <Input
                                    name="supervisorNumbers"
                                    id="supervisorNumbers-input"
                                    type="text"
                                    value={advancedConfig.supervisorNumbers ? advancedConfig.supervisorNumbers.join(',') : ''}
                                    onChange={handleConfigChange}
                                    disabled={!isPaused}
                                    placeholder="Ej: 5049999999, 5049999999"
                                />
                            </div>
                            {isPaused ? (
                                <Button
                                    appearance="primary"
                                    onClick={handleSaveAdvancedSettings}
                                    disabled={isSaving}
                                    className={styles.saveButton}
                                    icon={<Save20Regular />}
                                >
                                    {isSaving ? <><Spinner size="tiny" /> Guardando...</> : 'Guardar Configuración Avanzada'}
                                </Button>
                            ) : (
                                <Text className={styles.disabledMessage}>
                                    Debes pausar la campaña para poder guardar la configuración avanzada.
                                </Text>
                            )}
                        </AccordionPanel>
                    </AccordionItem>
                </Accordion>
            </div>

            {/* Logs Accordion */}
            <div className={styles.accordionSection}>
                <Accordion
                    collapsible
                    openItems={openLogs}
                    onToggle={(event, data) => setOpenLogs(data.openItems)}
                >
                    <AccordionItem value="logs">
                        <AccordionHeader>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
                                <Clipboard20Regular />
                                <Text size={400} weight="semibold">Registro de Actividad</Text>
                            </div>
                        </AccordionHeader>
                        <AccordionPanel>
                            <Textarea
                                readOnly
                                value={logs.join('\n')}
                                className={styles.logsTextarea}
                                resize="vertical"
                            />
                        </AccordionPanel>
                    </AccordionItem>
                </Accordion>
            </div>

            <Dialog open={resumeConfirmOpen} onOpenChange={(event, data) => setResumeConfirmOpen(data.open)}>
                <DialogSurface>
                    <DialogBody>
                        <DialogTitle>¿Reanudar la campaña?</DialogTitle>
                        <DialogContent>
                            <p className={styles.dialogText}>
                                WhatsApp rechazó tus últimos mensajes. Si el número sigue restringido, reanudar no los va a entregar y puede alargar la restricción.
                            </p>
                            <p className={styles.dialogText}>
                                <b>Antes de seguir:</b> mandá un mensaje normal desde tu teléfono a un contacto conocido. Si salió bien, podés reanudar.
                            </p>
                            <p className={styles.dialogNote}>
                                Si el primer mensaje vuelve a ser rechazado, la campaña se pausa de nuevo.
                            </p>
                        </DialogContent>
                        <DialogActions>
                            <Button appearance="secondary" onClick={() => setResumeConfirmOpen(false)}>
                                Seguir en pausa
                            </Button>
                            <Button appearance="primary" className={styles.dangerButton} onClick={handleResumeAnyway}>
                                Reanudar igual
                            </Button>
                        </DialogActions>
                    </DialogBody>
                </DialogSurface>
            </Dialog>

            <Dialog open={exportState.status === 'done' || exportState.status === 'error'} onOpenChange={(event, data) => { if (!data.open) closeExportDialog(); }}>
                <DialogSurface>
                    <DialogBody>
                        {exportState.status === 'done' && exportState.result ? (
                            <>
                                <DialogTitle>No entregados exportados</DialogTitle>
                                <DialogContent>
                                    <p className={styles.dialogText}>
                                        Se guardó <b>{exportState.result.fileName}</b> en la carpeta <b>{exportState.result.folder}</b>:{' '}
                                        {exportState.result.count === 1 ? '1 contacto' : `${formatCount(exportState.result.count)} contactos`}
                                        {exportState.result.fullColumns
                                            ? ', con las columnas de tu Excel original más «Motivo».'
                                            : ', con el número y el motivo. El Excel original de la campaña ya no estaba disponible.'}
                                    </p>
                                    {Array.isArray(exportState.result.reasons) && exportState.result.reasons.length > 0 && (
                                        <p className={styles.dialogNote}>
                                            Motivos: {exportState.result.reasons.map(r => `«${r.motivo}» (${formatCount(r.count)})`).join(', ')}.
                                        </p>
                                    )}
                                </DialogContent>
                            </>
                        ) : (
                            <>
                                <DialogTitle>No se pudo exportar</DialogTitle>
                                <DialogContent>
                                    <p className={styles.dialogText}>
                                        {exportState.result && exportState.result.reason === 'empty'
                                            ? 'Esta campaña no tiene contactos no entregados para exportar.'
                                            : 'No pudimos guardar el archivo. Probá de nuevo o elegí otra carpeta.'}
                                    </p>
                                </DialogContent>
                            </>
                        )}
                        <DialogActions>
                            <Button appearance="primary" onClick={closeExportDialog}>Listo</Button>
                        </DialogActions>
                    </DialogBody>
                </DialogSurface>
            </Dialog>
        </div>
    );
};

export default Step4_Progress;
