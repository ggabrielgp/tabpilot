# Agent reliability: page reading, waits, errors, several browsers

Fix the problems found in the real-use evaluation on qa.starken.cl (Chrome) and the backlog items B1-B3.
Branch `feat/agent-reliability` (from `main` fb38d01). Sources: `odd/evaluations/2026-12-15-qa-starken-chrome.md` (verbatim user evaluation), `odd/backlog.md`.

## Specs

S1. Recommendation 1 (evaluation): "Incluir el contenido principal en el texto de la página y hacer que `waitFor` busque en todo lo visible." Problem 1: "El texto de la página que devuelve TabPilot solo incluye la cabecera y el pie; el contenido principal no aparece. Por eso `waitFor` con texto nunca detecta textos visibles como "Total", "Punto de retiro" o "¿A quién quieres enviar?"."
S2. Recommendation 2: "Agregar esperas por elemento y por cambio de página, resueltas por la propia extensión: `waitFor { target: { role, name } }`, `waitFor { ref, gone: true }` y "esperar a que la página deje de cambiar o termine de cargar". Así el agente no necesita consultar la página en ciclo." Problem 2: "En un caso llegó a 300 lecturas en ~30 s esperando un elemento que en ese paso no existía."
S3. Recommendation 3: "Mostrar la causa real de la desconexión en la extensión (por ejemplo, "otro navegador ya está conectado: Edge"), o permitir varios navegadores, o elegir cuál." Backlog B1 (user, verbatim): "veo que nos falta un desconectar, por si tenemos varios navegadores con la extension, actualmente nos permite solo tener 1 conexion... hay que ver como mejorar eso". Decision (agent-owned design): several browsers can be connected at once; the agent can list them and choose one (default: the most recently active); the extension shows its real connection state and has a Connect/Disconnect control; a refused or failed connection shows its real cause in the extension.
S4. Recommendation 4: "Responder siempre en JSON, también ante errores, con códigos (`step_failed`, `tab_lost`, `timeout`...) e `isError` marcado." Problem 4: "Cualquier programa que lea la respuesta como JSON falla con `SyntaxError: unexpected token 'step_failed'`."
S5. Recommendation 5: "Conservar la pestaña después de `goto` y de cualquier cambio de página." Problem 5: "`browser_tabs` devuelve `[]` y la siguiente llamada falla con "No Agent Space tab is open". Ocurrió 2 veces, siempre después de `goto` en la misma pestaña."
S6. Recommendation 6: "Capturas de pantalla consistentes: tomarlas después de que la página haya mostrado los cambios, o devolver un error claro en vez de una imagen vieja." Problem 6: "la imagen en el paso 1 cuando la página ya estaba en el paso 3. También falló una vez con `image readback failed`." Also "Una vez tardó 31 s".
S7. Recommendation 7: "Indicar en cada lectura si la página sigue cargando." Problem 7: "En `/preemision`, la primera lectura no traía el contenido principal y nada indicaba que faltaba."
S8. Recommendation 8: "Avisar al agente si consulta la página en exceso (por ejemplo, decenas de lecturas por segundo sin cambios), para frenar errores de lógica."
S9. Recommendation 9: "Mostrar la opción elegida en los selectores (antd y similares) y corregir el texto que dice "Firefox"." Problem 8: "el valor aparece vacío aunque diga "V VALPARAÍSO"". Problem 9: "`browser_wait_for_human` le dice al usuario que pulse "Continue agent" en Firefox, aunque el navegador es Chrome." Backlog B2: the "TabPilot is not running" error still says "open Firefox".

## Tasks

T1. Page reading and waiting in the extension: main-content page text, `waitFor` over all visible text, element/ref-gone/page-settled waits, loading flag in snapshots, antd-style select value (S1, S2, S7, S9 selects) — worker — commit: pending
T2. Tab ownership after `goto`/navigation and consistent screenshots (S5, S6) — worker — commit: pending
T3. Several browsers at once: per-browser host endpoints, listing and choosing a browser, Connect/Disconnect in the extension, real connection cause shown (S3) — worker — Risk: item 2 (local IPC endpoints) — commit: pending
T4. MCP layer: JSON for every reply including errors with codes and `isError`, excessive-polling warning, tool schemas/descriptions for T1-T3, browser-neutral texts (S4, S8, S9 texts) — after T1-T3 — commit: pending
T5. Live check on Firefox with local fixture pages reproducing the evaluation cases; final verify — after T4 — commit: n/a

## Log

L1. User (verbatim): "ok. ahora dale con la solucion de los problemas." — after the evaluation and backlog were recorded (odd/backlog.md B1-B3, odd/evaluations/2026-12-15-qa-starken-chrome.md).
L2. Context: TabPilot is installed as an unpacked extension in Edge and Chrome (id pmjdlpiohkgfchkikdcicbonlncbmlbl, folder packages/extension/.output/chrome-mv3) and as a native host for both; project pgt-mobile uses it through `.pi/mcp.json`. Live tests by agents use Firefox with throwaway profiles and local fixture pages; the user's Chrome/Edge are not driven by agents.
L3. User (verbatim): "mm detén los sub agentes, continuarmemos luego". T1-T3 workers cancelled before writing any file (git status clean apart from this document). Resume from T1-T3 as planned.
