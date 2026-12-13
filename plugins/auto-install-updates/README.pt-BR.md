# Instalação automática de atualizações

O Token Monitor baixa uma atualização sozinho quando a verificação automática está ativa, mas nunca a instala por você: `autoUpdater.autoDownload` e `autoInstallOnAppQuit` são `false`, então sair do app também não instala, e o pacote baixado fica em `%LOCALAPPDATA%\token-monitor-updater\pending\` esperando um clique na pílula da barra de título que quem usa a bandeja nunca faz.

Este plugin dá esse clique conforme uma política. Ele usa o caminho de instalação do próprio app (`window.tokenMonitor.installAppUpdate()` → `quitAndInstall(true, true)`: instalação silenciosa, reinício automático), sem substituir nenhum código do app.

## Comportamento

| Estado do host | Ação |
| --- | --- |
| Sem atualização, ou ainda não baixada | Aguarda e mostra o estado do host |
| Baixada e a condição satisfeita | Inicia a contagem (60 s por padrão, 0 permitido), notifica e instala |
| Entrada de usuário durante a contagem | Cancela esta tentativa e reinicia o relógio de inatividade |
| `installRetryBlocked` (tentativa esgotada) | Para de tentar e pede reinício do app |
| Instalação pedida mas o processo não sai em 90 s | Conta como falha e espera 60 min |

A verificação ocorre a cada 15 s e também escuta o `appUpdate:push` do host, então um download concluído é tratado na hora.

## Condições

| Gatilho | Significado |
| --- | --- |
| Quando ocioso (padrão) | Instala após o app ficar sem entrada pelos minutos de inatividade (10 por padrão). A janela na bandeja conta como ociosa. |
| Dentro de uma janela diária | Instala apenas entre a hora inicial e final (03:00–06:00 por padrão); horas iguais significam o dia todo. |
| Assim que baixar | Instala ao fim da contagem sempre que um download termina. |

Mais dois interruptores: notificar antes de reiniciar (ligado) e aguardar com sessão em execução (desligado — reiniciar o painel não interrompe a ferramenta de IA que gera a sessão).

O cartão oferece **Instalar agora** (contagem de 5 s, cancelável) e **Adiar 1 h**.

## Instalação

Importe esta pasta, ou o `.tmplugin` gerado, em **Configurações → Plugins → Instalar do arquivo**, revise, ative e mantenha pelo menos uma colocação (Início ou página do plugin).

## Limites

- O plugin ativa quando uma de suas views é montada. Removê-la de todas as colocações o interrompe; o host não mantém thread de fundo para plugin sem UI.
- Só a janela principal instala: a ponte de instalação existe no preload da janela principal, não nos renderers de notch, bandeja ou dock. Nessas janelas o cartão diz isso.
- Ele não baixa nada. O download continua sob a verificação automática do host; o plugin só age depois que o pacote está baixado.
- Ele não contorna as proteções do host: `installBusy`, `installRetryBlocked` e tentativa esgotada são respeitados.

## Dados

Apenas duas chaves de `localStorage`: `tmai.snoozeUntil` e `tmai.lastInstallAt`. Sem arquivos, rede ou processo de fundo.

## Licença

MIT, ver [LICENSE](LICENSE). Autor: RainShade.
