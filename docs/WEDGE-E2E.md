# Cuña: señuelo → incidente → aprobación → aislamiento → evento firmado

Plan para llevar eBeeControl de "construido" a "medido" en un tramo concreto. Es la prueba que necesita
el pitch (ver `docs/pitch-35000-pies.md` en titanops). Está en español.

Fecha: 2026-12-08. Estado: **propuesta**, nada de esto se ha construido todavía.

Actualización: esta cuña es el **par B** ("señuelos para la era de agentes"), la primera demostración. Usa
**Koney + Tetragon + eBeeControl**. Los cambios respecto a la versión anterior (M2, M5, control negativo de
acceso legítimo) vienen de las decisiones P9 y del plan F4/F5 en titanops (`docs/decisions.md`,
`docs/strategy-positioning.md` §13 y §14, `docs/plan-security-wiring-apis.md`, ADR 0004).

Etiquetas de estado: 🟢 hecho y probado, 🟡 parcial, ⚪ planeado. Lo que no se pudo confirmar se marca como
**no verificado**.

## Koney: reglas de integración

[Koney](https://github.com/dynatrace-oss/koney) tiene licencia **AGPL-3.0**. Para no heredar esa licencia:

- Se integra **solo por sus CRDs**: eBeeControl crea un recurso `DeceptionPolicy` y Koney hace el resto.
- **No** se copia, importa ni se incluye (vendor) código de Koney, ni se embebe en nuestra imagen o chart.
- Koney se instala por separado (Helm, desde su propio registro). Redistribuirlo es otra decisión, con
  obligaciones AGPL propias.

Forma del recurso, tomada del README de Koney (rama `main`, versión 0.3.0 al consultar). Koney se describe
allí como proyecto de investigación temprano cuyo API puede cambiar:

- `apiVersion: research.dynatrace.com/v1alpha1`, `kind: DeceptionPolicy`. Es un recurso **de alcance de
  clúster** (sin namespace).
- `spec.traps[]`, cada trampa con `filesystemHoneytoken` (`filePath`, `fileContent`, `readOnly`), `match.any[].resources`
  (`namespaces`, `selector.matchLabels`, `containerSelector`), `decoyDeployment.strategy`
  (`volumeMount` o `containerExec`) y `captorDeployment.strategy` (`tetragon`, `kive` o `none`).
- Koney genera la `TracingPolicy` de Tetragon cuando el captor es `tetragon`. Requiere Tetragon 1.6 o
  superior con `dnsPolicy=ClusterFirstWithHostNet`.
- Las `TracingPolicy` de Tetragon que crea Koney no filtran por namespace: ven pods de todos los namespaces.

**No verificado:** el comportamiento real de Koney en kind dentro de CI (lo cubre M1/M2), y la versión exacta
que fijaremos. El ejemplo de `docs/KONEY-INTEGRATION.md` (`deception.dynatrace.com`, `honeytokens`,
`podSelector`) **no coincide** con el README de Koney y debe corregirse en un PR aparte. Además, ese
documento dice que el agente ya crea `DeceptionPolicy`, pero en `src/` no hay código que lo haga (⚪).

## Qué vamos a demostrar

En un clúster real (kind en CI), sin Dynatrace ni ningún otro proveedor:

1. Una `DeceptionPolicy` de Koney deja un archivo señuelo en un pod, y un proceso lo lee.
2. Tetragon lo detecta (con la política que genera Koney) y eBeeControl recibe el evento de Tetragon
   directamente, sin pasar por las alertas de Koney.
3. eBeeControl clasifica con contexto de Kubernetes, arma un plan y lo deja **pendiente de aprobación**.
4. Una persona aprueba.
5. Se aplica una NetworkPolicy solo al pod correcto.
6. Se emite un evento CloudEvents firmado y queda un registro de auditoría.

Y cuatro controles negativos:

- Un pod que **no** toca el señuelo no genera nada (cero falsos positivos).
- Sin aprobación, **no se actúa** (y el registro dice "pendiente", no "éxito").
- Si falta contexto o está viejo, la acción de aislamiento se **retiene**.
- **Acceso legítimo al señuelo** (por ejemplo, un respaldo o un escáner que recorre el sistema de archivos
  y lee el archivo): Tetragon no distingue intención, así que el evento sí llega. El comportamiento esperado y
  seguro es: queda un plan **pendiente**, **no se aísla ningún pod** sin aprobación, y una persona puede
  **rechazarlo** (estado `rejected`, auditado). Una lista de procesos esperados que evite incluso el plan
  pendiente es ⚪ y queda fuera de esta cuña.

## Criterios de éxito (se fijan antes de medir)

| Criterio | Meta propuesta | Cómo se mide |
|---|---|---|
| Del acceso al plan pendiente | menos de 10 s | marcas de tiempo en el registro de auditoría |
| Falsos positivos en el control negativo | 0 en 100 ejecuciones | contador en el job de CI |
| Acciones sin aprobación en modo enforce | 0 | prueba que intenta ejecutar sin aprobar |
| Pods aislados por un acceso legítimo al señuelo sin aprobación | 0 | prueba que lee el señuelo como proceso legítimo y rechaza el plan |
| Pod afectado = pod que tocó el señuelo | 100% | la prueba compara etiquetas y la NetworkPolicy |
| Reproducible con un comando | sí | `make e2e` en un clúster kind limpio |
| Tiempo de instalación a primer hallazgo | menos de 15 min | cronometrado en CI |

Las metas son propuestas. Se ajustan con datos del primer run, pero **se registran antes**, para no
moverlas después.

## Hitos (cada uno es un PR, con su prueba de aceptación)

Orden por riesgo: lo desconocido va primero.

| # | Hito | Hoy | Aceptación |
|---|---|---|---|
| **M1** | **Spike: Tetragon real en kind dentro de CI.** Instalar Tetragon, aplicar la TracingPolicy, leer eventos por gRPC desde un pod de prueba | `TetragonClient` corre en modo simulación | Un job de CI imprime un evento real de lectura de archivo. Si no es viable, se sabe en días y no en semanas |
| **M2** | **Aplicar una `DeceptionPolicy` de Koney.** eBeeControl crea el recurso (solo por el CRD, sin código de Koney) con una trampa `filesystemHoneytoken` y captor `tetragon`, acotada por `match` al pod de prueba. Reemplaza al deployer propio de señuelos | ⚪ No hay código que cree `DeceptionPolicy` en `src/`. El `k8s-deployer.ts` propio crea un Secret y no lo monta ([STATUS](https://github.com/mercadoalex/titanops/blob/main/docs/STATUS.md)). Koney se instala aparte | La `DeceptionPolicy` queda con condiciones `DecoysDeployed` y `CaptorsDeployed` en verdadero. Leer la ruta desde el pod produce el evento de M1 con pod y namespace correctos. Borrar la política limpia el señuelo |
| **M3** | **Cliente de Tetragon real** (reemplaza la simulación): reconexión con espera creciente, límites de memoria, deduplicación | Simulado | El agente recibe el evento real y lo convierte en `AccessEvent`. Una caída de Tetragon no tumba al agente |
| **M4** | **Contexto sin proveedor.** Un `ContextEnricher` de Kubernetes: clase del namespace por etiqueta, criticidad por anotación, dueño por `ownerReferences` | Solo Dynatrace (PR #2 abre la interfaz) | Con el proveedor apagado el flujo llega a un plan. Sin etiquetas, el contexto es `missing` y el aislamiento se retiene |
| **M5** | **Aprobación, alineada con F4.1 a F4.4 de titanops.** Cola de acciones con máquina de estados (`proposed` → `approved`/`rejected`/`expired` → `executing` → `succeeded`/`skipped`/`failed` → `reverted`), API mínima (listar, aprobar, rechazar), identidad real de quien aprueba, vencimiento (por ejemplo 15 min), vista previa del radio de impacto (qué pod, qué namespace, qué se corta) y modo `observe`/`enforce`. Notificación por webhook firmado | ⚪ No existe en eBeeControl ni en titanops (F4 está planeada, no construida) | Sin aprobar, nada se aplica. Aprobar aplica. Vence sin acción. Rechazar no aplica nada. Cada transición queda auditada con la identidad de quien decidió. La propuesta muestra el radio de impacto antes de aprobar |
| **M6** | **Ejecución y reversa (actuador, F4.4 y F4.5).** El actuador de aislamiento corre con **su propio ServiceAccount** y un Role por namespace con permisos mínimos (NetworkPolicy y etiqueta de pods), y vuelve a comprobar las guardas antes de actuar. NetworkPolicy sobre el pod etiquetado, límite por namespace, enfriamiento, `undo` por acción | 🟡 Aislamiento corregido en PR #1, sin reversa ni ServiceAccount propio | La prueba verifica que solo el pod objetivo queda aislado, que `undo` quita la NetworkPolicy y la etiqueta, y que el ServiceAccount del actuador no puede tocar otros recursos ni otros namespaces |
| **M7** | **Salida firmada.** Evento CloudEvents firmado a un receptor, métricas Prometheus y reporte forense | Exportadores en titanops, sin cablear en eBeeControl | El receptor de prueba verifica la firma. El reporte lista la evidencia |
| **M8** | **Demo y medición.** `make e2e`, job de CI, control negativo ×100, video | No existe | Se cumplen los criterios de la tabla. Se actualiza STATUS a 🟢 **solo para este tramo** |

### Dependencias

- M2 requiere Koney y Tetragon instalados en el clúster de prueba (versiones fijadas). Koney se consume solo por CRD.
- M4 usa la interfaz de contexto del PR #2 de ebeecontrol (ya fusionado).
- M5 y M6 coinciden con F4 del plan de titanops. Si F4 se construye primero allá, se reutiliza; la cuña
  debe poder instalarse sola, así que una implementación mínima local es aceptable hasta entonces.
- M7 usa el webhook firmado de titanops (PR #19, ya fusionado) a través de un receptor de prueba. La
  integración con el gateway de titanops queda para después: la cuña debe instalarse **sola**.
- M8 depende de que M1 sea viable. Si Tetragon no corre bien en kind dentro de CI, la medición se hace
  en un clúster que tú me indiques, y se documenta como menos reproducible.

## Decisiones tomadas en este plan

- **TypeScript es el código canónico.** El puerto a Go en `modules/ebeecontrol` de titanops sigue como
  esqueleto y no recibe trabajo de la cuña.
- **La cuña se instala sola**, sin titanops ni Dynatrace. La integración con la plataforma es una mejora,
  no un requisito.
- **Koney por CRD, nunca por código** (P9, AGPL-3.0). El despliegue propio de señuelos se retira de la cuña.
- **Observe por defecto.** `enforce` se activa por configuración explícita.

## Decisiones que necesito de ti

1. **Superficie de aprobación para la primera versión.** Recomiendo una API HTTP mínima autenticada en
   eBeeControl más una notificación por webhook (Slack u otro). El gateway de titanops se agrega después.
   La alternativa es depender del gateway desde el inicio, lo que amarra la cuña a titanops.
2. **Dónde correr la medición.** Propongo CI de GitHub con kind. Si prefieres un clúster propio (por
   ejemplo EKS), M8 se mide ahí.
3. **Token de Dynatrace expuesto en el historial.** Confirma que ya lo revocaste. No bloquea este plan,
   pero cualquier demo que toque Dynatrace debe usar uno nuevo.

## Riesgos conocidos

| Riesgo | Mitigación |
|---|---|
| Tetragon no corre bien en kind dentro de CI | M1 va primero, para saberlo pronto |
| La API gRPC de Tetragon cambia entre versiones | Fijar la versión en el chart y en CI, probar contra ella |
| El aislamiento por NetworkPolicy depende de que el CNI del clúster la aplique | Documentar el CNI usado en CI y avisar que sin un CNI que aplique NetworkPolicy el aislamiento no tiene efecto |
| Koney es un proyecto de investigación temprano: su API puede cambiar sin aviso, y el ejemplo de `KONEY-INTEGRATION.md` ya difiere del README | Fijar la versión de Koney y probar contra ella en CI. Corregir `KONEY-INTEGRATION.md` |
| Koney es AGPL-3.0 | Integrar solo por CRD, sin copiar ni importar código. Si algún día se redistribuye, cumplir la AGPL para ese componente |
| Las `TracingPolicy` de Koney ven todos los namespaces y un acceso legítimo también dispara el evento | Control negativo de acceso legítimo: plan pendiente, sin aislamiento sin aprobación |
| Los señuelos pueden ser detectados por un atacante cuidadoso | Fuera de alcance de esta prueba. Se trata en el modelo de amenazas, no en la demo |
| Alcance: ocho hitos parecen mucho | Cada hito es un PR pequeño con aceptación propia. Si se acaba el tiempo, M1 a M6 ya son un producto de detección con aprobación |

## Fuera de alcance de esta cuña

Pod isolation por eBPF, clasificadores de ML, integración con OllinAI, vista multi-clúster, y los otros
módulos de titanops.
