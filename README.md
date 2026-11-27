# Palabra Secreta — paquete publicable (prototipo multijugador)

Juego social de asociación de palabras de Alexis. Cada jugador entra desde su
casa con un **código de sala** de 4 caracteres: una persona por turno ve la
palabra secreta y da pistas de una palabra; cada pista muestra su **% de
cercanía** según el banco nivelado del piloto. Cuando una pista llega al
**umbral de apertura**, los demás pueden adivinar en privado: quien acierta
gana **3 puntos** y quien dio las pistas, **1 punto**.

Servidor Node.js **sin dependencias externas** (solo módulos nativos) y
cliente web de una sola página en español, pensado para móvil.

## Archivos

| Archivo | Qué es |
|---|---|
| `server.js` | Servidor HTTP + API JSON de salas (en memoria, estado por polling cada ~2 s). |
| `bank.json` | Banco parseado fielmente del piloto: palabra → `{ asociaciones: [{pista, pct}], bloqueadas: [] }`. |
| `public/index.html` | Cliente completo (HTML + CSS + JS en línea). |
| `package.json` | Metadatos mínimos para que los hostings detecten la app (`npm start`). |

## Correrlo en local

```bash
node server.js          # o: npm start
# abre http://localhost:3000
```

La única variable de entorno que usa es **`PORT`** (por defecto `3000`).

Variable opcional de prueba: `FORCE_WORD=PAYASO node server.js` hace que
todas las rondas usen esa palabra del banco (sirve para verificar la
evaluación de pistas de forma determinista).

## Desplegarlo

Cualquier hosting que corra Node.js ≥ 18 sirve (Render, Railway, Fly.io, un
VPS con `node server.js` detrás de un proxy, etc.):

1. Sube esta carpeta completa.
2. Comando de arranque: `node server.js` (o `npm start`).
3. El hosting asigna el puerto por la variable `PORT`; no hay que configurar
   nada más. No requiere base de datos ni claves.

Notas de operación:

- Las salas viven **en memoria**: si el servidor se reinicia, las salas en
  curso se pierden. Para un prototipo es aceptable; también implica que debe
  correr **una sola instancia** del proceso.
- Las salas sin actividad se limpian solas tras 1 hora.
- Máximo 12 jugadores por sala y 8 pistas válidas por ronda.

## Reglas implementadas

- **Umbral `techo`** (predefinido): cada palabra abre la adivinanza cuando
  una pista alcanza su % máximo real del banco (p. ej. PAYASO abre a 85 %).
- **Umbral `fijo90`**: solo abre con una pista de 90 % o más. El lobby
  muestra el aviso de que **20 de las 30 palabras no tienen ninguna pista
  ≥ 90 %**, así que con este modo esas rondas no pueden abrir.
- **Evaluación de pistas**: se normaliza (minúsculas, sin acentos) y se busca
  coincidencia exacta en el banco; si no hay exacta, se acepta un error de
  dedo (distancia de edición ≤ 1 en pistas de 4+ letras, o igualdad sin
  espacios/guiones) y se muestra el % de la mejor coincidencia. Las pistas
  fuera del banco se aceptan con **40 %** y la marca «fuera del banco».
- **Bloqueos**: la palabra secreta, cualquiera de sus componentes (en
  palabras compuestas como TORRE DE AGUA o MÁQUINA DEL TIEMPO, también si la
  pista los contiene) y las traducciones/formas de la lista de bloqueadas se
  rechazan indicando el motivo. Las pistas repetidas en la ronda también se
  rechazan y no cuentan.
- **Secreto**: la palabra solo viaja al navegador del dador durante la
  ronda; los demás reciben `secretWord: null` hasta que la ronda se revela.
- **Reingreso**: si un jugador vuelve a unirse con el mismo nombre, recupera
  su asiento (con su puntaje y rol) en vez de duplicarse. El cliente guarda
  la sesión solo si el navegador lo permite (con try/catch); si no, basta
  escribir código + nombre otra vez.

## Verificación del banco

Parseado con script desde `Palabra_Secreta_piloto_30.md`, sin errores:

- **30 palabras** secretas.
- **659 asociaciones** niveladas en total.
- **45 pistas bloqueadas** en total.
- **20 palabras sin ninguna pista de 90 % o más** (su techo real está entre
  75 % y 85 %): CIRUELA, BOTELLA, ÁRBOL, PARAGUAS, TORRE DE AGUA, PERRO,
  LUNA, ESPEJO, GUITARRA, CASTILLO, NIEVE, BIBLIOTECA, TREN, ISLA, DRAGÓN,
  CAFÉ, RELOJ, PAYASO, HOSPITAL y FARO.

Verificación funcional realizada contra el servidor (sala de prueba con
PAYASO): el invitado no recibe la palabra; «clown» se rechaza por bloqueada;
«circo» da 75 % y no abre; «nariz roja» da 85 % y abre exactamente en el
techo; el acierto suma 3 puntos al que adivina y 1 al dador; en modo
`fijo90`, 85 % no abre y al agotarse las 8 pistas la ronda se revela sin
puntos.
