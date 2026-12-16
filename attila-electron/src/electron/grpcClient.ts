import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import {
    sandboxSpawn,
    ensureSandbox,
    getWorkspaceDir,
    SBX_EXIT_TIMEOUT,
    SBX_EXIT_CANNOT_RUN,
    SBX_EXIT_NOT_FOUND,
} from './sandbox.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PROTO_PATH = path.join(dir, '../../attila-grpc/protos/gateway.proto');
const CONVERSATION_ID = '00000000-0000-0000-0000-000000000001';

const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
});

type AgentStream = {
    on(event: 'data', listener: (event: AgentEvent) => void): void;
    on(event: 'error', listener: (error: Error) => void): void;
    on(event: 'end', listener: () => void): void;
    write(message: {
        run_request?: { run_id: string; prompt: string };
        tool_result?: { tool_call_id: string; output: string; ok: boolean };
    }): void;
};

type GatewayClient = {
    Health(
        request: { request_id: string },
        callback: (error: Error | null, response: HealthResponse) => void,
    ): void;
    ListMessages(
        request: { conversation_id: string },
        callback: (error: Error | null, response: ListMessagesResponse) => void,
    ): void;
    RunAgent(): AgentStream;
};

const gatewayProto = grpc.loadPackageDefinition(packageDefinition).gateway as unknown as {
    AttilaGateway: new (
        address: string,
        credentials: grpc.ChannelCredentials,
    ) => GatewayClient;
};

function createClient() {
    return new gatewayProto.AttilaGateway(
        'localhost:50051',
        grpc.credentials.createInsecure(),
    );
}

export async function getHealthResponse(): Promise<HealthResponse> {
    const client = createClient();

    return new Promise<HealthResponse>((resolve, reject) => {
        client.Health({ request_id: randomUUID() }, (err: Error | null, response: HealthResponse) => {
            if (err) reject(err);
            else resolve(response);
        });
    });
}

export async function getListMessagesReponse(): Promise<ListMessagesResponse> {
    const client = createClient();

    return new Promise((resolve, reject) => {
        client.ListMessages(
            { conversation_id: CONVERSATION_ID },
            (err: Error | null, response: ListMessagesResponse) => {
                if (err) reject(err);
                else resolve(response);
            },
        );
    });
}

export function runAgent(
    prompt: string,
    onEvent: (event: AgentEvent) => void,
): Promise<void> {
    const client = createClient();

    return new Promise((resolve, reject) => {
        const stream = client.RunAgent();

        stream.on('data', async (event: AgentEvent) => {
            onEvent(event);

            if (event.event === 'tool_started' && event.tool_started?.name === 'bash') {
                const args = JSON.parse(event.tool_started.arguments_json || '{}') as { cmd?: string };
                const result = await runBash(args.cmd ?? '');
                stream.write({
                    tool_result: {
                        tool_call_id: event.tool_started.tool_call_id,
                        output: result.output,
                        ok: result.ok,
                    },
                });
            }
        });

        stream.on('error', reject);
        stream.on('end', () => resolve());

        stream.write({
            run_request: {
                run_id: randomUUID(),
                prompt,
            },
        });
    });
}

const BASH_TIMEOUT_S = 15;

async function runBash(command: string): Promise<{ output: string; ok: boolean }> {
  try {
    await ensureSandbox(); // no-op after the first successful call
  } catch (e) {
    return { output: `sandbox unavailable: ${(e as Error).message}`, ok: false };
  }

  return new Promise((resolve) => {
    const child = sandboxSpawn('bash', ['-lc', command], {
      cwd: getWorkspaceDir(),
      timeoutSeconds: BASH_TIMEOUT_S,
    });
    let output = '';
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(0, 8000);
    };
    child.stdout!.on('data', append);
    child.stderr!.on('data', append);

    // Host-side fallback only; the real timeout is enforced by `timeout` inside the VM.
    const fallback = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ output: `${output}\n(sbx client unresponsive)`, ok: false });
    }, (BASH_TIMEOUT_S + 10) * 1000);

    child.on('error', (err) => {
      clearTimeout(fallback);
      resolve({ output: `${output}\n${err.message}`, ok: false });
    });
    child.on('close', (code) => {
      clearTimeout(fallback);
      if (code === SBX_EXIT_TIMEOUT) output += '\n(timed out)';
      else if (code === SBX_EXIT_CANNOT_RUN) output += '\n(sbx could not run the command; is the sandbox healthy?)';
      else if (code === SBX_EXIT_NOT_FOUND) output += '\n(command not found in sandbox)';
      resolve({ output, ok: code === 0 });
    });
  });
}
