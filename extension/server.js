/* exported HookServer, defaultSocketPath, SOCKET_NAME */
const { Gio, GLib } = imports.gi;

var SOCKET_NAME = 'claude-sessions-bar.sock';

/** Maior linha aceita de um hook; acima disso a conexão é fechada sem resposta. */
const MAX_LINE = 256 * 1024;

const PROTOCOL_VERSION = 1;

/** Socket na pasta de runtime da pessoa, que só ela lê (0700). */
function defaultSocketPath() {
    return GLib.build_filenamev([GLib.get_user_runtime_dir(), SOCKET_NAME]);
}

/**
 * Servidor do socket Unix que recebe os eventos do hook do Claude Code.
 *
 * Cada conexão traz uma linha JSON. Um evento comum recebe `{}` e a conexão
 * fecha. Um pedido de permissão (`blocking: true`) fica aberto até a pessoa
 * responder: `onRequest` recebe a mensagem, uma função que devolve a decisão
 * ao hook e outra para avisar que o hook foi embora.
 *
 * Só aceita conexões de processos da mesma pessoa (credenciais do socket).
 */
var HookServer = class HookServer {
    /**
     * @param {object} handlers
     * @param {(msg: object) => void} handlers.onMessage evento comum
     * @param {(msg: object, respond: (decision: string) => void) => number} handlers.onRequest
     *        pedido de permissão; devolve o id do pedido
     * @param {(requestId: number) => void} handlers.onGone o hook do pedido fechou a conexão
     * @param {string} [path] caminho do socket
     */
    constructor({ onMessage, onRequest, onGone }, path = defaultSocketPath()) {
        this._onMessage = onMessage;
        this._onRequest = onRequest;
        this._onGone = onGone;
        this._path = path;
        this._service = null;
        this._cancellable = null;
        this._connections = new Set();
        this._uid = new Gio.Credentials().get_unix_user();
    }

    get path() {
        return this._path;
    }

    /** Abre o socket; um arquivo velho de outra execução é apagado antes. */
    start() {
        this._removeStaleSocket();
        this._cancellable = new Gio.Cancellable();
        this._service = new Gio.SocketService();
        this._service.add_address(
            Gio.UnixSocketAddress.new(this._path),
            Gio.SocketType.STREAM,
            Gio.SocketProtocol.DEFAULT,
            null);
        Gio.File.new_for_path(this._path).set_attribute_uint32(
            'unix::mode', 0o600, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        this._service.connect('incoming', (_service, connection) => {
            this._accept(connection);
            return true;
        });
        this._service.start();
    }

    /** Fecha o socket e todas as conexões; os hooks pendentes voltam ao terminal. */
    stop() {
        if (this._cancellable)
            this._cancellable.cancel();
        for (const connection of this._connections)
            this._close(connection);
        this._connections.clear();
        if (this._service) {
            this._service.stop();
            this._service.close();
            this._service = null;
        }
        GLib.unlink(this._path);
    }

    /** Apaga o socket velho, se nenhum processo responde nele. */
    _removeStaleSocket() {
        if (!GLib.file_test(this._path, GLib.FileTest.EXISTS))
            return;
        const client = new Gio.SocketClient();
        try {
            const connection = client.connect(Gio.UnixSocketAddress.new(this._path), null);
            connection.close(null);
            throw new Error(`outro processo já atende em ${this._path}`);
        } catch (e) {
            if (e.message && e.message.startsWith('outro processo'))
                throw e;
            GLib.unlink(this._path);
        }
    }

    /** Confere quem conectou e lê a linha do evento. */
    _accept(connection) {
        try {
            const credentials = connection.get_socket().get_credentials();
            if (credentials.get_unix_user() !== this._uid) {
                connection.close(null);
                return;
            }
        } catch (e) {
            logError(e, '[Claude Sessions Bar] credenciais do socket');
            connection.close(null);
            return;
        }
        this._connections.add(connection);
        const input = new Gio.DataInputStream({
            base_stream: connection.get_input_stream(),
            close_base_stream: false,
        });
        input.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (stream, result) => {
            let line = null;
            try {
                [line] = stream.read_line_finish_utf8(result);
            } catch (e) {
                this._close(connection);
                return;
            }
            this._handleLine(connection, input, line);
        });
    }

    /** Trata a linha lida: evento comum responde já; pedido de permissão espera. */
    _handleLine(connection, input, line) {
        let msg = null;
        try {
            if (line === null || line.length > MAX_LINE)
                throw new Error('linha vazia ou grande demais');
            msg = JSON.parse(line);
            if (!msg || msg.v !== PROTOCOL_VERSION || typeof msg.event !== 'string')
                throw new Error('mensagem fora do protocolo');
        } catch (e) {
            this._close(connection);
            return;
        }

        if (msg.event === 'PermissionRequest' && msg.blocking === true) {
            this._holdRequest(connection, input, msg);
            return;
        }
        try {
            this._onMessage(msg);
        } catch (e) {
            logError(e, '[Claude Sessions Bar] evento do hook');
        }
        this._reply(connection, {});
    }

    /**
     * Mantém a conexão aberta até a resposta da pessoa ou até o hook ir embora.
     *
     * A leitura de um byte só termina quando o hook fecha a conexão (tempo
     * esgotado, sessão interrompida) ou quando a extensão desliga e cancela a
     * leitura, o que chega como erro e é esperado; nos dois casos o pedido sai
     * do painel e o Claude Code pergunta no terminal. Depois de uma resposta a
     * conexão fecha e a leitura também falha, também sem ser erro.
     */
    _holdRequest(connection, input, msg) {
        let answered = false;
        let requestId = null;
        const respond = decision => {
            if (answered)
                return;
            answered = true;
            this._reply(connection, { decision });
        };
        try {
            requestId = this._onRequest(msg, respond);
        } catch (e) {
            logError(e, '[Claude Sessions Bar] pedido de permissão');
            respond('terminal');
            return;
        }
        input.read_bytes_async(1, GLib.PRIORITY_DEFAULT, this._cancellable, (stream, result) => {
            try {
                stream.read_bytes_finish(result);
            } catch (e) {
                if (!answered && !e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    logError(e, '[Claude Sessions Bar] leitura do pedido');
            }
            if (!answered) {
                answered = true;
                this._close(connection);
                this._onGone(requestId);
            }
        });
    }

    /**
     * Escreve uma linha JSON e fecha a conexão.
     *
     * Se o hook foi embora entre a pergunta e a resposta, a escrita falha e a
     * conexão só é fechada; quem respondeu não recebe exceção. Hook que foi
     * embora (pipe quebrado) é esperado: ele desiste depois de esperar pouco, o
     * que acontece com o GNOME Shell ocupado, por exemplo ao iniciar. Só outro
     * erro vai para o log.
     */
    _reply(connection, body) {
        try {
            const bytes = new GLib.Bytes(new TextEncoder().encode(`${JSON.stringify(body)}\n`));
            connection.get_output_stream().write_bytes(bytes, null);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.BROKEN_PIPE))
                logError(e, '[Claude Sessions Bar] resposta ao hook');
        }
        this._close(connection);
    }

    /** Fecha a conexão e a esquece; fechar uma conexão já fechada não é erro. */
    _close(connection) {
        this._connections.delete(connection);
        if (!connection.is_closed())
            connection.close(null);
    }
};
