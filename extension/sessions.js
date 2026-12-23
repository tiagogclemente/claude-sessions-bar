/* exported SessionStore, STATE, pidAlive, projectName, elapsedText */
const { GLib } = imports.gi;

/**
 * Estados de uma sessão, na ordem em que aparecem no menu.
 *
 * Seguem os grupos do Painel de Agentes do Orca: DONE é o turno que terminou e
 * a pessoa ainda não viu; vira IDLE quando ela fecha o menu depois de vê-lo.
 */
var STATE = {
    WAITING: 'waiting',
    WORKING: 'working',
    DONE: 'done',
    IDLE: 'idle',
};

const STATE_ORDER = { waiting: 0, working: 1, done: 2, idle: 3 };

/** Sessão sem notícia há mais tempo que isto sai do painel, mesmo sem pid conhecido. */
const STALE_MS = 12 * 60 * 60 * 1000;

/** Diz se o processo ainda existe, olhando /proc. */
function pidAlive(pid) {
    return GLib.file_test(`/proc/${pid}`, GLib.FileTest.EXISTS);
}

/** O handle de terminal do Orca que o hook manda: "term_" e um id. */
var ORCA_HANDLE = /^term_[A-Za-z0-9-]{1,80}$/;

/** Nome curto do projeto: a última pasta do caminho de trabalho da sessão. */
function projectName(cwd) {
    if (!cwd)
        return 'sessão sem pasta';
    const parts = cwd.split('/').filter(p => p.length > 0);
    return parts.length > 0 ? parts[parts.length - 1] : cwd;
}

/** Tempo desde a última mudança, em texto curto ("agora", "há 3 min", "há 2 h"). */
function elapsedText(fromMs, nowMs) {
    const seconds = Math.max(0, Math.round((nowMs - fromMs) / 1000));
    if (seconds < 45)
        return 'agora';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60)
        return `há ${minutes} min`;
    return `há ${Math.round(minutes / 60)} h`;
}

/**
 * Estado das sessões do Claude Code, montado a partir dos eventos do hook.
 *
 * Não depende da interface do GNOME Shell, para ser testado com gjs puro.
 * Quem usa assina `onChange` e `onEvent`: o primeiro avisa que o menu precisa
 * ser redesenhado; o segundo avisa o que merece notificação.
 */
var SessionStore = class SessionStore {
    /**
     * @param {object} [options]
     * @param {() => number} [options.now] relógio em milissegundos
     * @param {(pid: number) => boolean} [options.isAlive] diz se o processo existe
     */
    constructor({ now = () => Date.now(), isAlive = pidAlive } = {}) {
        this._now = now;
        this._isAlive = isAlive;
        this._sessions = new Map();
        this._nextRequestId = 1;
        this.onChange = () => {};
        this.onEvent = () => {};
    }

    /** Sessões em ordem: esperando a pessoa, trabalhando, concluídas e paradas; as mais recentes antes. */
    list() {
        return [...this._sessions.values()].sort((a, b) =>
            STATE_ORDER[a.state] - STATE_ORDER[b.state] || b.updated - a.updated);
    }

    /** Quantas sessões esperam a pessoa agora. */
    get waitingCount() {
        return this.list().filter(s => s.state === STATE.WAITING).length;
    }

    /** Quantas sessões há em cada estado, para os números da barra. */
    counts() {
        const counts = { waiting: 0, working: 0, done: 0, idle: 0 };
        for (const session of this._sessions.values())
            counts[session.state]++;
        return counts;
    }

    /**
     * A pessoa viu o menu: as sessões concluídas passam a paradas.
     *
     * @returns {number} quantas sessões mudaram
     */
    markSeen() {
        let changed = 0;
        for (const session of this._sessions.values()) {
            if (session.state === STATE.DONE) {
                session.state = STATE.IDLE;
                changed++;
            }
        }
        if (changed > 0)
            this.onChange();
        return changed;
    }

    /** Sessão do id, criada na primeira notícia dela. */
    _session(msg) {
        let session = this._sessions.get(msg.session_id);
        if (!session) {
            session = {
                id: msg.session_id,
                cwd: msg.cwd || '',
                project: projectName(msg.cwd),
                pid: null,
                orcaTerminal: '',
                state: STATE.IDLE,
                summary: '',
                notice: '',
                pending: [],
                updated: this._now(),
            };
            this._sessions.set(msg.session_id, session);
        }
        if (msg.cwd && msg.cwd !== session.cwd) {
            session.cwd = msg.cwd;
            session.project = projectName(msg.cwd);
        }
        if (Number.isInteger(msg.pid) && msg.pid > 1)
            session.pid = msg.pid;
        if (typeof msg.orca_terminal === 'string' && ORCA_HANDLE.test(msg.orca_terminal))
            session.orcaTerminal = msg.orca_terminal;
        session.updated = this._now();
        return session;
    }

    /** Estado depois que os pedidos pendentes mudam. */
    _settle(session, fallback) {
        session.state = session.pending.length > 0 ? STATE.WAITING : fallback;
    }

    /**
     * Aplica um evento comum do hook (tudo, menos o pedido de permissão que espera resposta).
     *
     * @param {object} msg mensagem do protocolo, como o hook manda
     */
    apply(msg) {
        if (!msg || typeof msg.session_id !== 'string' || msg.session_id.length === 0)
            return;
        if (msg.event === 'SessionEnd') {
            this._end(msg.session_id);
            return;
        }
        const session = this._session(msg);
        const before = session.state;
        switch (msg.event) {
        case 'SessionStart':
            session.notice = '';
            this._settle(session, STATE.IDLE);
            break;
        case 'UserPromptSubmit':
            session.summary = msg.prompt || '';
            session.notice = '';
            this._settle(session, STATE.WORKING);
            break;
        case 'PostToolUse':
            session.notice = '';
            this._settle(session, STATE.WORKING);
            break;
        case 'PermissionRequest':
            session.notice = msg.tool ? `${msg.tool}: ${msg.detail || ''}` : '';
            session.state = STATE.WAITING;
            break;
        case 'Notification':
            if (msg.kind === 'idle_prompt') {
                this._settle(session, before === STATE.DONE ? STATE.DONE : STATE.IDLE);
            } else {
                session.notice = msg.text || '';
                session.state = STATE.WAITING;
            }
            break;
        case 'Stop':
            session.notice = '';
            this._settle(session, STATE.DONE);
            break;
        default:
            return;
        }
        this.onChange();
        if (before === STATE.WORKING && session.state === STATE.DONE)
            this.onEvent({ type: 'finished', session });
        else if (before !== STATE.WAITING && session.state === STATE.WAITING && session.pending.length === 0)
            this.onEvent({ type: 'attention', session });
    }

    /**
     * Registra um pedido de permissão que espera a resposta da pessoa.
     *
     * @param {object} msg mensagem do protocolo
     * @param {(decision: string) => void} respond devolve a resposta ao hook
     * @returns {number} id do pedido
     */
    addRequest(msg, respond) {
        const session = this._session(msg);
        const request = {
            id: this._nextRequestId++,
            sessionId: session.id,
            tool: msg.tool || 'ferramenta',
            detail: msg.detail || '',
            canAlways: msg.can_always === true,
            respond,
        };
        session.pending.push(request);
        session.notice = '';
        session.state = STATE.WAITING;
        this.onChange();
        this.onEvent({ type: 'request', session, request });
        return request.id;
    }

    /** Pedido do id, com a sessão dele. */
    _findRequest(requestId) {
        for (const session of this._sessions.values()) {
            const request = session.pending.find(r => r.id === requestId);
            if (request)
                return { session, request };
        }
        return null;
    }

    /**
     * Responde um pedido: "allow", "always", "deny" ou "terminal".
     *
     * @returns {boolean} se o pedido ainda existia
     */
    resolve(requestId, decision) {
        const found = this._findRequest(requestId);
        if (!found)
            return false;
        const { session, request } = found;
        session.pending = session.pending.filter(r => r !== request);
        session.updated = this._now();
        this._settle(session, decision === 'terminal' ? STATE.WAITING : STATE.WORKING);
        if (decision === 'terminal')
            session.notice = `${request.tool}: responda no terminal`;
        try {
            request.respond(decision);
        } finally {
            this.onChange();
            this.onEvent({ type: 'resolved', session, request });
        }
        return true;
    }

    /** Tira um pedido cujo hook foi embora (tempo esgotado ou sessão interrompida). */
    drop(requestId) {
        const found = this._findRequest(requestId);
        if (!found)
            return;
        const { session, request } = found;
        session.pending = session.pending.filter(r => r !== request);
        this._settle(session, STATE.WAITING);
        session.notice = `${request.tool}: veja o terminal`;
        this.onChange();
        this.onEvent({ type: 'resolved', session, request });
    }

    /** Fim da sessão: devolve os pedidos ao terminal e tira a sessão. */
    _end(sessionId) {
        const session = this._sessions.get(sessionId);
        if (!session)
            return;
        this._sessions.delete(sessionId);
        for (const request of session.pending) {
            try {
                request.respond('terminal');
            } catch (e) {
                logError(e, '[Claude Sessions Bar] resposta a pedido de sessão encerrada');
            }
            this.onEvent({ type: 'resolved', session, request });
        }
        this.onChange();
    }

    /** Tira as sessões cujo processo morreu ou que estão sem notícia há muito tempo. */
    prune() {
        const now = this._now();
        const gone = this.list().filter(s =>
            s.pending.length === 0 &&
            ((s.pid && !this._isAlive(s.pid)) || now - s.updated > STALE_MS));
        for (const session of gone)
            this._end(session.id);
        return gone.length;
    }

    /** Tira a sessão a pedido da pessoa. */
    forget(sessionId) {
        this._end(sessionId);
    }

    /**
     * Devolve os pedidos abertos ao terminal e mantém as sessões. O GNOME desliga as extensões ao
     * bloquear a tela; o socket fecha, então nenhum pedido pode ficar esperando um clique.
     *
     * @returns {number} quantos pedidos voltaram ao terminal
     */
    releasePending() {
        let released = 0;
        for (const session of this._sessions.values()) {
            const pending = session.pending;
            if (pending.length === 0)
                continue;
            session.pending = [];
            session.notice = `${pending[pending.length - 1].tool}: veja o terminal`;
            this._settle(session, STATE.WAITING);
            for (const request of pending) {
                try {
                    request.respond('terminal');
                } catch (e) {
                    logError(e, '[Claude Sessions Bar] resposta a pedido ao desligar');
                }
                released++;
            }
        }
        if (released > 0)
            this.onChange();
        return released;
    }

    /** Devolve todos os pedidos ao terminal e tira todas as sessões. */
    clear() {
        for (const id of [...this._sessions.keys()])
            this._end(id);
    }
};
