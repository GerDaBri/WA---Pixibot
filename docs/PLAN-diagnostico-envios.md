# Plan: diagnóstico de envíos y protección ante bloqueos de WhatsApp

Estado: hecho el 8-dic-2026, sin merge (D4). Ramas `feat/diagnostico-envios` en la app y en `licencias-server`. Falta probar en Electron real y desplegar.
Repos: `WA---Pixibot` (app de escritorio) y `licencias-server` (nuevo repo local, armado desde el respaldo `licencias.mievento.us_20261208_214017.zip`).

## Lo que entendí

Los clientes que compran Pixibot o ElevateHub mandan campañas masivas de WhatsApp desde su PC. Hoy, cuando WhatsApp empieza a rechazar los mensajes, el cliente no se entera: la pantalla de progreso cuenta como «Enviados» todos los contactos procesados, el cartel final dice «100%» fijo y la campaña sigue gastando contactos. El líder se entera cuando el cliente se queja, y para entender qué pasó le tiene que pedir un archivo de log de varios MB por WhatsApp. Ese archivo trae los números completos de los contactos del cliente. Con este cambio, el cliente ve cuántos mensajes fallaron y, ante un rechazo sostenido de WhatsApp, la app se pausa sola y avisa en palabras claras, y el aviso sigue ahí aunque reinicie. El cliente puede además mandar un diagnóstico con un botón. El líder ve en su panel de licencias, por cliente y sin que nadie le avise, cuánto se envió, cuánto falló y por qué. No cambian ni el armado de campañas ni el login ni la validación de licencias.

Recorrido: cliente lanza la campaña → WhatsApp rechaza 3 seguidos → la app pausa y muestra el aviso → el resumen llega solo al servidor → el líder lo ve en «Salud de envíos» → si hace falta más, el cliente toca «Enviar diagnóstico» → el líder descarga el log con los números tapados.

Interfaz:

| Persona | Paso | Dónde | Forma |
|---|---|---|---|
| Cliente | Ver enviados y fallidos | Pantalla de progreso, grilla de métricas | Tarjeta «Fallidos» en lugar de «Total» (el total queda en la barra «X de Y») |
| Cliente | Enterarse del bloqueo | Pantalla de progreso, arriba | Aviso fijo como el de reconexión por QR |
| Cliente | Reanudar igual | Botón «Reanudar» del panel de control | Ventana emergente de confirmación |
| Cliente | Ver el cierre real | Cartel de campaña finalizada | Mismo cartel, con cifras reales |
| Cliente | Mandar diagnóstico | Cabecera, al lado de «Ver Licencia» | Ventana emergente |
| Líder | Ver salud de envíos | Panel de licencias, menú System | Página dedicada con detalle por dispositivo |

### Lo que supuse

- Supuse que «Enviados» pasa a contar solo lo entregado, y que la tarjeta «Total» se reemplaza por «Fallidos», porque el total ya figura en la barra de progreso.
- Supuse que la pausa salta con 3 rechazos `bad-request` seguidos y, mientras el aviso está activo, con el primero, porque en el log cada reanudación gastó 3 contactos más.
- Supuse que el resumen se manda al pausar, al terminar, al detener y cada 30 minutos con la campaña en marcha. Sin conexión queda en cola y sale con la siguiente conexión.
- Supuse que en el diagnóstico los números quedan como `504*****86` (código de país y dos últimos dígitos) y el email como `ap.a***@gmail.com`. El log local del cliente no cambia.
- Supuse que el panel de administración sigue en inglés, como el resto del panel.
- Supuse versión nueva Pixibot 1.2.0 y ElevateHub 1.3.0, porque es un cambio con funciones nuevas y no solo un arreglo.

## Evidencia: los logs reales contra la regla propuesta

Cruce en local de los tres logs del cliente (27-oct a 8-dic-2026), con un script que simula la regla «pausa a los 3 `bad-request` seguidos». Sin datos personales en el resultado:

| Log | Período | Enviados | Fallidos | Racha máx. de fallos | Pausas con la regla | Intentos evitados |
|---|---|---|---|---|---|---|
| app.log | 27-oct → 8-dic | 3.611 | 17 (0%) | 1 | 0 | 0 |
| app1.log | 12-nov → 3-dic | 4.480 | 95 (2%) | 2 | 0 | 0 |
| app2.log | 3-dic → 8-dic | 504 | 664 (57%) | 370 | 6 | 625 de 628 |

- **En uso normal no salta nunca**: 8.091 envíos sanos, ningún `bad-request`, sin falsos positivos.
- **En el bloqueo salta a tiempo**: la primera pausa habría sido el 7-dic a las 19:07, cuatro minutos después del primer rechazo. Cada pausa extra corresponde a una reanudación del cliente.
- Fallidos por tipo en app2: 628 `bad-request`, 35 timeouts y 1 sesión cerrada. En los otros logs los fallos son timeouts (86), sesiones cerradas (13), sin detalle (8) y subida de multimedia (5).

## Flujos

### Flujo 1: el cliente tiene un problema de envío

| | Pasos |
|---|---|
| Hoy (fuente: logs del cliente, esta conversación) | La campaña sigue → la pantalla dice «Enviados» → el cliente nota que nadie responde → le escribe al líder → el líder pide el log → lo lee a mano |
| En el sistema | La app pausa y avisa → el resumen llega al servidor → el líder lo ve en «Salud de envíos» |
| Mejora | El líder ve el problema antes de que el cliente se queje, y el cliente deja de gastar contactos en mensajes que no salen |

### Flujo 2: diagnóstico detallado

| | Pasos |
|---|---|
| Hoy (fuente: esta conversación) | El líder pide el archivo → el cliente busca `AppData\Roaming\pixibot\logs` → lo manda por WhatsApp (6 MB, con números completos) |
| En el sistema | El cliente toca «Enviar diagnóstico» → escribe qué pasó (opcional) → la app sube el log comprimido y tapado → recibe un código → el líder lo descarga desde el panel |
| Mejora | Nadie busca archivos y los números de los contactos no viajan completos |

### Flujo 3: el cliente quiere reenviar a quienes no les llegó (propuesto, sin fuente)

| | Pasos |
|---|---|
| Hoy | Sin fuente: en el log, los 664 contactos fallidos quedan atrás y la campaña sigue con los siguientes |
| En el sistema (si se aprueba) | Botón «Exportar no entregados» → Excel con los contactos y el motivo → el cliente arma con él una campaña nueva |
| Mejora | No se pierden contactos. Queda como decisión del líder |

## Decisiones abiertas

| # | Decisión | Opciones | Recomiendo | Por qué |
|---|---|---|---|---|
| D1 | `update_license.php` no pide autenticación: cualquiera da licencias de hasta 12 meses | Borrarlo / Protegerlo con clave de admin / Dejarlo | **Borrarlo** | Ni la app ni el panel lo usan, y las licencias se dan desde el panel |
| D2 | La clave que firma los tokens es el texto de ejemplo (verificado contra un token real de producción) | Cambiarla con transición de 30 días / Cambiarla de golpe / Dejarla | **Con transición** | Durante 30 días el servidor acepta las dos claves y devuelve un token nuevo, que la app guarda. Ningún cliente tiene que volver a iniciar sesión |
| D3 | Exportar no entregados | Incluir / Dejar para después | **Incluir** | Son unas pocas líneas sobre la lista de fallidos que este plan ya guarda, y al cliente de este caso le habría devuelto 664 contactos |
| D4 | Merge local al terminar | Sí / No | **No** | Hay que desplegar primero el servidor y después la app; mejor elegirlo con el informe a la vista |
| D5 | `xlsx` 0.18.5 de npm está abandonada y tiene 2 avisos altos sin arreglo en npm | Pasar a la 0.20.x oficial de SheetJS (su CDN, misma licencia Apache-2.0) / Dejarla | **Pasar a la oficial** | Misma API; el arreglo solo se publica fuera de npm. El riesgo real es bajo (el Excel lo elige el propio cliente), pero queda limpio |
| D6 | Versiones mayores: Baileys 7.1 (la app usa 6.7), Electron 45 (la app usa 37, que ya no recibe parches de seguridad) | Plan aparte / En este plan | **Plan aparte** | Baileys 7 cambia el formato de la sesión guardada y puede obligar a todos los clientes a escanear el QR de nuevo; Electron 45 cambia Chromium y Node. Juntas piden una regresión completa y probar la migración de sesiones con números reales |

## Fases

F0 y F0b van en serie, porque F0b cambia `package-lock.json` y conviene que F1 arranque sobre la base ya actualizada. Después F1 y F2 van en paralelo (app y servidor no comparten archivos). F3 espera la maqueta aprobada y F1. F4 espera F1, F2 y F3. F5 cierra.

### F0. Preparación (en serie)
- Rama `feat/diagnostico-envios` en WA---Pixibot. Lo que hoy está sin commitear en `main` (630 líneas: monitor de riesgo, timeouts de multimedia, validación de números) entra como primer commit propio: «lo que ya estaba».
- Repo git local `C:\Proyectos\GBFE\licencias-server` desde el respaldo, con `config.php` fuera de git y un `config.example.php` sin secretos.
- MariaDB portable en local para probar, con el esquema mínimo reconstruido desde las consultas (users, licenses, license_assignments, user_activity_logs, admins) más las tablas nuevas.

Criterios:
- `git log` de la rama muestra el commit «lo que ya estaba» con los 14 archivos, y `main` queda igual que hoy. Caso contrario: `git status` en `main` ya no muestra esos cambios mezclados con los nuevos.
- `config.php` no está en git (`git ls-files` no lo lista).

### F0b. Librerías dentro de la misma versión mayor (en serie, tras F0)
Fuente: `npm outdated` y `npm audit --omit=dev` del 8-dic-2026. El audit da 20 avisos en lo que viaja dentro de la app: 3 críticos, 13 altos y 4 moderados.
- Subir a la última de su misma versión mayor (riesgo bajo): Baileys 6.7.24, Electron 37.10.3, electron-updater 6.8.11 (corrige el aviso de fuga de credenciales en redirecciones), electron-builder 26.18, Fluent UI 9.75, winston 3.19, webpack 5.113 y loaders.
- `concurrently` y `wait-on` pasan a dependencias de desarrollo: hoy se empaquetan dentro de la app sin usarse, y `concurrently` arrastra el aviso crítico de `shell-quote`.
- `npm audit fix` sin `--force` para las dependencias transitivas (protobufjs, ws, axios, lodash, sharp y otras).
- `xlsx` según D5.
- El log deja de escribir la respuesta del login: hoy guarda el token y el email en `app.log` (línea «Login response data (first 500 chars)»).

Criterios:
- `npm audit --omit=dev` queda sin críticos. Lo que quede se lista con su motivo, por ejemplo «solo se arregla en una versión mayor».
- La app arranca, conecta por QR con una sesión de prueba e importa la plantilla Excel igual que antes.
- `app.log` tras un login no contiene `eyJ` (el comienzo de un token) ni el email completo.

### F1. Motor de la app (sin interfaz)
- `bad-request` se clasifica como **restricción de cuenta**: 3 seguidos sin un envío exitoso en medio pausan la campaña. Mientras el aviso está activo, basta 1.
- El aviso se guarda en el estado de la campaña (`restriction: { since, rejections }`), sobrevive al reinicio y se borra con el primer envío exitoso.
- Contador `failedCount` y lista de no entregados (número y motivo) en el estado persistido.
- Acumulador de errores por tipo (`bad-request`, timeout, sesión cerrada, multimedia, otro).
- Log: la línea repetida «Credentials saved» pasa a nivel `debug`, y el archivo rota a 5 MB con 3 copias.

Criterios (pasos de los flujos 1 y 3):
- Con un adaptador falso que responde `bad-request`, el 3.º rechazo seguido pausa la campaña con `restriction` guardado. Caso contrario: con 2 rechazos y un éxito en medio, no pausa.
- Reiniciada la app con `restriction` guardado, al reanudar el 1.er `bad-request` pausa. Caso contrario: si el primero sale bien, `restriction` se borra.
- Repetir el log real `app2.log` en el simulador da 6 pausas y 625 intentos evitados, y los otros dos logs dan 0 pausas.
- `failedCount` + `sentCount` = contactos procesados, en todas las combinaciones (éxito, fallo, número omitido, rate limit).

### F2. Servidor (en paralelo con F1)
- Tablas `app_reports` (dispositivo, usuario, versión, marca, período, enviados, fallidos, conteo por tipo en JSON, auto-pausas, restricción activa) y `app_diagnostics` (dispositivo, usuario, nota, archivo, tamaño, código, fecha).
- `POST /report` con el mismo token de la licencia. Valida tipos y topes: cifras ≥ 0 y < 1.000.000, máximo 20 tipos de error y 1 reporte por minuto por dispositivo.
- `POST /diagnostic` con token. Acepta gzip de 5 MB como máximo y 5 por día por dispositivo. Lo guarda fuera de la carpeta pública, lo sirve solo al admin con sesión y lo borra a los 90 días.
- Página de admin «Send Health»: tabla por dispositivo con último reporte, versión, enviados y fallidos de 7 días, error principal y aviso de restricción, más un detalle con los reportes y diagnósticos descargables.
- Según D1 y D2: borrar `update_license.php` y su ruta, y cambiar la clave con transición.

Criterios:
- `/report` con token válido guarda la fila. Casos contrarios: sin token da 401, con token de otra clave da 401, cifras negativas o gigantes dan 400 sin guardar nada, y un segundo reporte en el mismo minuto da 429.
- `/diagnostic` de 4 MB se guarda y devuelve un código. Casos contrarios: 6 MB da 413, el 6.º del día da 429, y la URL directa del archivo sin sesión de admin no lo entrega.
- `/update_license` y `/update_license.php` responden 404 (si D1 se aprueba).
- Con D2: un token firmado con la clave vieja es aceptado por `check_license` y la respuesta trae un token nuevo firmado con la clave nueva. Caso contrario: pasada la fecha de corte, la clave vieja da 401.

### F3. Interfaz de la app (con la maqueta aprobada)
- Grilla de métricas: Enviados (solo entregados), Fallidos, Restantes y Progreso.
- Aviso de restricción arriba de la pantalla de progreso, y confirmación al reanudar con el aviso activo.
- Cartel final con cifras reales: enviados, fallidos y tasa de éxito calculada.
- Botón «Enviar diagnóstico» en la cabecera y su ventana emergente.
- «Exportar no entregados» si D3 se aprueba.

Criterios (pasos de los flujos 1, 2 y 3):
- Con una campaña de 10 contactos y 3 rechazos, la grilla muestra Enviados 7 y Fallidos 3. Caso contrario: sin fallos, Fallidos muestra 0 y el cartel final dice 100%.
- Con `restriction` activo se ve el aviso, y «Reanudar» abre la confirmación. Caso contrario: si se cancela, la campaña sigue pausada.
- «Enviar diagnóstico» → «Enviar» muestra el código de referencia. Caso contrario: sin conexión, muestra el error y deja reintentar.

### F4. Conexión app ↔ servidor
- Envío de resúmenes por eventos y cada 30 minutos, con cola persistida y tope de 50 pendientes.
- Diagnóstico: últimos 2 MB del log, números y emails tapados, comprimido con gzip.
- App: guarda el token nuevo si `check_license` lo devuelve (D2).
- Tolera un servidor sin los endpoints nuevos: un 404 no rompe nada y el resumen queda en cola.

Criterios:
- Una campaña con pausa por restricción genera un reporte que aparece en «Send Health» con «restriction: yes». Caso contrario: con el servidor apagado, el reporte queda en cola y sale al volver.
- El diagnóstico descargado no contiene ningún número de 8 dígitos o más sin tapar (comprobado con una expresión regular sobre el archivo descargado).

### F5. Prueba final y cierre
- Renderer en el navegador sin ventana con un `electronAPI` falso, contra la maqueta. Panel de admin en el navegador sin ventana contra el PHP local.
- Builds locales de las dos marcas, en serie.
- Auditor independiente (toca auth, subidas de archivos y la clave de firma).

## Modelo de amenaza
- Se protege: las licencias (que nadie se dé una ni se haga pasar por otro dispositivo), los números de contactos de los clientes y el disco del servidor.
- De quién: cualquiera en internet que conozca las URLs, o un cliente que manipule su app.
- Límite declarado: un cliente con un token válido puede mandar reportes falsos sobre su propio dispositivo. Eso solo ensucia sus propias cifras.

## Fuera de alcance
- Publicar las versiones (GitHub Releases) y desplegar el servidor: son pasos aparte que pide el líder. Quedan escritos en `docs/DESPLIEGUE-PROXIMO.md` de cada repo.
- Cambiar textos del panel de admin a español.
- Revisión de seguridad completa del panel de admin, más allá de lo que toca este plan.
- Versiones mayores (Baileys 7, Electron 45, React 19, electron-store 12, pino 10): plan aparte, según D6.

## Mejoras vistas y no incluidas (para planes siguientes)
- **Sin pruebas automáticas**: `npm test` hoy falla a propósito. Este plan agrega las primeras con `node:test`, que viene con Node y no suma dependencias, para la regla de bloqueo y los contadores.
- **`bot/whatsapp-logic.js` mide 1.600 líneas**: mezcla estado, envío, Excel y notificaciones. Partirlo bajaría el riesgo de cada cambio. Es un plan corto.
- **CLAUDE.md desactualizado**: describe whatsapp-web.js y Puppeteer, pero la app usa Baileys. Se corrige en este plan (una tanda chica).

## Despliegue (lo prepara el plan, no lo ejecuta)
Orden: primero el servidor (SQL de tablas nuevas, archivos y clave nueva) y después la publicación de la app. La app tolera un servidor viejo, pero sin el servidor no llegan los reportes.

## Desvíos y hallazgos

### Qué cambió respecto del plan
- Simulación sobre app2: 7 pausas y 638 intentos evitados, no 6 y 625. La regla aprobada conserva el aviso al reanudar y pausa al primer rechazo; el cruce previo pedía 3 rechazos en cada reanudación.
- Los números de contacto se tapan al escribir `app.log`, no solo al armar el diagnóstico (la auditoría encontró 13 teléfonos reales que se escapaban del tapado por patrones). El diagnóstico vuelve a tapar toda corrida de 8 o más dígitos con separadores. Quedan visibles los ids `campaign-…` y las fechas ISO; quedan tapadas las IP y las fechas con barras.
- `/report` guarda los reportes válidos de un lote y rechaza solo los inválidos; el período se ajusta a la hora del servidor. Tope diario de 500 filas por equipo, retención de 180 días para reportes y tope total de 2 GB para diagnósticos (507).
- Rotación de clave (D2): el token firmado con la clave anterior se acepta solo si se emitió antes de la rotación (`JWT_ROTATION_STARTED_AT`) y con vida de hasta 366 días.
- Lista de no entregados: se anota en un archivo aparte por contacto y se guarda completa al pausar, detener, terminar o cerrar; no viaja en cada aviso de progreso.
- Campañas guardadas por la versión anterior: la diferencia sin dato se muestra como «Sin detalle» y no entra en la tasa.
- Evento nuevo `paused_session` (sesión de WhatsApp cerrada).
- Panel: etiquetas legibles para los tipos de error; los números sin WhatsApp no cuentan como falla.
- La exportación de no entregados la hace el proceso principal (`export-failed-contacts`), no la pantalla.
- protobufjs de libsignal forzado a 6.11.6 con `overrides` (los 3 avisos críticos de `npm audit` venían de ahí).
- MariaDB 11.4.4 portable para el servidor local (GPL, en `%LOCALAPPDATA%mariadb-portable`).

### Lo que el plan no preveía
- Un contacto fallido seguido de una pausa quedaba contado como fallido y como enviado: arreglado en la causa (`currentIndex`).
- Dos registros escribían el mismo `app.log` (uno sin rotar): queda uno solo.
- La app escribía en `app.log` el texto completo de los mensajes: ahora solo su largo.
- Detener durante un envío rechazado dejaba la campaña pausada: gana la detención.
- Los instaladores empaquetaban toda `dist/`, incluidos los instaladores anteriores (el 1.1.1 publicado pesa 208 MB; los nuevos, 140 MB).

### Auditoría
Dos rondas. Ronda 1: 4 hallazgos reales (tapado, lote completo perdido con un 400, volumen sin tope en `app_reports`, cifras de campañas restauradas) y 10 menores. Ronda 2: 13 de 14 cerrados; el resto (separadores `,` `_` y de ancho cero) se cerró después sin re-auditar. Límite declarado: separadores `:` entre grupos de dígitos.

### Pendiente
- Probar en Electron real: exportar no entregados, enviar diagnóstico y guardado del token renovado.
- Decisiones del líder: aviso de bloqueo por número y no por campaña; borrar `validate_license.php`; plan aparte para el panel de admin.
- Despliegue: `docs/DESPLIEGUE-PROXIMO.md` de cada repo; el servidor antes que la app.
