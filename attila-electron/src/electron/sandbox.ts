import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'child_process';
import { accessSync, constants, mkdirSync } from 'fs';
import path from 'path';
import { app } from 'electron';

/**
 * All child processes started by the main process run inside a Docker Sandboxes
 * (`sbx`) microVM. This module owns the sandbox lifecycle and exposes
 * `sandboxSpawn()` as the drop-in replacement for `child_process.spawn`.
 */

export const SANDBOX_NAME = 'attila';
const AGENT = 'shell'; // plain Linux environment, no AI agent attached
const DEFAULT_TIMEOUT_S = 15;

// Exit codes surfaced by `sbx exec` / coreutils `timeout`.
export const SBX_EXIT_TIMEOUT = 124; // `timeout` fired inside the VM
export const SBX_EXIT_CANNOT_RUN = 125; // sbx itself failed (sandbox missing, daemon down, policy...)
export const SBX_EXIT_NOT_FOUND = 127; // command not present in the sandbox image

// ---------- binary resolution ----------
let sbxBin: string | null = null;

/**
 * GUI apps launched from Finder/Dock do not inherit the user's shell PATH, so
 * `/opt/homebrew/bin` is usually missing. Resolve the binary explicitly.
 */
export function resolveSbxBinary(): string {
    if (sbxBin) return sbxBin;

    const candidates = [
        process.env.ATTILA_SBX_PATH,
        '/opt/homebrew/bin/sbx',
        '/usr/local/bin/sbx',
        '/usr/bin/sbx',
    ].filter((p): p is string => !!p);

    for (const p of candidates) {
        try {
            accessSync(p, constants.X_OK);
            sbxBin = p;
            return p;
        } catch {
            // try next candidate
        }
    }

    // Last resort: ask the user's login shell where sbx lives.
    const r = spawnSync(process.env.SHELL || '/bin/zsh', ['-lic', 'command -v sbx'], {
        encoding: 'utf8',
    });
    const found = r.stdout?.trim();
    if (r.status === 0 && found) {
        sbxBin = found;
        return found;
    }

    throw new Error(
        'sbx CLI not found. Install Docker Sandboxes and run `sbx login`, or set ATTILA_SBX_PATH.',
    );
}

// ---------- workspace ----------
/**
 * The host directory bind-mounted into the microVM. It is mounted at the same
 * absolute path inside the sandbox and is the default cwd for `sbx exec`.
 */
export function getWorkspaceDir(): string {
    const dir = process.env.ATTILA_WORKSPACE || path.join(app.getPath('home'), 'attila-workspace');
    mkdirSync(dir, { recursive: true });
    return dir;
}

// ---------- lifecycle ----------
function runSbx(
    args: string[],
    timeoutMs = 120_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(resolveSbxBinary(), ['--no-input', ...args], {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
        child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
        const t = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`sbx ${args[0]} timed out`));
        }, timeoutMs);
        child.on('error', (e) => {
            clearTimeout(t);
            reject(e);
        });
        child.on('close', (code) => {
            clearTimeout(t);
            resolve({ code: code ?? 1, stdout, stderr });
        });
    });
}

let ensured: Promise<void> | null = null;

/**
 * Idempotent: starts the sandbox if it already exists, otherwise creates it,
 * and leaves it running (detached) so `sbx exec` calls are warm.
 *
 * Two steps because `--cpus`/`--memory` are only accepted when creating, and
 * `run -d --name X` without an agent only works when X already exists.
 */
export function ensureSandbox(): Promise<void> {
    if (ensured) return ensured;
    ensured = (async () => {
        // 1. Reattach + start an existing sandbox.
        const reattach = await runSbx(['run', '-d', '--no-progress', '--name', SANDBOX_NAME]);
        if (reattach.code === 0) return;

        const notFound = /does not exist/i.test(reattach.stderr + reattach.stdout);
        if (!notFound) {
            ensured = null; // allow a retry on the next call
            // e.g. "global network policy has not been initialized ... try: sbx policy init ..."
            throw new Error(
                `Failed to start sandbox "${SANDBOX_NAME}":\n${reattach.stderr || reattach.stdout}`,
            );
        }

        // 2. First run on this machine: create it with the workspace mounted.
        const ws = getWorkspaceDir();
        const create = await runSbx([
            'run',
            '-d',
            '--no-progress',
            '--name',
            SANDBOX_NAME,
            '--cpus',
            '2',
            '-m',
            '2g',
            AGENT,
            ws,
        ]);
        if (create.code !== 0) {
            ensured = null;
            throw new Error(
                `Failed to create sandbox "${SANDBOX_NAME}":\n${create.stderr || create.stdout}`,
            );
        }
    })();
    return ensured;
}

export async function stopSandbox(): Promise<void> {
    try {
        await runSbx(['stop', SANDBOX_NAME], 30_000);
    } catch {
        // best effort on quit
    }
}

// ---------- the spawn replacement ----------
export interface SandboxSpawnOptions {
    /** Must be inside the mounted workspace, or a path that exists in the image. */
    cwd?: string;
    /** Forwarded with `-e`. Pass only what the command needs, never the whole host env. */
    env?: Record<string, string>;
    /** Adds `-i`; the caller must `end()` `child.stdin` or the exec never returns. */
    stdin?: boolean;
    /** e.g. 'root' */
    user?: string;
    /** Enforced INSIDE the VM via coreutils `timeout`. */
    timeoutSeconds?: number;
}

/**
 * Build the argv passed to the sbx binary. Exported for unit testing.
 */
export function buildSandboxExecArgs(
    command: string,
    args: string[] = [],
    opts: SandboxSpawnOptions = {},
): string[] {
    const sbxArgs = ['--no-input', 'exec'];
    if (opts.cwd) sbxArgs.push('-w', opts.cwd);
    if (opts.user) sbxArgs.push('-u', opts.user);
    if (opts.stdin) sbxArgs.push('-i');
    for (const [k, v] of Object.entries(opts.env ?? {})) sbxArgs.push('-e', `${k}=${v}`);
    sbxArgs.push(SANDBOX_NAME);

    const t = opts.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
    // `timeout -k 2 N`: TERM at N seconds, KILL 2s later, inside the VM. Exit 124 on timeout.
    sbxArgs.push('timeout', '-k', '2', String(t), command, ...args);
    return sbxArgs;
}

/**
 * Drop-in for `child_process.spawn` that runs the command inside the microVM.
 * Returns the sbx client ChildProcess; its stdout/stderr/exit code are those
 * of the sandboxed command. No PTY is allocated so stdout and stderr stay
 * separate.
 */
export function sandboxSpawn(
    command: string,
    args: string[] = [],
    opts: SandboxSpawnOptions = {},
): ChildProcess {
    const spawnOpts: SpawnOptions = {
        stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    };
    return spawn(resolveSbxBinary(), buildSandboxExecArgs(command, args, opts), spawnOpts);
}
