/* exported init, enable, disable */
const { Clutter, Gio, GLib, GObject, Pango, Shell, St } = imports.gi;
const Main = imports.ui.main;
const MessageTray = imports.ui.messageTray;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;
const ExtensionUtils = imports.misc.extensionUtils;

const Me = ExtensionUtils.getCurrentExtension();
const { SessionStore, STATE, elapsedText } = Me.imports.sessions;
const { HookServer } = Me.imports.server;

const LOG_PREFIX = '[Claude Sessions Bar]';

/** Intervalo para tirar sessões mortas e atualizar o "há N min" do menu. */
const REFRESH_SECONDS = 15;

/** Texto e classe de estilo de cada estado. */
const STATE_LABEL = {
    [STATE.WAITING]: { text: 'esperando você', style: 'csb-dot-waiting' },
    [STATE.WORKING]: { text: 'trabalhando', style: 'csb-dot-working' },
    [STATE.DONE]: { text: 'concluída', style: 'csb-dot-done' },
    [STATE.IDLE]: { text: 'parada', style: 'csb-dot-idle' },
};

/**
 * Grupos de números da barra, na ordem do Painel de Agentes do Orca. O grupo
 * que espera a pessoa usa um ícone de alerta; os outros, uma bolinha.
 */
const PANEL_GROUPS = [STATE.WAITING, STATE.WORKING, STATE.DONE, STATE.IDLE];

/** Ícone simbólico da pasta `icons/` da extensão. */
function extensionIcon(fileName, size, styleClass) {
    return new St.Icon({
        gicon: Gio.icon_new_for_string(`${Me.path}/icons/${fileName}`),
        icon_size: size,
        style_class: styleClass,
    });
}

/**
 * O CLI do Orca. No Linux, `orca` no PATH é o leitor de tela do GNOME, por isso o nome é `orca-ide`;
 * o PATH do gnome-shell nem sempre tem a pasta do shim, que o Orca cria em ~/.config/orca.
 */
function orcaCli() {
    const shim = GLib.build_filenamev([GLib.get_user_config_dir(), 'orca', 'linux-orca-cli-shim', 'orca-ide']);
    if (GLib.file_test(shim, GLib.FileTest.IS_EXECUTABLE))
        return shim;
    return GLib.find_program_in_path('orca-ide');
}

/** Arquivo .desktop que o Orca instala; o StartupWMClass dele é `orca`. */
const ORCA_DESKTOP_ID = 'orca-ide.desktop';

/** Classes de janela do Orca, para quando o GNOME não liga a janela ao .desktop. */
const ORCA_WM_CLASSES = ['orca', 'orca-ide'];

/**
 * Traz a janela do Orca para a frente. O Orca roda como cliente Wayland, e no Wayland o GNOME não
 * deixa uma janela pedir foco sozinha: o `terminal switch` troca a aba, mas a janela fica atrás. O
 * gnome-shell pode ativar a janela, porque o clique da pessoa foi nele.
 */
function raiseOrca() {
    const app = Shell.AppSystem.get_default().lookup_app(ORCA_DESKTOP_ID);
    let windows = app ? app.get_windows() : [];
    if (windows.length === 0) {
        windows = global.display.get_tab_list(0, null)
            .filter(w => ORCA_WM_CLASSES.includes((w.get_wm_class() || '').toLowerCase()));
    }
    if (windows.length > 0)
        Main.activateWindow(windows[0]);
}

/**
 * Pede ao Orca para mostrar o terminal da sessão (`orca-ide terminal switch`) e traz a janela dele
 * para a frente. Chama `onFail` com o motivo quando não há CLI ou o Orca recusa, por exemplo porque
 * o terminal já fechou.
 */
function showInOrca(handle, onFail) {
    const cli = orcaCli();
    if (!cli) {
        onFail('não achei o orca-ide');
        return;
    }
    try {
        const proc = Gio.Subprocess.new([cli, 'terminal', 'switch', '--terminal', handle],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
        proc.communicate_utf8_async(null, null, (p, result) => {
            try {
                const [, , stderr] = p.communicate_utf8_finish(result);
                if (p.get_successful()) {
                    raiseOrca();
                    return;
                }
                const code = (stderr || '').trim().split('\n')[0];
                onFail(code === 'terminal_handle_stale' ? 'o terminal da sessão já fechou' : code || 'o Orca recusou');
            } catch (e) {
                onFail(e.message);
            }
        });
    } catch (e) {
        onFail(e.message);
    }
}

/** Copia a pasta da sessão e avisa; o caminho para sessão fora do Orca ou quando o Orca não a mostra. */
function copyFolder(session, reason) {
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, session.cwd);
    const prefix = reason ? `Não abri no Orca (${reason}). ` : '';
    Main.notify('Claude Sessions Bar', `${prefix}Pasta copiada: ${session.cwd}`);
}

/** Rótulo de uma linha, cortado com reticências quando não cabe. */
function makeLabel(text, styleClass) {
    const label = new St.Label({ text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER });
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

/**
 * Notificações da extensão: uma fonte própria na bandeja de mensagens, com os
 * botões Permitir e Negar nos pedidos de permissão.
 */
class Notifier {
    constructor() {
        this._source = null;
        this._byRequest = new Map();
        this._settings = new Gio.Settings({ schema_id: 'org.gnome.desktop.notifications' });
    }

    /** Diz se o "Não perturbe" do GNOME está ligado (avisos na tela desligados). */
    _doNotDisturb() {
        return !this._settings.get_boolean('show-banners');
    }

    /** Fonte criada na primeira notificação e recriada se a bandeja a destruiu. */
    _ensureSource() {
        if (this._source)
            return this._source;
        this._source = new MessageTray.Source('Claude Sessions Bar', 'utilities-terminal-symbolic');
        this._source.connect('destroy', () => {
            this._source = null;
        });
        Main.messageTray.add(this._source);
        return this._source;
    }

    /**
     * Pedido de permissão: notificação com Permitir e Negar.
     *
     * O GNOME mostra a urgência crítica mesmo com "Não perturbe" ligado; por
     * isso ela só é usada quando os avisos estão liberados. Com "Não perturbe",
     * o pedido entra só na lista de notificações, sem aparecer na tela, e o
     * ícone laranja na barra continua indicando que há algo esperando.
     */
    request(session, request, resolve) {
        const source = this._ensureSource();
        const notification = new MessageTray.Notification(
            source,
            `${session.project}: ${request.tool} pede permissão`,
            request.detail || 'Abra o painel para ver o pedido.');
        notification.setUrgency(this._doNotDisturb()
            ? MessageTray.Urgency.NORMAL
            : MessageTray.Urgency.CRITICAL);
        notification.addAction('Permitir', () => resolve(request.id, 'allow'));
        notification.addAction('Negar', () => resolve(request.id, 'deny'));
        notification.connect('destroy', () => this._byRequest.delete(request.id));
        this._byRequest.set(request.id, notification);
        source.showNotification(notification);
    }

    /** Tira a notificação de um pedido já respondido. */
    resolved(request) {
        const notification = this._byRequest.get(request.id);
        this._byRequest.delete(request.id);
        if (notification)
            notification.destroy();
    }

    /** Aviso simples, sem botões. */
    info(title, body) {
        const source = this._ensureSource();
        const notification = new MessageTray.Notification(source, title, body);
        notification.setTransient(true);
        source.showNotification(notification);
    }

    destroy() {
        this._byRequest.clear();
        if (this._source)
            this._source.destroy();
        this._source = null;
    }
}

/**
 * Indicador do painel: ícone com o número de sessões e um menu com cada
 * sessão do Claude Code, o estado dela e os pedidos de permissão abertos.
 */
const SessionsIndicator = GObject.registerClass(
class SessionsIndicator extends PanelMenu.Button {
    _init(store, resolve) {
        super._init(0.5, 'Claude Sessions Bar');
        this._store = store;
        this._resolve = resolve;

        const box = new St.BoxLayout({ style_class: 'panel-status-indicators-box csb-panel-box' });
        this._icon = extensionIcon('sessions-symbolic.svg', 16, 'system-status-icon');
        box.add_child(this._icon);
        this._groups = {};
        for (const state of PANEL_GROUPS) {
            const group = new St.BoxLayout({ style_class: `csb-panel-group csb-panel-${state}`, visible: false });
            group.add_child(state === STATE.WAITING
                ? new St.Icon({ icon_name: 'dialog-warning-symbolic', icon_size: 12, style_class: 'csb-panel-alert', y_align: Clutter.ActorAlign.CENTER })
                : new St.Widget({ style_class: `csb-panel-dot ${STATE_LABEL[state].style}`, y_align: Clutter.ActorAlign.CENTER }));
            const count = new St.Label({ text: '', y_align: Clutter.ActorAlign.CENTER, style_class: 'csb-panel-count' });
            group.add_child(count);
            box.add_child(group);
            this._groups[state] = { group, count };
        }
        this.add_child(box);

        this.menu.box.add_style_class_name('csb-menu');
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open && this._menuDirty)
                this._rebuildMenu();
            else if (!open)
                this._store.markSeen();
        });
        this.refresh();
        this._rebuildMenu();
    }

    /**
     * Atualiza o painel; o menu só é redesenhado se estiver aberto ou quando abrir.
     *
     * invariant: o menu nunca fica vazio. O `PopupMenu.open()` do GNOME Shell
     * não abre menu sem itens, e aí o `open-state-changed` que o redesenha nunca
     * dispara. Por isso o construtor já monta o menu uma vez, e `_rebuildMenu`
     * sempre deixa ao menos um item.
     */
    refresh() {
        const counts = this._store.counts();
        for (const state of PANEL_GROUPS) {
            const { group, count } = this._groups[state];
            count.text = `${counts[state]}`;
            group.visible = counts[state] > 0;
        }
        if (counts[STATE.WAITING] > 0)
            this.add_style_class_name('csb-attention');
        else
            this.remove_style_class_name('csb-attention');
        if (this.menu.isOpen)
            this._rebuildMenu();
        else
            this._menuDirty = true;
    }

    _rebuildMenu() {
        this._menuDirty = false;
        this.menu.removeAll();
        const sessions = this._store.list();
        if (sessions.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('Nenhuma sessão do Claude Code aberta', { reactive: false });
            empty.label.add_style_class_name('csb-muted');
            this.menu.addMenuItem(empty);
            return;
        }
        const now = Date.now();
        sessions.forEach((session, index) => {
            if (index > 0)
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this.menu.addMenuItem(this._sessionItem(session, now));
            for (const request of session.pending)
                this.menu.addMenuItem(this._requestItem(request));
        });
    }

    /** Linha da sessão: estado, projeto, tempo e o último pedido ou aviso. O clique mostra a sessão no Orca, ou copia a pasta. */
    _sessionItem(session, now) {
        const item = new PopupMenu.PopupBaseMenuItem({ reactive: true, can_focus: false, style_class: 'csb-session' });
        const column = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'csb-session-column' });
        const top = new St.BoxLayout({ style_class: 'csb-session-top' });
        const state = STATE_LABEL[session.state];
        top.add_child(new St.Widget({ style_class: `csb-dot ${state.style}`, y_align: Clutter.ActorAlign.CENTER }));
        const title = makeLabel(session.project, 'csb-project');
        title.x_expand = true;
        top.add_child(title);
        top.add_child(makeLabel(`${state.text} · ${elapsedText(session.updated, now)}`, 'csb-muted'));
        column.add_child(top);

        const detail = session.notice || session.summary;
        if (detail)
            column.add_child(makeLabel(detail, 'csb-detail'));
        item.add_child(column);

        item.connect('activate', () => {
            if (session.orcaTerminal)
                showInOrca(session.orcaTerminal, reason => copyFolder(session, reason));
            else
                copyFolder(session, '');
        });
        return item;
    }

    /** Pedido de permissão aberto: o que a ferramenta quer fazer e os botões. */
    _requestItem(request) {
        const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false, style_class: 'csb-request' });
        const column = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'csb-request-column' });
        column.add_child(makeLabel(`${request.tool} pede permissão`, 'csb-request-title'));
        if (request.detail) {
            const detail = new St.Label({ text: request.detail, style_class: 'csb-command' });
            detail.clutter_text.line_wrap = true;
            column.add_child(detail);
        }
        const buttons = new St.BoxLayout({ style_class: 'csb-buttons' });
        const add = (label, decision, style) => {
            const button = new St.Button({ label, style_class: `button csb-button ${style}`, can_focus: true });
            button.connect('clicked', () => {
                this.menu.close();
                this._resolve(request.id, decision);
            });
            buttons.add_child(button);
        };
        add('Permitir', 'allow', 'csb-allow');
        if (request.canAlways)
            add('Sempre', 'always', '');
        add('Negar', 'deny', 'csb-deny');
        add('No terminal', 'terminal', '');
        column.add_child(buttons);
        item.add_child(column);
        return item;
    }
});

/** Liga o estado, o servidor, o indicador e as notificações; `disable` desfaz tudo. */
class Extension {
    enable() {
        keptStore ??= new SessionStore();
        this._store = keptStore;
        this._store.prune();
        this._notifier = new Notifier();
        const resolve = (id, decision) => this._store.resolve(id, decision);
        this._indicator = new SessionsIndicator(this._store, resolve);
        Main.panel.addToStatusArea('claude-sessions-bar', this._indicator);

        this._store.onChange = () => this._indicator.refresh();
        this._store.onEvent = event => this._onEvent(event, resolve);

        this._server = new HookServer({
            onMessage: msg => this._store?.apply(msg),
            onRequest: (msg, respond) => this._store.addRequest(msg, respond),
            onGone: id => this._store?.drop(id),
        });
        try {
            this._server.start();
        } catch (e) {
            logError(e, `${LOG_PREFIX} não foi possível abrir o socket`);
            Main.notify('Claude Sessions Bar', `Não abri o socket: ${e.message}`);
            this._server = null;
        }

        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, REFRESH_SECONDS, () => {
            if (this._store.prune() === 0)
                this._indicator.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    /** Pedido novo notifica com botões; fim de trabalho e pedido de atenção avisam sem botões. */
    _onEvent(event, resolve) {
        try {
            if (event.type === 'request')
                this._notifier.request(event.session, event.request, resolve);
            else if (event.type === 'resolved')
                this._notifier.resolved(event.request);
            else if (event.type === 'finished')
                this._notifier.info(`${event.session.project}: o Claude terminou`, event.session.summary || '');
            else if (event.type === 'attention')
                this._notifier.info(`${event.session.project}: o Claude espera você`, event.session.notice || '');
        } catch (e) {
            logError(e, `${LOG_PREFIX} notificação`);
        }
    }

    /**
     * Devolve os pedidos abertos ao terminal antes de fechar o socket, e só então desmonta o resto.
     * As sessões ficam em `keptStore`: o GNOME desliga a extensão a cada bloqueio de tela, e uma
     * sessão parada só mandaria notícia de novo quando a pessoa voltasse a falar com ela.
     */
    disable() {
        if (this._timer) {
            GLib.Source.remove(this._timer);
            this._timer = 0;
        }
        if (this._store) {
            this._store.onEvent = () => {};
            this._store.onChange = () => {};
            this._store.releasePending();
            this._store = null;
        }
        if (this._server) {
            this._server.stop();
            this._server = null;
        }
        if (this._notifier) {
            this._notifier.destroy();
            this._notifier = null;
        }
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}

let extension = null;

/**
 * Sessões guardadas entre `disable` e `enable`. O GNOME não recarrega o código da extensão ao
 * desligá-la e ligá-la de novo, então este valor sobrevive ao bloqueio de tela; some só ao sair da
 * sessão do GNOME.
 */
let keptStore = null;

function init() {
    extension = new Extension();
}

function enable() {
    extension.enable();
}

function disable() {
    extension.disable();
}
