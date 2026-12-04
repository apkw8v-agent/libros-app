# Mis libros (PWA privada)

Node 18+, sin dependencias. `npm start`. Se sirve /public y /api.

Variables de entorno (todas secretas salvo PORT/KEY_PREFIX/OWNER_KEY):
- UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN: almacen (puede ser el mismo Upstash del diario; las claves llevan prefijo KEY_PREFIX, por defecto "libros").
- PEPPER: cadena aleatoria para el hash de la clave.
- SETUP_TOKEN: token de un solo uso para el enlace de configuracion: https://<host>/#setup=<SETUP_TOKEN>
- AGENT_TOKEN_HASH: SHA-256 (hex) del Bearer token que usa el agente.
- OWNER_KEY (opcional): clave Redis del hash de la clave. Por defecto "libros-users:owner". Para reutilizar la clave del diario de gratitud, poner "users:owner" y el mismo PEPPER que el diario.

API del agente (Authorization: Bearer <token>):
- POST /api/books {title, author, cover_url(https jpeg/png/webp <=400KB)}
- PUT /api/books/<id> {title?, author?, cover_url?}
- GET /api/books ; GET /api/notes?book_id=<id>
- POST /api/notes {book_id, text, kind: nota|cita|idea, page?}
- PUT/DELETE /api/notes/<id>
