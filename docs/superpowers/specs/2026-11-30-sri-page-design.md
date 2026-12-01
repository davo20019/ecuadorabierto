# Página de consulta de RUC (módulo SRI): diseño

## Por qué

Ecuador Abierto es para cualquier ciudadano, sin conocimientos técnicos. La
consulta de RUC del SRI tiene los datos, pero los entrega en términos
tributarios, sin explicar qué significan, y no se pueden compartir. Esta página
muestra la misma información pública de forma que cualquiera la entienda en
segundos, y sirve para mostrarle al SRI cómo podría hacerse.

Es el primer paso. El segundo (aparte) es la lista de proveedores del Estado:
buscar por nombre y añadir "Lo que ha recibido del Estado" al mismo perfil.

## Objetivos

- Un solo cuadro de búsqueda: se escribe un RUC o una cédula y se ve el perfil.
- Arriba de todo, una respuesta en lenguaje sencillo: ¿está activo?, ¿desde
  cuándo?, ¿tiene alertas del SRI?
- Cada término tributario explicado en una frase, en el mismo lugar.
- Un enlace propio por perfil, fácil de compartir por WhatsApp.
- Funciona bien en un teléfono barato con conexión lenta.

## No objetivos

- Buscar por nombre (paso 2; el SRI solo permite buscar por número).
- Datos de contratos públicos en el perfil (paso 2).
- Historial, cuentas de usuario, guardar búsquedas en el servidor.

## Lo que haría fracasar la página aunque funcione

- Que parezca acusar: las marcas de "empresa fantasma" y "transacciones
  inexistentes" se presentan como hallazgos del SRI, con su fuente.
- Que se necesite saber qué es un "régimen" o "agente de retención" para
  entenderla.
- Que un error (SRI caído, número mal escrito) deje al usuario sin saber qué
  hacer.

## Enfoques considerados

1. **Página estática + API en vivo existente (elegido).** Igual que
   `/datos/`: un HTML en `public/ruc/` que llama a `/api/sri/taxpayers/:ruc`.
   Sin cambios de infraestructura, con la caché y el modo `stale` que ya existen.
2. Páginas generadas en el servidor por RUC (mejor vista previa al compartir en
   WhatsApp). Requiere que el Worker renderice HTML; se puede añadir luego.
3. Esperar a la lista de proveedores para lanzar todo junto. Retrasa lo que ya
   se puede ofrecer.

## Diseño

**Dirección:** `ecuadorabierto.com/ruc/`, perfil en `/ruc/#/1790016919001`
(mismo patrón de rutas que compras y datos). Nueva pestaña "RUC" en la barra
inferior del teléfono y una tarjeta en la portada: "¿Quién es este negocio?".

**Búsqueda:** acepta RUC (13 dígitos) o cédula (10 dígitos, se le añade `001`).
Ignora espacios, guiones y puntos. Si el número no tiene la forma correcta, lo
dice antes de consultar ("Un RUC tiene 13 números; escribiste 11").

**Perfil, de arriba abajo:**

```
CORPORACIÓN FAVORITA C.A.                      RUC 1790016919001
[✔ Activa]  Empresa · desde 1957 (69 años)
Sin alertas del SRI
──────────────────────────────────────────────
Qué hace     Venta al por mayor de productos de consumo
Representante legal   NOMBRE (cédula …)
Locales      312 abiertos · 41 cerrados · en 24 provincias
             [Pichincha 80] [Guayas 70] …   ▸ ver todos
Obligaciones  Lleva contabilidad ⓘ · Agente de retención ⓘ ·
              Contribuyente especial ⓘ · Régimen General ⓘ
Fechas       Inicio 30/11/1957 · Actualizado 10/11/2026
──────────────────────────────────────────────
[Compartir por WhatsApp] [Copiar enlace]
Fuente: SRI, consulta pública de RUC · consultado hoy 10:15 · ver en el SRI
```

- **Estado:** insignia de color (Activo verde, Suspendido ámbar, Pasivo/
  Cancelado gris) con una frase: qué significa ese estado y, si existe, el
  motivo que da el SRI.
- **Antigüedad:** "desde 2026 (hace 3 meses)". Si tiene menos de un año, se
  dice sin alarmar: "Empresa nueva: empezó hace 3 meses".
- **Alertas:** si el SRI la marcó como empresa fantasma o con transacciones
  inexistentes, un recuadro rojo arriba que explica qué significa y que es una
  determinación del SRI.
- **Tipo:** "Persona natural" o "Empresa"/"Entidad pública" en palabras.
- **ⓘ:** cada término abre una explicación de una o dos frases.
- **Locales:** conteo por provincia como botones; la lista completa
  (nombre, dirección, abierto/cerrado, matriz) se despliega y se filtra por
  provincia.
- **Compartir:** botón de WhatsApp con texto listo ("Consulté el RUC de X en
  Ecuador Abierto: …") y copiar enlace.

**Estados de error:** número inválido (se explica cómo corregirlo), no existe
en el SRI, SRI no responde (se ofrece reintentar; si hay una copia anterior,
se muestra con la fecha). Datos viejos (`stale`) se marcan: "Datos de hace 2
días; el SRI no respondió ahora".

**Estilo:** el mismo de las otras páginas (`styles.css`, barra superior,
barra inferior en teléfono). Sin librerías nuevas.

## Para quien lo construya

- Textos de las explicaciones ⓘ (régimen General/RIMPE, contabilidad,
  retención, contribuyente especial, estados del RUC): redactarlos breves y
  neutrales.
- Diseño visual dentro del estilo existente.
- Actualizar `sitemap.xml`, `llms.txt` y el README con la nueva página.
