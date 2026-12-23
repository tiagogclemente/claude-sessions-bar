# Claude Sessions Bar

Extensão do GNOME Shell que mostra na barra superior as sessões do Claude Code abertas na máquina. Pelo menu, você permite ou nega os pedidos de permissão sem voltar ao terminal.

Projeto independente. Não tem ligação com a Anthropic.

## O que faz

- Mostra na barra quantas sessões há em cada estado, como o Painel de Agentes do Orca:
  - alerta laranja: esperando você;
  - bolinha amarela: trabalhando;
  - bolinha verde: concluída, e você ainda não viu;
  - bolinha cinza: parada.
- Só aparece o estado que tem sessão. Uma sessão concluída passa a parada quando você fecha o menu.
- Mostra no menu cada sessão, com o estado, o projeto e o último pedido.
- No clique numa sessão aberta no Orca, pede ao Orca para mostrar o terminal dela (`orca-ide terminal switch`). Fora do Orca, ou se o terminal já fechou, copia a pasta da sessão e avisa.
- Mostra cada pedido de permissão com o comando e os botões **Permitir**, **Sempre**, **Negar** e **No terminal**.
- Avisa quando o Claude termina ou pede permissão. Respeita o "Não perturbe" do GNOME.
- Se a extensão estiver desligada ou ninguém responder em 5 minutos, o Claude Code pergunta no terminal, como sempre.
- Ao bloquear a tela, o GNOME desliga a extensão. Os pedidos abertos voltam ao terminal, e as sessões continuam na lista depois do desbloqueio. Depois de sair e entrar de novo no GNOME, cada sessão volta à lista no próximo evento dela.

## Requisitos

- GNOME Shell 42, 43 ou 44.
- Python 3.
- Claude Code com suporte a hooks.

## Instalar

```sh
./install.sh                    # perfil em uso: $CLAUDE_CONFIG_DIR ou ~/.claude
./install.sh a/settings.json b/settings.json   # outros perfis
```

O instalador faz três coisas:

1. Copia a extensão para `~/.local/share/gnome-shell/extensions/`.
2. Copia o hook para `~/.local/share/claude-sessions-bar/`.
3. Registra o hook no `settings.json` do Claude Code e guarda uma cópia do arquivo antes.

No Wayland, saia e entre de novo na sessão para o GNOME carregar a extensão. Reinicie as sessões do Claude Code que já estavam abertas.

Para desinstalar, rode `./uninstall.sh` com os mesmos caminhos usados na instalação.

## Como funciona

O Claude Code chama `hook/csb-hook.py` em cada evento. O hook manda uma linha JSON à extensão pelo socket `$XDG_RUNTIME_DIR/claude-sessions-bar.sock`. O socket só aceita processos do mesmo usuário.

No pedido de permissão, o hook espera a resposta do painel e a devolve ao Claude Code. Para ajustar o tempo de espera, use `CSB_PERMISSION_TIMEOUT` (padrão: 300 segundos).

## Testes

```sh
python3 -m unittest discover -s tests -p 'test_*.py'   # hook e instalador
gjs -m tests/server.test.js                            # protocolo pelo socket real
tests/nested-shell.sh                                  # extensão num gnome-shell headless isolado
```

## Fluxo de ramos e CI

O trabalho segue a esteira `feature/*` → `staging` → `main`:

1. Abra o PR do ramo de trabalho para `staging`.
2. Quando `staging` estiver pronta, abra o PR de `staging` para `main`.

A `main` só aceita PR vindo de `staging`, e o job `fluxo-de-branch` reprova qualquer outra origem.

O workflow `CI` roda em todo PR e em cada push para `staging` e `main`:

| Job | O que confere |
|---|---|
| `fluxo-de-branch` | Se o PR para `main` vem de `staging`. |
| `lint` | shellcheck, compilação do Python e do JavaScript, e `metadata.json`. |
| `testes-python` | Hook e instalador no Python 3.11, 3.12 e 3.13. |
| `protocolo-gjs` | Conversa do hook com a extensão pelo socket, no gjs do Debian 12. |
| `gnome-shell` | Extensão num gnome-shell 43 headless, com o "Não perturbe" desligado e ligado. |
| `segredos` | gitleaks no código e no histórico. Antes, um autoteste confere se a varredura pega um segredo plantado. |
| `empacotar` | Zip da extensão. Na `main`, o zip fica guardado como artefato. |

O workflow `Code review (Claude)` revisa PRs para `staging` e `main` que não estão em rascunho. O resultado é só um sinal e não bloqueia o merge. Ele precisa do segredo `ANTHROPIC_API_KEY` no repositório. Sem esse segredo, o job avisa e termina sem revisar.

## Licença

MIT
