import * as os from "os";
import { Logger, Plugin } from "trm-commons";
import { getHostInfo, getSessionId } from "./session";
import { getNodePackage } from "./getNodePackage";
import { redactArgv } from "./redactArgv";

var _logged = false;

function attempt(fn: () => string | undefined): string {
    try {
        const value = fn();
        return value === undefined || value === null || value === '' ? 'unknown' : value;
    } catch {
        return 'unknown';
    }
}

function quote(arg: string): string {
    return /[\s"']/.test(arg) ? JSON.stringify(arg) : arg;
}

/**
 * Lines describing the environment of this TRM session.
 * @param connection describes the system connection, e.g. type, data, system and user: never logon secrets
 */
export function getSessionEnvironment(connection?: () => string | undefined): string[] {
    const host = getHostInfo();
    const plugins = attempt(() => {
        const loaded = Plugin.getLoaded();
        return loaded.length ? loaded.map(plugin => `${plugin.name}@${plugin.version || 'unknown'}`).join(', ') : 'none';
    });
    let osVersion = '';
    try {
        osVersion = typeof os.version === 'function' ? ` (${os.version()})` : '';
    } catch {
        osVersion = '';
    }
    return [
        `TRM session ${attempt(() => getSessionId())}`,
        `Host: ${host ? `${host.name}${host.version ? ` ${host.version}` : ''}` : 'unknown host'}`,
        `trm-core: ${attempt(() => getNodePackage().version)}`,
        `trm-commons: ${attempt(() => getNodePackage(undefined, 'trm-commons').version)}`,
        `Node.js: ${process.version} (${process.platform} ${process.arch})`,
        `OS: ${attempt(() => `${os.type()} ${os.release()}${osVersion}`)}`,
        `OS user: ${attempt(() => os.userInfo().username)}`,
        `Hostname: ${attempt(() => os.hostname())}`,
        `Command line: ${host?.argv ? redactArgv(host.argv, host.secretOptions).map(quote).join(' ') : 'unknown'}`,
        `Plugins: ${plugins}`,
        `Connection: ${connection ? attempt(connection) : 'unknown'}`
    ];
}

/**
 * Logs the environment of this TRM session (OS, user, host application, versions, plugins, connection) as debug
 * messages: they go to the log file and to the full output of the action, not to the terminal. Once per session.
 */
export function logSessionEnvironment(connection?: () => string | undefined): void {
    if (_logged) {
        return;
    }
    _logged = true;
    // A plain loop, so the log shows this function as the caller.
    for (const line of getSessionEnvironment(connection)) {
        Logger.log(line, true);
    }
}
