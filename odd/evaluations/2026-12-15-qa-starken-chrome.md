# Evaluación de TabPilot: uso real en qa.starken.cl (Chrome)

**Prueba:** crear 3 envíos online de punta a punta en qa.starken.cl (destinatario, paquete, origen, destino, cotización y carrito), deteniéndose antes del pago.
**Resultado:** tarea completada. Se crearon las 3 órdenes de flete (OF 222807417, 222807418 y 222807419) y quedaron en el carrito sin pagar.
**Comparación de referencia:** ego lite browser, que en nuestro uso ha sido confiable.

## Veredicto

TabPilot cumple y tiene una base sólida: las acciones son muy rápidas, las referencias a elementos se mantienen estables entre pasos y la entrega de la pestaña al usuario está bien resuelta. Todavía le falta madurez para flujos largos y por pasos. El agente no puede saber con certeza en qué estado está la página ni esperar a que cambie, lo que lo obliga a consultarla una y otra vez o a pedir capturas de pantalla para orientarse. A eso se suman errores con formato inconsistente y una conexión que, cuando falla, no explica por qué. Hoy rinde más que ego lite en velocidad, pero menos en confiabilidad e interpretación de la página.

## Tiempos medidos

| Operación | Tiempo típico | Observación |
|---|---|---|
| `browser_snapshot` (lectura de la página) | ~0,1 s | Excelente |
| `browser_act` (1 a 6 acciones agrupadas) | 0,3 a 0,9 s | Excelente; agrupar acciones funciona bien |
| `browser_screenshot` | ~0,2 s | Una vez tardó 31 s, otra falló con `image readback failed` y otras devolvió una imagen desactualizada |
| `waitFor` con texto del contenido principal | se agota el plazo (8 a 20 s) | Nunca se cumplió (ver error 1) |
| Envío completo | 1 a 2 min | La mayor parte del tiempo se perdió en esperas fallidas, consultas repetidas y reintentos, no en las acciones |

## Lo bueno

- **Referencias estables** (`e12`, `e86`...) mientras la página no se recarga. Las respuestas con solo los cambios (`added`/`changed`) ahorran mucho texto al agente.
- **Acciones agrupadas:** completar 5 campos y pulsar Continuar en una sola llamada es rápido y confiable.
- **Encuentra elementos de varias formas** (por rol, nombre o texto) y funcionó bien con los selectores de antd.
- **Entrega al humano:** el aviso en pantalla ("Agent standby / Release") y `browser_release` dejan la pestaña al usuario de forma limpia. Es ideal para detenerse antes de un pago.
- **Usa la sesión real del navegador** (cookies y cuenta del usuario), sin perfiles aparte.
- **Aguanta mucha carga:** respondió cientos de lecturas seguidas sin caerse.

## Problemas encontrados

| # | Severidad | Problema | Evidencia o impacto |
|---|---|---|---|
| 1 | **Alta** | El texto de la página que devuelve TabPilot solo incluye la cabecera y el pie; el contenido principal no aparece. Por eso `waitFor` con texto nunca detecta textos visibles como "Total", "Punto de retiro" o "¿A quién quieres enviar?". | El agente no puede leer qué muestra la página (precios, resúmenes, mensajes de error). Para eso tuvo que pedir capturas de pantalla. |
| 2 | **Alta** | No hay una forma confiable de esperar a que la página cambie: no se puede esperar a que aparezca o desaparezca un elemento, ni a que termine de cargar. | El agente tuvo que consultar la página una y otra vez. En un caso llegó a **300 lecturas en ~30 s** esperando un elemento que en ese paso no existía. Sin el contenido principal (error 1) ni un aviso de cambio de pantalla, el agente no tuvo forma de darse cuenta de que estaba en otro paso. |
| 3 | **Alta** | Solo un navegador puede estar conectado a la vez y no se avisa. Si Edge ya está conectado, Chrome muestra solo "host desconectado". El error real (`another TabPilot host is already listening`) se pierde en un registro interno. | Hubo que leer el código de TabPilot (`tabpilot-host.mjs:20827`) para entender la causa. La solución fue desactivar la extensión en Edge y recargarla en Chrome. |
| 4 | **Media** | Los errores llegan como texto plano (`step_failed: ...`, `invalid_request: ...`), mientras las respuestas correctas llegan en JSON. Además, `isError` no viene marcado de forma consistente. | Cualquier programa que lea la respuesta como JSON falla con `SyntaxError: unexpected token 'step_failed'`. |
| 5 | **Media** | Después de un `goto`, la pestaña puede desaparecer de las pestañas del agente: `browser_tabs` devuelve `[]` y la siguiente llamada falla con "No Agent Space tab is open". | Ocurrió 2 veces, siempre después de `goto` en la misma pestaña. |
| 6 | **Media** | Las capturas de pantalla pueden mostrar un estado anterior al de la lectura de la página (la imagen en el paso 1 cuando la página ya estaba en el paso 3). También falló una vez con `image readback failed`. | Las capturas no sirven para confirmar el estado justo después de una acción. |
| 7 | **Media** | Cuando la página carga contenido de a poco, la lectura no indica si sigue cargando. | En `/preemision`, la primera lectura no traía el contenido principal y nada indicaba que faltaba. |
| 8 | Baja | En los selectores de antd, la lectura no muestra la opción elegida (el valor aparece vacío aunque diga "V VALPARAÍSO"). | Para confirmar lo elegido hubo que mirar una captura de pantalla. |
| 9 | Baja | `browser_wait_for_human` le dice al usuario que pulse "Continue agent" en **Firefox**, aunque el navegador es Chrome. | Texto equivocado. |

**Un problema que probablemente es del sitio y no de TabPilot:** el botón "Crear otro envío" del carrito dejó de abrir su ventana la segunda vez que se usó. Parece un problema de QA Starken; conviene confirmarlo.

## Impacto en el uso con agentes de IA

Los problemas 1, 2 y 7 se refuerzan entre sí: el agente actúa sin saber bien dónde está. Las consecuencias son estas:
- **Más llamadas y más lentitud:** para orientarse, el agente pide lecturas repetidas y capturas de pantalla.
- **Errores lógicos que se detectan tarde:** si el agente supone algo equivocado sobre la pantalla actual, nada lo corrige rápido. En la prueba, el agente esperó una pantalla con la opción "Domicilio / Punto de venta" que en ese paso no aparecía.
- **Más carga sobre la extensión y el sitio**, por la consulta repetida de la página.

Con el texto completo de la página y una espera por elemento, estos casos se resolverían en una o dos llamadas.

## Comparación con ego lite

| Aspecto | TabPilot | ego lite |
|---|---|---|
| Velocidad por acción | Muy buena | Buena |
| Lectura del contenido de la página | Incompleta (solo cabecera y pie) | Completa |
| Esperar a que la página cambie | No confiable | Confiable (espera por texto o elemento) |
| Diagnóstico de la conexión | Poco claro | Más directo |
| Formato de errores | Inconsistente | Consistente |
| Entrega de la pestaña al usuario | Muy buena | Buena |
| Instalación | Extensión + programa conector, un navegador a la vez | Navegador propio (tuvo un problema de rutas al actualizar de versión) |

Nota: la columna de ego lite se basa en nuestro uso anterior, no en una prueba lado a lado de este mismo flujo. Para comparar en serio, conviene repetir los 3 envíos en ego lite y medir tiempos.

## Recomendaciones (en orden de prioridad)

1. **Incluir el contenido principal en el texto de la página** y hacer que `waitFor` busque en todo lo visible.
2. **Agregar esperas por elemento y por cambio de página**, resueltas por la propia extensión: `waitFor { target: { role, name } }`, `waitFor { ref, gone: true }` y "esperar a que la página deje de cambiar o termine de cargar". Así el agente no necesita consultar la página en ciclo.
3. **Mostrar la causa real de la desconexión** en la extensión (por ejemplo, "otro navegador ya está conectado: Edge"), o permitir varios navegadores, o elegir cuál.
4. **Responder siempre en JSON, también ante errores,** con códigos (`step_failed`, `tab_lost`, `timeout`...) e `isError` marcado.
5. **Conservar la pestaña después de `goto`** y de cualquier cambio de página.
6. **Capturas de pantalla consistentes:** tomarlas después de que la página haya mostrado los cambios, o devolver un error claro en vez de una imagen vieja.
7. **Indicar en cada lectura si la página sigue cargando.**
8. **Avisar al agente si consulta la página en exceso** (por ejemplo, decenas de lecturas por segundo sin cambios), para frenar errores de lógica.
9. **Mostrar la opción elegida en los selectores** (antd y similares) y corregir el texto que dice "Firefox".
