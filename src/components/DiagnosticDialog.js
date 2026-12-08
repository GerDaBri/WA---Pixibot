import React, { useRef, useState } from 'react';
import {
    Button,
    Dialog,
    DialogTrigger,
    DialogSurface,
    DialogBody,
    DialogTitle,
    DialogContent,
    DialogActions,
    Field,
    Textarea,
    Spinner,
    makeStyles,
    shorthands,
} from '@fluentui/react-components';
import { Copy20Regular, Checkmark20Regular, ErrorCircle20Regular } from '@fluentui/react-icons';

const NOTE_MAX_CHARS = 500;

const FAILURE_TEXTS = {
    offline: {
        title: 'No hay conexión con el servidor.',
        detail: 'Revisá tu internet y probá de nuevo. Lo que escribiste no se perdió.',
    },
    unauthorized: {
        title: 'Tu licencia no está activa en este equipo.',
        detail: 'Revisá tu licencia en «Ver Licencia» y probá de nuevo. Lo que escribiste no se perdió.',
    },
    rate_limited: {
        title: 'Ya se mandaron varios diagnósticos hoy.',
        detail: 'Probá de nuevo más tarde. Lo que escribiste no se perdió.',
    },
    server: {
        title: 'El servidor no pudo recibir el diagnóstico.',
        detail: 'Probá de nuevo en unos minutos. Lo que escribiste no se perdió.',
    },
};

const useStyles = makeStyles({
    text: {
        ...shorthands.margin('0', '0', 'var(--spacing-sm)'),
        fontSize: 'var(--font-size-sm)',
        lineHeight: '1.5',
    },
    list: {
        ...shorthands.margin('0', '0', 'var(--spacing-md)'),
        paddingLeft: '18px',
        fontSize: 'var(--font-size-sm)',
        lineHeight: '1.5',
    },
    sending: {
        display: 'flex',
        justifyContent: 'center',
        ...shorthands.padding('var(--spacing-xl)', '0'),
    },
    code: {
        fontFamily: 'Consolas, monospace',
        fontSize: '22px',
        letterSpacing: '0.08em',
        textAlign: 'center',
        backgroundColor: '#f3f4f6',
        ...shorthands.borderRadius('var(--radius-md)'),
        ...shorthands.padding('var(--spacing-md)'),
        ...shorthands.margin('var(--spacing-sm)', '0'),
        userSelect: 'all',
    },
    copyRow: {
        display: 'flex',
        justifyContent: 'center',
    },
    errorTitle: {
        display: 'flex',
        alignItems: 'center',
        gap: 'var(--spacing-xs)',
        ...shorthands.margin('0', '0', 'var(--spacing-sm)'),
        fontSize: 'var(--font-size-sm)',
        fontWeight: '600',
        color: '#dc3545',
    },
});

/**
 * Botón «Enviar diagnóstico» de la cabecera y su ventana.
 */
const DiagnosticDialog = ({ triggerStyle }) => {
    const styles = useStyles();
    const [open, setOpen] = useState(false);
    const [step, setStep] = useState('form'); // form | sending | done | error
    const [note, setNote] = useState('');
    const [code, setCode] = useState('');
    const [failure, setFailure] = useState(FAILURE_TEXTS.server);
    const [copied, setCopied] = useState(false);
    const codeRef = useRef(null);

    const handleOpenChange = (event, data) => {
        if (step === 'sending' && !data.open) return;
        setOpen(data.open);
        if (data.open) {
            setStep('form');
            setCopied(false);
        } else if (step === 'done') {
            setNote('');
        }
    };

    const send = async () => {
        setStep('sending');
        try {
            const result = await window.electronAPI.sendDiagnostic(note);
            if (result && result.success && result.code) {
                setCode(result.code);
                setStep('done');
                return;
            }
            setFailure(FAILURE_TEXTS[result && result.kind] || FAILURE_TEXTS.server);
        } catch (error) {
            console.error('DiagnosticDialog: error sending diagnostic:', error);
            setFailure(FAILURE_TEXTS.server);
        }
        setStep('error');
    };

    const copyCode = async () => {
        try {
            await navigator.clipboard.writeText(code);
            setCopied(true);
        } catch (error) {
            // Sin acceso al portapapeles: se deja el código seleccionado para copiarlo a mano.
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(codeRef.current);
            selection.removeAllRanges();
            selection.addRange(range);
        }
    };

    return (
        <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogTrigger disableButtonEnhancement>
                <Button appearance="subtle" style={triggerStyle}>
                    Enviar diagnóstico
                </Button>
            </DialogTrigger>
            <DialogSurface>
                <DialogBody>
                    {(step === 'form' || step === 'sending') && (
                        <>
                            <DialogTitle>Enviar diagnóstico</DialogTitle>
                            <DialogContent>
                                <p className={styles.text}>
                                    Mandamos al soporte el registro de las últimas horas de la app para revisar qué está fallando.
                                </p>
                                <ul className={styles.list}>
                                    <li>Los números de tus contactos van tapados (por ejemplo 504*****86).</li>
                                    <li>No se envían los textos de tus mensajes ni tu archivo de Excel.</li>
                                </ul>
                                {step === 'sending' ? (
                                    <div className={styles.sending}>
                                        <Spinner size="medium" label="Enviando diagnóstico..." />
                                    </div>
                                ) : (
                                    <Field
                                        label="¿Qué pasó? (opcional)"
                                        hint={`${Array.from(note).length} de ${NOTE_MAX_CHARS}`}
                                    >
                                        <Textarea
                                            value={note}
                                            onChange={(event, data) => setNote(Array.from(data.value).slice(0, NOTE_MAX_CHARS).join(''))}
                                            placeholder="Ej.: desde ayer no sale ningún mensaje"
                                            resize="vertical"
                                            rows={4}
                                        />
                                    </Field>
                                )}
                            </DialogContent>
                            <DialogActions>
                                <DialogTrigger disableButtonEnhancement>
                                    <Button appearance="secondary" disabled={step === 'sending'}>Cancelar</Button>
                                </DialogTrigger>
                                <Button appearance="primary" onClick={send} disabled={step === 'sending'}>
                                    Enviar
                                </Button>
                            </DialogActions>
                        </>
                    )}

                    {step === 'done' && (
                        <>
                            <DialogTitle>Diagnóstico enviado</DialogTitle>
                            <DialogContent>
                                <p className={styles.text}>Si hablás con soporte, decí este código:</p>
                                <div className={styles.code} ref={codeRef}>{code}</div>
                                <div className={styles.copyRow}>
                                    <Button
                                        appearance="subtle"
                                        icon={copied ? <Checkmark20Regular /> : <Copy20Regular />}
                                        onClick={copyCode}
                                    >
                                        {copied ? 'Copiado' : 'Copiar código'}
                                    </Button>
                                </div>
                            </DialogContent>
                            <DialogActions>
                                <DialogTrigger disableButtonEnhancement>
                                    <Button appearance="primary">Cerrar</Button>
                                </DialogTrigger>
                            </DialogActions>
                        </>
                    )}

                    {step === 'error' && (
                        <>
                            <DialogTitle>No se pudo enviar</DialogTitle>
                            <DialogContent>
                                <p className={styles.errorTitle}>
                                    <ErrorCircle20Regular /> {failure.title}
                                </p>
                                <p className={styles.text}>{failure.detail}</p>
                            </DialogContent>
                            <DialogActions>
                                <DialogTrigger disableButtonEnhancement>
                                    <Button appearance="secondary">Cerrar</Button>
                                </DialogTrigger>
                                <Button appearance="primary" onClick={send}>Reintentar</Button>
                            </DialogActions>
                        </>
                    )}
                </DialogBody>
            </DialogSurface>
        </Dialog>
    );
};

export default DiagnosticDialog;
