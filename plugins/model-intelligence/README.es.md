# Evaluación de modelos

Compara puntuaciones y precios de API en el panel, o filtra por los modelos usados en el dispositivo y el periodo seleccionados. Incluye consulta sin conexión y actualización manual.

![Página de Evaluación de modelos en el panel](assets/dashboard.png)

Ejemplo de interfaz. Las puntuaciones y los precios se actualizan con el feed publicado.

## Instalación y compatibilidad

Se requiere una versión de Token Monitor posterior a la 0.109.0. Usa la aplicación de escritorio con pestañas de complementos, iconos de modelos y los siete períodos de uso. Importa el archivo `.tmplugin` o la carpeta completa en Ajustes → Complementos.

Activa el complemento en Ajustes. Selecciona un punto o un nombre para elegir el modelo A. Para elegir el modelo B, pulsa **+ B** en su fila o usa el menú desplegable del panel de comparación. El historial se coteja localmente y no se envía. Se omiten modelos sin puntuación o sin coincidencia clara.

## Cómo leer la clasificación

Se destaca la mejor puntuación de cada columna, incluidos los empates. El mapa de calor usa la posición en cada columna. Un guion indica que falta la puntuación. El historial conserva hasta 90 fechas de publicación (UTC) observadas en este dispositivo. El gráfico requiere dos fechas y no recupera datos anteriores a la instalación.

El precio en USD por millón de tokens pondera entrada y salida. Excluye suscripciones, caché y descuentos. La página visible consulta GitHub cada hora. Abre las fuentes bajo la clasificación para actualizar sin clave de API.

Compara hasta cinco modelos, busca alternativas más baratas y consulta el historial local de precios y puntuaciones. La estimación usa los tokens de salida y caché registrados. Sin tarifa de caché se usa la de entrada.

---

Artificial Analysis · Design Arena via [OpenRouter](https://openrouter.ai/rankings) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · [models.dev](https://models.dev/api.json) (MIT) · [Methodology & attribution](README.md#sources)
