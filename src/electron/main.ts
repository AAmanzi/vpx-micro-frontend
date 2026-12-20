// sort-imports-ignore
// Set the data directory before importing modules that initialize stores.
import './devPaths';

import { ChildProcess, spawn } from 'child_process';
import { BrowserWindow, Menu, app, dialog, ipcMain } from 'electron';
import fs from 'fs';
import http from 'http';
import path from 'path';

import type { AndroidSyncApplyPayload } from 'src/types/android';
import type { Config, LaunchFlags } from 'src/types/config';
import type { BackglassImportAssignment, TableFile } from 'src/types/file';
import type { GroupType, ResolvedTable, ScanResult } from 'src/types/table';

import * as api from './api';
import { dismissUpdateNotice, getConfig } from './database/config';
import { runAppMigrations } from './database/migrations';
import * as db from './database/tables';
import { createUpdateChecker } from './utils/updates';
import {
  loadWindowState,
  setupFullScreenControls,
  trackWindowState,
} from './utils/windowState';

const logFile = path.join(app.getPath('userData'), 'backend.log');
const logStream = fs.createWriteStream(logFile, {
  flags: 'a',
  encoding: 'utf8',
});

const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

console.log = (...args) => {
  const message = `[${new Date().toISOString()}] LOG: ${args.join(' ')}\n`;
  logStream.write(message);
  originalLog(...args);
};

console.error = (...args) => {
  const message = `[${new Date().toISOString()}] ERROR: ${args.join(' ')}\n`;
  logStream.write(message);
  originalError(...args);
};

console.warn = (...args) => {
  const message = `[${new Date().toISOString()}] WARN: ${args.join(' ')}\n`;
  logStream.write(message);
  originalWarn(...args);
};

process.on('exit', () => logStream.end());
process.on('SIGINT', () => logStream.end());
process.on('SIGTERM', () => logStream.end());

const NEXT_PORT = process.env.NEXT_PORT || 3000;
let nextProcess: ChildProcess | null = null;
let startupComplete = false;

function startNext() {
  const cwd = path.join(__dirname, '..', '..');
  const useYarn = fs.existsSync(path.join(cwd, 'yarn.lock'));
  const pkgManager = useYarn ? 'yarn' : 'npm';
  let args;
  if (process.env.NODE_ENV === 'production') {
    args = useYarn ? ['start:next'] : ['run', 'start:next'];
  } else {
    args = useYarn ? ['dev:next'] : ['run', 'dev:next'];
  }

  nextProcess = spawn(pkgManager, args, { cwd, shell: true, stdio: 'inherit' });
  nextProcess.on('close', (code, signal) => {
    console.log(`Next process exited with ${code || signal}`);
  });
}

function getProductionIndexPath(): string {
  const basePath = app.isPackaged
    ? path.join(__dirname, '..')
    : path.join(__dirname, '..', '..');

  return path.join(basePath, 'out', 'index.html');
}

function getWindowIconPath(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'icon.ico');
  }

  return path.join(__dirname, '..', '..', 'public', 'icon.ico');
}

function waitForServer(port: number, timeout = 30000, interval = 300) {
  const start = Date.now();
  return new Promise<void>((resolve, reject) => {
    (function check() {
      const req = http.get(
        { hostname: '127.0.0.1', port, path: '/', timeout: 2000 },
        (res) => {
          res.resume();
          resolve();
        },
      );
      req.on('error', () => {
        if (Date.now() - start > timeout)
          return reject(new Error('Timeout waiting for Next.js'));
        setTimeout(check, interval);
      });
    })();
  });
}

const createWindow = () => {
  const isProduction = app.isPackaged;

  const windowState = loadWindowState();

  const win = new BrowserWindow({
    width: windowState.width,
    height: windowState.height,
    x: windowState.x,
    y: windowState.y,
    icon: getWindowIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !isProduction,
    },
  });

  if (windowState.isMaximized) {
    win.maximize();
  }

  if (windowState.isFullScreen) {
    win.setFullScreen(true);
  }

  trackWindowState(win);
  setupFullScreenControls(win);

  if (isProduction) {
    win.webContents.on('devtools-opened', () => {
      win.webContents.closeDevTools();
    });
  }

  if (isProduction) {
    const indexPath = getProductionIndexPath();
    win.loadFile(indexPath);
    return;
  }

  const url = `http://localhost:${NEXT_PORT}`;
  win.loadURL(url);
};

app.whenReady().then(async () => {
  try {
    await runAppMigrations(app.getVersion());
  } catch (error) {
    console.error('Startup aborted because database migration failed:', error);
    const reason = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox(
      'Library migration failed',
      `The app could not upgrade your library and will now close to avoid using incompatible data.\n\n${reason}\n\nYour VPX and ROM files have not been changed by this migration. Please contact support before deleting or resetting app data.\n\nLog file:\n${logFile}`,
    );
    app.quit();
    return;
  }

  if (process.platform === 'win32') {
    app.setAppUserModelId('com.vpx.microfrontend');
  }

  if (app.isPackaged) {
    Menu.setApplicationMenu(null);
  }

  if (!app.isPackaged) {
    startNext();
    try {
      await waitForServer(Number(NEXT_PORT), 30000, 300);
    } catch (err) {
      console.error('Next did not start in time:', err);
    }
  }

  // Optionally seed mock data when DEV_MOCK=1
  if (process.env.DEV_MOCK) {
    try {
      // dynamic import so mock is only loaded in dev when requested
      const mock = await import('./database/mock');
      const items = mock.Tables || mock.default || [];
      const count = db.seed(items);
      console.log(`Seeded ${count} mock tables`);
    } catch (e) {
      console.error('Failed to seed mock data', e);
    }
  }

  // register IPC handlers that call the api layer
  ipcMain.handle('api:getAllTables', async () => api.getAllTables());
  ipcMain.handle(
    'api:deleteTable',
    async (_, id: string, options?: { deleteActiveConfig?: boolean }) =>
      api.deleteTable(id, options),
  );
  ipcMain.handle('api:getTableConfigDeletion', async (_, id: string) => {
    try {
      return api.apiSuccess(api.getTableConfigDeletion(id));
    } catch (error) {
      return api.apiFailure(error);
    }
  });
  ipcMain.handle('api:setTableFavorite', async (_, id: string, fav: boolean) =>
    api.setTableFavorite(id, fav),
  );
  ipcMain.handle(
    'api:setTableForAndroid',
    async (_, id: string, isForAndroid: boolean) =>
      api.setTableForAndroid(id, isForAndroid),
  );
  ipcMain.handle(
    'api:setTableArchived',
    async (_, id: string, archived: boolean) =>
      api.setTableArchived(id, archived),
  );
  ipcMain.handle('api:renameTable', async (_, id: string, newName: string) =>
    api.renameTable(id, newName),
  );
  ipcMain.handle(
    'api:updateTableBackglass',
    async (_, tableId: string, backglass: TableFile['backglass'] | null) =>
      api.updateTableBackglass(tableId, backglass || null),
  );
  ipcMain.handle(
    'api:updateTableRom',
    async (_, tableId: string, rom: TableFile['rom'] | null) =>
      api.updateTableRom(tableId, rom || null),
  );
  ipcMain.handle(
    'api:updateTableVpxExecutablePath',
    async (_, tableId: string, executablePath: string | null) =>
      api.updateTableVpxExecutablePath(tableId, executablePath),
  );
  ipcMain.handle(
    'api:updateTableLaunchFlags',
    async (_, tableId: string, launchFlags: Partial<LaunchFlags> | null) =>
      api.updateTableLaunchFlags(tableId, launchFlags),
  );
  ipcMain.handle('api:updateLaunchFlags', async (_, launchFlags: LaunchFlags) =>
    api.updateLaunchFlags(launchFlags),
  );
  ipcMain.handle('api:getTableImageCandidates', async (_, tableId: string) =>
    api.getTableImageCandidates(tableId),
  );
  ipcMain.handle(
    'api:updateTableImage',
    async (_, tableId: string, imgUrl: string) =>
      api.updateTableImage(tableId, imgUrl),
  );
  ipcMain.handle('api:clearTableImage', async (_, tableId: string) =>
    api.clearTableImage(tableId),
  );
  ipcMain.handle(
    'api:importTables',
    async (
      _,
      tables: Array<TableFile>,
      deleteAfterImport: boolean,
      existingTableBackglasses?: Array<BackglassImportAssignment>,
    ) => api.importTables(tables, deleteAfterImport, existingTableBackglasses),
  );
  ipcMain.handle('api:getExpectedRomName', async (_, vpxFilePath: string) =>
    api.getExpectedRomName(vpxFilePath),
  );
  ipcMain.handle('api:openDirectoryPicker', async () =>
    api.openDirectoryPicker(),
  );
  ipcMain.handle(
    'api:openFilePicker',
    async (_, acceptedExtensions: string[], acceptFolders: boolean = true) =>
      api.openFilePicker(acceptedExtensions, acceptFolders),
  );
  ipcMain.handle('api:openPath', async (_, path: string) => api.openPath(path));
  ipcMain.handle('api:openExternalUrl', async (_, url: string) =>
    api.openExternalUrl(url),
  );
  ipcMain.handle(
    'api:getDirectoryTree',
    async (_, directoryPath: string, acceptedExtensions: string[]) =>
      api.getDirectoryTree(directoryPath, acceptedExtensions),
  );
  ipcMain.handle('api:isFullScreen', async (event) =>
    api.apiSuccess(
      BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false,
    ),
  );
  ipcMain.handle('api:setFullScreen', async (event, fullScreen: boolean) => {
    BrowserWindow.fromWebContents(event.sender)?.setFullScreen(fullScreen);

    return api.apiSuccess(null);
  });
  ipcMain.handle('api:getPlatform', async () => api.getPlatform());
  ipcMain.handle('api:getConfig', async () => api.getConfig());
  ipcMain.handle('api:updateVpxRootPath', async (_, path: string) =>
    api.updateVpxRootPath(path),
  );
  ipcMain.handle('api:updateRomsDirectoryPath', async (_, path: string) =>
    api.updateRomsDirectoryPath(path),
  );
  ipcMain.handle('api:updateTablesDirectoryPath', async (_, path: string) =>
    api.updateTablesDirectoryPath(path),
  );
  ipcMain.handle('api:setupDefaultLibraryFolders', async (_, path: string) =>
    api.setupDefaultLibraryFolders(path),
  );
  ipcMain.handle('api:updateVpxExecutablePath', async (_, path: string) =>
    api.updateVpxExecutablePath(path),
  );
  ipcMain.handle(
    'api:updateDeleteFilesAfterImport',
    async (_, deleteAfterImport: boolean) =>
      api.updateDeleteFilesAfterImport(deleteAfterImport),
  );
  ipcMain.handle(
    'api:updateKeepFavoritesOnTop',
    async (_, keepFavoritesOnTop: boolean) =>
      api.updateKeepFavoritesOnTop(keepFavoritesOnTop),
  );
  ipcMain.handle('api:updateOrder', async (_, order: Config['order']) =>
    api.updateOrder(order),
  );
  ipcMain.handle(
    'api:updateViewType',
    async (_, viewType: Config['viewType']) => api.updateViewType(viewType),
  );
  ipcMain.handle(
    'api:updateGridSettings',
    async (_, settings: Partial<Config['gridSettings']>) =>
      api.updateGridSettings(settings),
  );
  ipcMain.handle(
    'api:updateAndroidFeaturesEnabled',
    async (_, androidFeaturesEnabled: boolean) =>
      api.updateAndroidFeaturesEnabled(androidFeaturesEnabled),
  );
  ipcMain.handle('api:updateAndroidWebServerUrl', async (_, path: string) =>
    api.updateAndroidWebServerUrl(path),
  );
  ipcMain.handle(
    'api:updateAndroidTablesDirectoryPath',
    async (_, path: string) => api.updateAndroidTablesDirectoryPath(path),
  );
  ipcMain.handle(
    'api:updateAndroidRomsDirectoryPath',
    async (_, path: string) => api.updateAndroidRomsDirectoryPath(path),
  );
  ipcMain.handle('api:startTable', async (_, tableId: string) =>
    api.startTable(tableId),
  );
  ipcMain.handle('api:getIniBackups', async (_, tableId: string) => {
    try {
      return api.apiSuccess(api.getIniBackups(tableId));
    } catch (error) {
      return api.apiFailure(error);
    }
  });
  ipcMain.handle(
    'api:createIniBackup',
    async (_, tableId: string, name?: string) => {
      try {
        return api.apiSuccess(api.createIniBackup(tableId, name));
      } catch (error) {
        return api.apiFailure(error);
      }
    },
  );
  ipcMain.handle(
    'api:restoreIniBackup',
    async (_, tableId: string, backupId: string) => {
      try {
        return api.apiSuccess(api.restoreIniBackup(tableId, backupId));
      } catch (error) {
        return api.apiFailure(error);
      }
    },
  );
  ipcMain.handle(
    'api:renameCurrentIni',
    async (_, tableId: string, name: string) => {
      try {
        api.renameCurrentIni(tableId, name);
        return api.apiSuccess(null);
      } catch (error) {
        return api.apiFailure(error);
      }
    },
  );
  ipcMain.handle('api:deleteCurrentIni', async (_, tableId: string) => {
    try {
      api.deleteCurrentIni(tableId);
      return api.apiSuccess(null);
    } catch (error) {
      return api.apiFailure(error);
    }
  });
  ipcMain.handle(
    'api:renameIniBackup',
    async (_, tableId: string, backupId: string, name: string) => {
      try {
        return api.apiSuccess(api.renameIniBackup(tableId, backupId, name));
      } catch (error) {
        return api.apiFailure(error);
      }
    },
  );
  ipcMain.handle(
    'api:deleteIniBackup',
    async (_, tableId: string, backupId: string) => {
      try {
        api.deleteIniBackup(tableId, backupId);
        return api.apiSuccess(null);
      } catch (error) {
        return api.apiFailure(error);
      }
    },
  );
  ipcMain.handle('api:clearTables', async () => api.clearTables());
  ipcMain.handle('api:scanVpxLibrary', async () => api.scanVpxLibrary());
  ipcMain.handle('api:scanAndroidLibrary', async () =>
    api.scanAndroidLibrary(),
  );
  ipcMain.handle(
    'api:applyAndroidSync',
    async (event, payload: AndroidSyncApplyPayload) =>
      api.applyAndroidSync(payload, (progress) => {
        event.sender.send('event:androidSyncProgress', progress);
      }),
  );
  ipcMain.handle('api:applyScanResult', async (_, scanResult: ScanResult) =>
    api.applyScanResult(scanResult),
  );
  ipcMain.handle(
    'api:exportTables',
    async (_, destinationPath: string, exportGroup: GroupType) =>
      api.exportTables(destinationPath, exportGroup),
  );
  ipcMain.handle('api:startRandomTable', async (_, tables: ResolvedTable[]) =>
    api.startRandomTable(tables),
  );

  const updateChecker = createUpdateChecker({
    installedVersion: app.getVersion(),
    getDismissedAt: () => getConfig().updateNoticeDismissedAt,
    saveDismissedAt: dismissUpdateNotice,
    fetchRelease: fetch,
  });
  let availableUpdate = updateChecker
    .check()
    .then(api.apiSuccess)
    .catch((error: unknown) => {
      console.warn('Startup update check failed:', error);
      return api.apiFailure(error);
    });
  ipcMain.handle('api:getAvailableUpdate', async () => availableUpdate);
  ipcMain.handle('api:dismissUpdateNotice', () => {
    try {
      updateChecker.dismiss();
      availableUpdate = Promise.resolve(api.apiSuccess(null));
      return api.apiSuccess(null);
    } catch (error) {
      console.error('Failed to save update notice dismissal:', error);
      return api.apiFailure(error);
    }
  });

  startupComplete = true;
  createWindow();
});

app.on('activate', () => {
  if (startupComplete && BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

function shutdownNext() {
  if (nextProcess && !nextProcess.killed) {
    try {
      nextProcess.kill();
    } catch (e) {
      //
    }
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    shutdownNext();
    app.quit();
  }
});

app.on('before-quit', () => shutdownNext());
