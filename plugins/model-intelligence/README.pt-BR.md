# Avaliação de modelos

Compare pontuações e preços de API no painel ou filtre pelos modelos usados no dispositivo e no período selecionados. Consulte dados offline ou atualize manualmente.

![Página Avaliação de modelos no painel](assets/dashboard.png)

Exemplo de interface. As pontuações e os preços são atualizados com o feed publicado.

## Instalação e compatibilidade

É necessário usar uma versão do Token Monitor superior à 0.109.0. Use a versão para computador com abas de plugins, ícones de modelos e os sete períodos de uso. Importe o arquivo `.tmplugin` ou a pasta completa em Configurações → Plugins.

Ative o plugin nas configurações. Selecione um ponto ou nome para definir o modelo A. Para escolher o modelo B, clique em **+ B** na linha correspondente ou use a lista suspensa do painel de comparação. O histórico é analisado localmente, sem envio. Modelos sem pontuação ou identificação clara são omitidos.

## Como ler a classificação

A melhor pontuação de cada coluna é destacada, incluindo empates. O mapa de calor usa a posição em cada coluna. Um traço indica ausência de pontuação. O histórico guarda até 90 datas de publicação (UTC) observadas no dispositivo. O gráfico requer duas datas e não recupera dados anteriores à instalação.

O preço em dólares por milhão de tokens pondera entrada e saída. Exclui assinaturas, cache e descontos. A página visível consulta o GitHub a cada hora. Abra as fontes abaixo do ranking para atualizar sem chave de API.

Compare até cinco modelos, encontre alternativas mais baratas e consulte o histórico local de preços e pontuações. A estimativa usa os tokens de saída e cache registrados. Sem tarifa de cache, usa-se a de entrada.

---

Artificial Analysis · Design Arena via [OpenRouter](https://openrouter.ai/rankings) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · [models.dev](https://models.dev/api.json) (MIT) · [Methodology & attribution](README.md#sources)
