# Claude Sessions Bar

Extensão do GNOME Shell que mostra na barra superior as sessões do Claude Code abertas na máquina. Pelo menu, você permite ou nega os pedidos de permissão sem voltar ao terminal.

Projeto independente. Não tem ligação com a Anthropic.

## O que faz

- Mostra na barra um ícone com o número de sessões. O ícone fica laranja quando alguma sessão espera você.
- Mostra no menu cada sessão, com o estado (esperando você, trabalhando ou parada), o projeto e o último pedido.
- Mostra cada pedido de permissão com o comando e os botões **Permitir**, **Sempre**, **Negar** e **No terminal**.
- Avisa quando o Claude termina ou pede permissão. Respeita o "Não perturbe" do GNOME.
- Se a extensão estiver desligada ou ninguém responder em 5 minutos, o Claude Code pergunta no terminal, como sempre.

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

## Licença

MIT
