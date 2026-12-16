import { app, BrowserWindow, ipcMain } from 'electron';
import { ipcMainHandle, ipcMainOn, ipcWebContentsSend, isDev, validateEventFrame } from './util.js';
import { getStaticData, pollResources } from './resourceManager.js';
import { getPreloadPath, getUIPath } from './pathResolver.js';
import { createTray } from './tray.js';
import { createMenu } from './menu.js';
import { getHealthResponse, runAgent, getListMessagesReponse } from './grpcClient.js';
import { ensureSandbox, stopSandbox } from './sandbox.js';

app.on('ready', async () => {
    const mainWindow = new BrowserWindow({
        webPreferences: {
            preload: getPreloadPath(),
        },
        frame: false,
    });
    if (isDev()) {
        mainWindow.loadURL('http://localhost:5123');
    } else {
        mainWindow.loadFile(getUIPath());
    }

    pollResources(mainWindow);

    // Warm the sbx microVM in the background so the first bash tool call is fast.
    // Not awaited: a missing/unconfigured sbx must not block the UI. Failures are
    // also reported per-call via runBash's output.
    ensureSandbox().catch((err: Error) => {
        console.error('[sandbox]', err.message);
    });

    ipcMainHandle('getStaticData', () => {
        return getStaticData();
    });

    ipcMainHandle('getHealthResponse', () => {
        return getHealthResponse();
    });

    ipcMainHandle('getListMessagesResponse', () => {
        return getListMessagesReponse();
    });

    ipcMain.handle('runAgent', (event, payload) => {
        validateEventFrame(event.senderFrame!);
        const request = payload as { prompt: string };
        return runAgent(request.prompt, (agentEvent) => {
            ipcWebContentsSend('agentEvent', event.sender, agentEvent);
        });
    });

    ipcMainOn('sendFrameAction', (payload) => {
        switch (payload) {
            case 'CLOSE':
                mainWindow.close();
                break;
            case 'MAXIMIZE':
                mainWindow.maximize();
                break;
            case 'MINIMIZE':
                mainWindow.minimize();
                break;
        }
    });

    createTray(mainWindow);
    handleCloseEvents(mainWindow);
    createMenu(mainWindow);
});

function handleCloseEvents(mainWindow: BrowserWindow) {
    let willClose = false;
    let stoppingSandbox = false;

    mainWindow.on('close', (e) => {
        if (willClose) {
            return;
        }
        e.preventDefault();
        mainWindow.hide();
        if (app.dock) {
            app.dock.hide();
        }
    });

    app.on('before-quit', (e) => {
        willClose = true;
        if (stoppingSandbox) {
            return; // second pass after stopSandbox() resolved; let the quit proceed
        }
        stoppingSandbox = true;
        e.preventDefault();
        stopSandbox().finally(() => app.quit());
    });

    mainWindow.on('show', () => {
        willClose = false;
    });
}
