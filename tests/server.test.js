/**
 * Teste de ponta a ponta do protocolo, sem o GNOME Shell: o servidor e o
 * estado da extensão rodam em gjs, e o hook Python de verdade conversa com
 * eles pelo socket. Rodar com `gjs -m tests/server.test.js` a partir da raiz.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

const root = GLib.path_get_dirname(GLib.path_get_dirname(System.programPath));
imports.searchPath.unshift(GLib.build_filenamev([root, 'extension']));
const { HookServer } = imports.server;
const { SessionStore, STATE } = imports.sessions;

const HOOK = GLib.build_filenamev([root, 'hook', 'csb-hook.py']);
const tmpDir = GLib.dir_make_tmp('csb-test-XXXXXX');
const SOCKET = GLib.build_filenamev([tmpDir, 'csb.sock']);

let failures = 0;

/** Registra uma verificação; o processo sai com 1 se alguma falhar. */
function check(condition, label) {
    print(`${condition ? 'ok  ' : 'FALHOU'} ${label}`);
    if (!condition)
        failures++;
}

/** Roda o hook com o evento na entrada; resolve com a saída e o código. */
function runHook(event, env = {}) {
    return new Promise(resolve => {
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
        });
        launcher.setenv('CSB_SOCKET', env.socket ?? SOCKET, true);
        if (env.timeout)
            launcher.setenv('CSB_PERMISSION_TIMEOUT', String(env.timeout), true);
        if (env.orcaTerminal)
            launcher.setenv('ORCA_TERMINAL_HANDLE', env.orcaTerminal, true);
        else
            launcher.unsetenv('ORCA_TERMINAL_HANDLE');
        const proc = launcher.spawnv(['python3', '-I', HOOK]);
        const started = GLib.get_monotonic_time();
        proc.communicate_utf8_async(JSON.stringify(event), null, (p, res) => {
            const [, stdout] = p.communicate_utf8_finish(res);
            resolve({
                stdout: stdout || '',
                status: p.get_exit_status(),
                ms: (GLib.get_monotonic_time() - started) / 1000,
            });
        });
    });
}

/** Espera alguns milissegundos sem travar o laço de eventos. */
function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

const store = new SessionStore({ isAlive: () => true });
const events = [];
store.onEvent = e => events.push(e.type);
let nextDecision = 'allow';
const gone = [];

const server = new HookServer({
    onMessage: msg => store.apply(msg),
    onRequest: (msg, respond) => {
        const id = store.addRequest(msg, respond);
        if (nextDecision)
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                store.resolve(id, nextDecision);
                return GLib.SOURCE_REMOVE;
            });
        return id;
    },
    onGone: id => {
        gone.push(id);
        store.drop(id);
    },
}, SOCKET);

const base = { session_id: 's1', cwd: '/home/x/projeto-a', transcript_path: '/tmp/t.jsonl' };
const bash = { ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } };

async function main() {
    const noServer = await runHook({ ...base, hook_event_name: 'SessionStart' }, { socket: `${tmpDir}/nada.sock` });
    check(noServer.status === 0 && noServer.stdout === '', 'sem extensão: hook sai 0, sem saída');
    check(noServer.ms < 1500, `sem extensão: hook não demora (${Math.round(noServer.ms)} ms)`);

    const blockedNoServer = await runHook(bash, { socket: `${tmpDir}/nada.sock` });
    check(blockedNoServer.stdout === '', 'sem extensão: permissão volta ao terminal');

    server.start();
    check(GLib.file_test(SOCKET, GLib.FileTest.EXISTS), 'servidor cria o socket');

    await runHook({ ...base, hook_event_name: 'SessionStart', source: 'startup' });
    check(store.list().length === 1 && store.list()[0].project === 'projeto-a', 'SessionStart cria a sessão');
    check(store.list()[0].state === STATE.IDLE, 'sessão nova fica parada');
    check(store.list()[0].orcaTerminal === '', 'sessão fora do Orca não tem terminal do Orca');

    await runHook({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'corrija o teste' }, { orcaTerminal: 'term_abc-123' });
    check(store.list()[0].orcaTerminal === 'term_abc-123', 'sessão aberta no Orca guarda o terminal, para o clique mostrá-la');
    check(store.list()[0].state === STATE.WORKING && store.list()[0].summary === 'corrija o teste', 'UserPromptSubmit: trabalhando, com o pedido');

    nextDecision = 'allow';
    let out = await runHook(bash);
    let parsed = JSON.parse(out.stdout || '{}');
    check(parsed.hookSpecificOutput?.decision?.behavior === 'allow', 'Permitir devolve behavior allow');
    check(store.list()[0].state === STATE.WORKING, 'depois de Permitir: trabalhando');

    nextDecision = 'deny';
    out = await runHook(bash);
    parsed = JSON.parse(out.stdout || '{}');
    check(parsed.hookSpecificOutput?.decision?.behavior === 'deny' && parsed.hookSpecificOutput.decision.message.length > 0, 'Negar devolve deny com motivo');

    nextDecision = 'always';
    const suggestions = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm -rf build' }], behavior: 'allow', destination: 'localSettings' }];
    out = await runHook({ ...bash, permission_suggestions: suggestions });
    parsed = JSON.parse(out.stdout || '{}');
    check(JSON.stringify(parsed.hookSpecificOutput?.decision?.updatedPermissions) === JSON.stringify(suggestions), 'Sempre permitir devolve as sugestões do Claude Code');

    nextDecision = 'terminal';
    out = await runHook(bash);
    check(out.stdout === '', 'No terminal: hook sem saída');
    check(store.list()[0].state === STATE.WAITING, 'No terminal: sessão continua esperando a pessoa');

    await runHook({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    check(store.list()[0].state === STATE.WORKING, 'PostToolUse: volta a trabalhando');

    const ask = await runHook({ ...base, hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: [] } });
    check(ask.stdout === '' && ask.ms < 1500, 'AskUserQuestion não é interceptado');
    check(store.list()[0].state === STATE.WAITING, 'AskUserQuestion deixa a sessão esperando a pessoa');

    events.length = 0;
    await runHook({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'outra' });
    await runHook({ ...base, hook_event_name: 'Stop' });
    check(store.list()[0].state === STATE.DONE && events.includes('finished'), 'Stop: concluída, com aviso de fim');
    check(store.counts().done === 1 && store.counts().idle === 0, 'contagem: uma concluída');
    await runHook({ ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    check(store.list()[0].state === STATE.DONE, 'aviso de espera ociosa não apaga a concluída');
    check(store.markSeen() === 1 && store.list()[0].state === STATE.IDLE, 'pessoa viu o menu: concluída vira parada');
    check(store.counts().idle === 1 && store.counts().done === 0, 'contagem: uma parada');
    check(store.markSeen() === 0, 'ver de novo não muda nada');

    nextDecision = null;
    out = await runHook(bash, { timeout: 5 });
    check(out.stdout === '' && gone.length === 1, 'tempo esgotado: hook volta ao terminal e o pedido sai do painel');
    check(store.list()[0].pending.length === 0, 'tempo esgotado: nenhum pedido pendente');

    nextDecision = null;
    const pendingRun = runHook({ ...bash, session_id: 's2', cwd: '/home/x/projeto-b' }, { timeout: 30 });
    await sleep(600);
    check(store.waitingCount >= 1, 'pedido aberto aparece como esperando');
    await runHook({ session_id: 's2', cwd: '/home/x/projeto-b', hook_event_name: 'SessionEnd' });
    out = await pendingRun;
    check(out.stdout === '' && out.ms < 5000, 'SessionEnd devolve o pedido aberto ao terminal');
    check(!store.list().some(s => s.id === 's2'), 'SessionEnd tira a sessão');

    nextDecision = null;
    const lockedRun = runHook({ ...bash, session_id: 's3', cwd: '/home/x/projeto-c' }, { timeout: 30 });
    await sleep(600);
    const sessionsBefore = store.list().length;
    check(store.releasePending() === 1, 'bloqueio de tela: o pedido aberto volta ao terminal');
    out = await lockedRun;
    check(out.stdout === '' && out.ms < 5000, 'bloqueio de tela: o hook recebe a resposta sem esperar o tempo');
    check(store.list().length === sessionsBefore, 'bloqueio de tela: as sessões continuam na lista');
    const locked = store.list().find(s => s.id === 's3');
    check(locked.pending.length === 0 && locked.state === STATE.WAITING, 'bloqueio de tela: a sessão fica esperando a pessoa no terminal');
    check(store.releasePending() === 0, 'sem pedido aberto, nada volta ao terminal');

    const bad = await runHook({ nada: true });
    check(bad.status === 0 && bad.stdout === '', 'entrada inválida: hook sai 0');

    server.stop();
    check(!GLib.file_test(SOCKET, GLib.FileTest.EXISTS), 'servidor apaga o socket ao parar');

    const reborn = new HookServer({ onMessage: () => {}, onRequest: () => 0, onGone: () => {} }, SOCKET);
    reborn.start();
    reborn.stop();
    check(true, 'servidor reabre no mesmo caminho');
}

const loop = new GLib.MainLoop(null, false);
main().catch(e => {
    logError(e);
    failures++;
}).finally(() => {
    GLib.rmdir(tmpDir);
    print(failures === 0 ? '\nTudo certo.' : `\n${failures} verificação(ões) falharam.`);
    loop.quit();
});
loop.run();
System.exit(failures === 0 ? 0 : 1);
