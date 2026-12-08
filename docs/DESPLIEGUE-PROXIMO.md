# Despliegue próximo

Pasos que la publicación de la app no cubre sola. Se vacía al publicar: lo hecho pasa a «Historial».

Esta app no tiene `deploy.sh`: se publica con el flujo de versiones (`npm run release` / `scripts/release-brand.js`, actualización automática desde GitHub Releases).

## Antes de publicar la versión

1. **Desplegar primero el servidor de licencias** (repo `licencias-server`, rama `feat/diagnostico-envios`), con su propio `docs/DESPLIEGUE-PROXIMO.md`: migración de `app_reports` y `app_diagnostics`, carpeta de diagnósticos, rotación de la clave JWT y la lista permitida de eventos con `paused_session`.
   - Comprobar antes de publicar la app: `POST /report` y `POST /diagnostic` responden en producción (un 401 sin token alcanza para saber que la ruta existe; un 404 significa que el servidor todavía no está desplegado).
   - Si la app sale antes que el servidor, no se rompe el envío: los resúmenes quedan en cola (tope 50, un intento cada 5 a 60 minutos) y «Enviar diagnóstico» muestra «El servidor no pudo recibir el diagnóstico». Pero los clientes ven ese error y se pierden los resúmenes más viejos de la cola.
2. **Requiere el «sí» del líder**: publicar la versión llega a todos los clientes por la actualización automática.

## Después de publicar

Sin pasos manuales propios de la app. Verificación: en el panel del servidor, «Send Health» empieza a mostrar resúmenes de los equipos que se actualizaron.

## Cómo se revierte

Publicar la versión anterior como nueva versión (la actualización automática no baja de versión). Los datos locales nuevos (`campaign-failed-contacts.json`, `campaign-failed-contacts.journal`, `send-reports.json` en la carpeta de datos de la app) la versión anterior los ignora.

## Historial

(vacío)
