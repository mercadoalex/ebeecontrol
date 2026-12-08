# Cuña: señuelo → incidente → aprobación → aislamiento → evento firmado

Plan para llevar eBeeControl de "construido" a "medido" en un tramo concreto. Es la prueba que necesita
el pitch (ver `docs/pitch-35000-pies.md` en titanops). Está en español.

Fecha: 2026-12-08. Estado: **propuesta**, nada de esto se ha construido todavía.

## Qué vamos a demostrar

En un clúster real (kind en CI), sin Dynatrace ni ningún otro proveedor:

1. Un proceso lee un secreto señuelo dentro de un pod.
2. Tetragon lo detecta y eBeeControl lo recibe.
3. eBeeControl clasifica con contexto de Kubernetes, arma un plan y lo deja **pendiente de aprobación**.
4. Una persona aprueba.
5. Se aplica una NetworkPolicy solo al pod correcto.
6. Se emite un evento CloudEvents firmado y queda un registro de auditoría.

Y tres controles negativos:

- Un pod que **no** toca el señuelo no genera nada (cero falsos positivos).
- Sin aprobación, **no se actúa** (y el registro dice "pendiente", no "éxito").
- Si falta contexto o está viejo, la acción de aislamiento se **retiene**.

## Criterios de éxito (se fijan antes de medir)

| Criterio | Meta propuesta | Cómo se mide |
|---|---|---|
| Del acceso al plan pendiente | menos de 10 s | marcas de tiempo en el registro de auditoría |
| Falsos positivos en el control negativo | 0 en 100 ejecuciones | contador en el job de CI |
| Acciones sin aprobación en modo enforce | 0 | prueba que intenta ejecutar sin aprobar |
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
| **M2** | **Señuelo montado donde Tetragon mira.** El deployer monta el Secret como archivo en una ruta que la política vigila | Se crea el Secret, no se monta ([STATUS](https://github.com/mercadoalex/titanops/blob/main/docs/STATUS.md)) | Leer la ruta desde el pod produce el evento de M1 con pod y namespace correctos |
| **M3** | **Cliente de Tetragon real** (reemplaza la simulación): reconexión con espera creciente, límites de memoria, deduplicación | Simulado | El agente recibe el evento real y lo convierte en `AccessEvent`. Una caída de Tetragon no tumba al agente |
| **M4** | **Contexto sin proveedor.** Un `ContextEnricher` de Kubernetes: clase del namespace por etiqueta, criticidad por anotación, dueño por `ownerReferences` | Solo Dynatrace (PR #2 abre la interfaz) | Con el proveedor apagado el flujo llega a un plan. Sin etiquetas, el contexto es `missing` y el aislamiento se retiene |
| **M5** | **Aprobación.** Cola de acciones pendientes con API mínima (listar, aprobar, rechazar), vencimiento y modo `observe`/`enforce` | No existe en eBeeControl | Sin aprobar, nada se aplica. Aprobar aplica. Vence sin acción. Cada transición queda auditada con la identidad de quien aprobó |
| **M6** | **Ejecución y reversa.** NetworkPolicy sobre el pod etiquetado, límite por namespace, enfriamiento, comando de deshacer | Aislamiento corregido en PR #1, sin reversa | La prueba verifica que solo el pod objetivo queda aislado y que `undo` lo restaura |
| **M7** | **Salida firmada.** Evento CloudEvents firmado a un receptor, métricas Prometheus y reporte forense | Exportadores en titanops, sin cablear en eBeeControl | El receptor de prueba verifica la firma. El reporte lista la evidencia |
| **M8** | **Demo y medición.** `make e2e`, job de CI, control negativo ×100, video | No existe | Se cumplen los criterios de la tabla. Se actualiza STATUS a 🟢 **solo para este tramo** |

### Dependencias

- M4 usa la interfaz de contexto del PR #2 de ebeecontrol. Conviene fusionarlo antes.
- M7 usa el webhook firmado de titanops (PR #19, ya fusionado) a través de un receptor de prueba. La
  integración con el gateway de titanops queda para después: la cuña debe instalarse **sola**.
- M8 depende de que M1 sea viable. Si Tetragon no corre bien en kind dentro de CI, la medición se hace
  en un clúster que tú me indiques, y se documenta como menos reproducible.

## Decisiones tomadas en este plan

- **TypeScript es el código canónico.** El puerto a Go en `modules/ebeecontrol` de titanops sigue como
  esqueleto y no recibe trabajo de la cuña.
- **La cuña se instala sola**, sin titanops ni Dynatrace. La integración con la plataforma es una mejora,
  no un requisito.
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
| Los señuelos pueden ser detectados por un atacante cuidadoso | Fuera de alcance de esta prueba. Se trata en el modelo de amenazas, no en la demo |
| Alcance: ocho hitos parecen mucho | Cada hito es un PR pequeño con aceptación propia. Si se acaba el tiempo, M1 a M6 ya son un producto de detección con aprobación |

## Fuera de alcance de esta cuña

Pod isolation por eBPF, clasificadores de ML, integración con OllinAI, vista multi-clúster, y los otros
módulos de titanops.
